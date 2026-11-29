import {
  withCheckIndicators,
  withGuardrail,
  type CheckSurface,
  type CheckVerdict,
  type ObservationEnvelope,
  type ScopedAddress,
  type TopologySurface,
  type TransitionEvent,
} from "@enoki/core";
import {
  checkHourRetentionMs,
  checkRawRetentionMs,
  type CenterDatabase,
  type CheckEvaluation,
  type CheckRuntime,
  type CheckSignal,
  type RuleRevision,
} from "@enoki/db";
import { createCheckRunner, type CheckRead } from "@enoki/engine";

import type { Observability } from "./observability.ts";
import {
  checkTarget,
  evaluateCheck,
  observationFrame,
  type ObservationFrame,
} from "./rule-data.ts";

const sweepInterval = 30_000;

function signalKey({ nodeId, kind, key }: CheckSignal): string {
  return JSON.stringify([nodeId, kind, key]);
}

function readSignals(read: CheckRead): CheckSignal[] {
  const { nodeId, key, kind } = read;
  if (kind === "fresh")
    return [
      { nodeId, key, kind: "attr" },
      { nodeId, key, kind: "metric" },
    ];
  return [{ nodeId, key, kind: kind === "counter" ? "metric" : kind }];
}

function checkId(path: string): string {
  return path.slice("checks/".length, -".ts".length);
}

/** Owns check triggering and assembles the shared L2/L4 presentation frame. */
export function createCheckService(
  database: CenterDatabase,
  reportEvaluation: Observability["checkEvaluationFinished"],
) {
  const compiled = new Map<number, ReturnType<typeof createCheckRunner>>();
  let lastSweep: number | undefined;

  function run(
    rule: RuleRevision,
    frame: ObservationFrame,
    now: number,
    exactHistory = false,
  ) {
    const dependencies = new Map<string, CheckSignal>();
    let verdict: CheckVerdict;
    let complete = true;
    try {
      verdict = evaluateCheck(database, frame, rule, now, reportEvaluation, {
        onRead(read) {
          for (const signal of readSignals(read))
            dependencies.set(signalKey(signal), signal);
        },
        ...(exactHistory
          ? {
              onIncompleteHistory: () => {
                complete = false;
              },
            }
          : {}),
        getRunner() {
          let runner = compiled.get(rule.revisionId);
          if (runner === undefined) {
            runner = createCheckRunner(rule.javascript);
            if (compiled.size >= 512)
              compiled.delete(compiled.keys().next().value!);
            compiled.set(rule.revisionId, runner);
          }
          return runner;
        },
      });
    } catch {
      complete = false;
      verdict = {
        state: "unknown",
        detail: "The check could not be evaluated.",
      };
    }
    return { verdict, signals: [...dependencies.values()], complete };
  }

  function advance(
    rule: RuleRevision,
    frame: ObservationFrame,
    now: number,
    { verdict, signals }: Pick<CheckEvaluation, "verdict" | "signals">,
    observedAt?: number,
    replay = false,
  ): void {
    const { path, revisionId, binding } = rule;
    const previous = database.readCheckRuntime(path);
    const stable = { revisionId, verdict };
    const state: CheckRuntime =
      previous === undefined
        ? {
            stable,
            latest: verdict,
            pendingCount: 0,
            lastObservationAt: observedAt ?? now,
            incidentOpen: false,
          }
        : { ...previous, latest: verdict };
    const { nodeId: targetId } = checkTarget(rule, frame, database);
    if (targetId === undefined) delete state.targetId;
    else state.targetId = targetId;
    const late =
      observedAt !== undefined &&
      previous?.lastObservationAt !== undefined &&
      observedAt < previous.lastObservationAt;
    if (observedAt !== undefined)
      state.lastObservationAt = Math.max(
        previous?.lastObservationAt ?? observedAt,
        observedAt,
      );

    if (
      previous !== undefined &&
      ((!late && !replay) || verdict.state !== previous.latest.state)
    ) {
      if (previous.stable.verdict.state === verdict.state) {
        state.stable = stable;
        state.pendingCount = 0;
      } else {
        state.pendingCount =
          verdict.state === previous.latest.state
            ? previous.pendingCount + 1
            : 1;
        if (state.pendingCount >= (binding.header.debounce ?? 1)) {
          const prior = previous.stable;
          let cause: TransitionEvent["cause"] = "realityChange";
          if (prior.revisionId !== revisionId) {
            const old = database.readRuleRevision(prior.revisionId);
            if (old !== undefined) {
              const oldState = run(old, frame, now).verdict.state;
              if (oldState !== verdict.state)
                cause =
                  oldState === prior.verdict.state ? "standardChange" : "both";
            }
          }
          const nodeId = targetId ?? database.resolveNodeId(binding.sourceId);
          const failed =
            verdict.state === "down" || verdict.state === "degraded";
          const notification = failed
            ? "alert"
            : verdict.state === "up" && previous.incidentOpen
              ? "recovery"
              : undefined;
          database.recordTransition(
            {
              kind: "transitionEvent",
              observedAt: now,
              checkId: checkId(path),
              name: binding.header.name,
              nodeId,
              previousRevisionId: prior.revisionId,
              revisionId,
              before: prior.verdict,
              after: verdict,
              cause,
            },
            notification,
          );
          state.stable = stable;
          state.pendingCount = 0;
          if (notification !== undefined)
            state.incidentOpen = notification === "alert";
        }
      }
    }
    database.writeCheckRuntime(path, state, signals);
  }

  function record(
    rule: RuleRevision,
    trigger: string,
    observedAt: number,
    { verdict, signals }: ReturnType<typeof run>,
  ): void {
    database.recordCheckEvaluation({
      path: rule.path,
      trigger,
      observedAt,
      revisionId: rule.revisionId,
      verdict,
      signals,
    });
  }

  function envelopeSignals(envelope: ObservationEnvelope): CheckSignal[] {
    const signals: CheckSignal[] = [];
    const source = database.nodeIdForObserver(envelope.observerId);
    if (source !== undefined) {
      signals.push({ nodeId: source, kind: "health", key: "" });
      for (const key of Object.keys(envelope.output.attributes ?? {}))
        signals.push({ nodeId: source, kind: "attr", key });
      for (const { key } of envelope.output.metrics ?? [])
        signals.push({ nodeId: source, kind: "metric", key });
    }
    for (const neighbor of envelope.output.topology?.neighbors ?? []) {
      const first = neighbor.anchors[0];
      const nodeId =
        first === undefined ? undefined : database.nodeIdForAnchor(first);
      if (nodeId === undefined) continue;
      signals.push({ nodeId, kind: "health", key: "" });
      for (const key of Object.keys(neighbor.attributes ?? {}))
        signals.push({ nodeId, kind: "attr", key });
    }
    return signals;
  }

  function accept(
    envelopes: readonly ObservationEnvelope[],
    now: number,
    replay: boolean,
  ): void {
    const frames = new Map<number, ObservationFrame>();
    const frame = (time: number) => {
      let existing = frames.get(time);
      if (existing === undefined) {
        existing = observationFrame(database, time);
        frames.set(time, existing);
      }
      return existing;
    };

    type LiveTrigger = {
      rule: RuleRevision;
      at: number;
      trigger: string;
      recordedHistory: boolean;
    };
    function updateLive(
      { rule, at, trigger, recordedHistory }: LiveTrigger,
      replaying: boolean,
    ): void {
      const previous = database.readCheckRuntime(rule.path);
      const current = frame(now);
      const result = run(rule, current, now);
      if (
        at === now ||
        (!recordedHistory && previous?.latest.state !== result.verdict.state)
      )
        record(rule, trigger, now, result);
      advance(rule, current, now, result, at, replaying);
    }

    const liveRules = database.readRules();
    const pendingReplay = new Map<string, LiveTrigger>();
    for (const envelope of envelopes) {
      const at = envelope.observedAt;
      if (liveRules.length === 0 && at === now) continue;
      const signals = envelopeSignals(envelope);
      const touched = new Set(signals.map(signalKey));
      const matches = (entries: readonly CheckSignal[]) =>
        entries.some((entry) =>
          touched.has(
            signalKey({
              ...entry,
              nodeId: database.resolveNodeId(entry.nodeId),
            }),
          ),
        );

      if (at < now) {
        // Repair existing raw heartbeats against the complete upload at their observation times.
        for (const heartbeat of database.readCheckEvaluationsSince(
          Math.max(at, now - checkRawRetentionMs),
        )) {
          if (!matches(heartbeat.signals)) continue;
          const rule = database.readRuleRevision(heartbeat.revisionId);
          if (rule === undefined) continue;
          record(
            rule,
            heartbeat.trigger,
            heartbeat.observedAt,
            run(rule, frame(heartbeat.observedAt), now),
          );
        }
      }

      const trigger = JSON.stringify([
        "envelope",
        envelope.observerId,
        envelope.envelopeId,
      ]);
      const historical = new Set<string>();
      if (at !== now && at >= now - checkHourRetentionMs) {
        const hourly = at < now - checkRawRetentionMs;
        for (const rule of database.readRules(at)) {
          const result = run(rule, frame(at), now, hourly);
          if (!matches(result.signals) || (hourly && !result.complete))
            continue;
          if (hourly) {
            if (
              database.recordBackfilledCheckHour(
                rule.path,
                at,
                now,
                result.verdict.state,
              )
            )
              historical.add(rule.path);
          } else {
            record(rule, trigger, at, result);
            historical.add(rule.path);
          }
        }
      }
      if (at > now) continue;

      const livePaths = database.checksForSignals(signals);
      for (const rule of liveRules) {
        const movedTarget =
          rule.binding.targetAddress !== undefined &&
          envelope.output.topology !== undefined &&
          database.readCheckRuntime(rule.path)?.targetId !==
            checkTarget(rule, frame(now), database).nodeId;
        const recordedHistory = historical.has(rule.path);
        if (!livePaths.has(rule.path) && !recordedHistory && !movedTarget)
          continue;
        const live = { rule, at, trigger, recordedHistory };
        if (replay && at < now) {
          pendingReplay.set(rule.path, live);
        } else {
          pendingReplay.delete(rule.path);
          updateLive(live, false);
        }
      }
    }
    // Buffered observations each update history. Only the upload's final state can advance live debounce.
    for (const live of pendingReplay.values()) updateLive(live, true);
  }

  function read(
    at: number,
    now: number,
    historical: boolean,
    includeUptime = false,
    includeRetiredNode?: string,
  ): TopologySurface {
    const frame = observationFrame(database, at, includeRetiredNode);
    const checks = new Map<string, CheckSurface[]>();
    const checkLinks: TopologySurface["checkLinks"] = [];
    const blackboxes = new Map<string, { address: string; scopeKey: string }>();
    const uptime: NonNullable<TopologySurface["uptime"]> = [];
    for (const rule of database.readRules(historical ? at : undefined)) {
      const { path, revisionId, binding } = rule;
      const verdict =
        (historical ? undefined : database.readCheckRuntime(path)?.latest) ??
        run(rule, frame, now).verdict;
      const sourceId = database.resolveNodeId(binding.sourceId);
      const { nodeId: targetId, targetAddress } = checkTarget(
        rule,
        frame,
        database,
      );
      if (
        frame.retired.has(sourceId) ||
        (targetId !== undefined && frame.retired.has(targetId))
      )
        continue;
      const id = checkId(path);
      const name = binding.header.name;
      const summary: CheckSurface = {
        checkId: id,
        revisionId,
        name,
        sourceId,
        verdict,
        ...(targetId === undefined ? {} : { targetId }),
      };
      const owner = targetId ?? sourceId;
      const list = checks.get(owner) ?? [];
      list.push(summary);
      checks.set(owner, list);
      if (includeUptime)
        uptime.push({ ...summary, ...database.readCheckUptime(path, at) });
      if (targetId !== undefined && sourceId !== targetId) {
        checkLinks.push({
          linkId: `check:${id}`,
          checkId: id,
          name,
          sourceId,
          targetId,
          verdict,
        });
        if (targetAddress !== undefined && !frame.nodes.has(targetId))
          blackboxes.set(targetId, targetAddress);
      }
    }
    const nodes = [...frame.topology.nodes];
    for (const [nodeId, { address, scopeKey }] of blackboxes) {
      const scope: ScopedAddress["scope"] = scopeKey.startsWith("host:")
        ? "host"
        : scopeKey.startsWith("lan:")
          ? "lan"
          : "global";
      nodes.push(
        withGuardrail(
          {
            nodeId,
            title: address,
            href: `/nodes/${encodeURIComponent(nodeId)}`,
            healthState: "unknown",
            nodeIndicator: "unknown",
            authority: "neighbor",
            lifecycle: "alwaysOn",
            lanScopes: scope === "lan" ? [scopeKey] : [],
            addresses: [
              {
                address,
                scope,
                scopeKey,
                addressRole: "owned",
                claimAuthority: "neighbor",
              },
            ],
            attributes: {},
            attributeRevisions: {},
            blocks: [],
            addressConflicts: [],
            checks: [],
          },
          database.readGuardrail(nodeId),
        ),
      );
    }
    return {
      ...frame.topology,
      nodes: nodes.map((node) =>
        withCheckIndicators(node, checks.get(node.nodeId) ?? []),
      ),
      checkLinks,
      ...(includeUptime ? { uptime } : {}),
    };
  }

  return {
    /** Called inside the transaction that accepts a first-seen observation. */
    accept,
    /** Called inside the same transaction that creates or ends this revision. */
    activate(
      path: string,
      revision: RuleRevision | undefined,
      now: number,
    ): void {
      if (revision === undefined) {
        database.removeCheckRuntime(path);
        return;
      }
      const frame = observationFrame(database, now);
      const result = run(revision, frame, now);
      record(revision, `revision:${revision.revisionId}`, now, result);
      advance(revision, frame, now, result);
    },
    sweep(now: number): void {
      if (lastSweep !== undefined && now - lastSweep < sweepInterval) return;
      const rules = database.readRules();
      database.transact(() => {
        database.maintainEvaluations(now);
        if (rules.length === 0) return;
        const frame = observationFrame(database, now);
        const tick = Math.floor(now / sweepInterval) * sweepInterval;
        const trigger = `sweep:${tick}`;
        for (const rule of rules) {
          if (database.hasCheckEvaluation(rule.path, trigger)) continue;
          const result = run(rule, frame, now);
          record(rule, trigger, now, result);
          advance(rule, frame, now, result);
        }
      });
      lastSweep = now;
    },
    read,
  };
}

export type CheckService = ReturnType<typeof createCheckService>;

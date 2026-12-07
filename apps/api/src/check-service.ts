import {
  advanceCheckRuntime,
  collectorErrors as extractCollectorErrors,
  confirmedRuntimeVerdict,
  deriveNodeIndicator,
  projectCheckTopology,
  projectNodeSurface,
  projectRetiredNode,
  rulePathSchema,
  unobservedAddressNode,
  withGuardrail,
  type CheckResultCollectionItem,
  type CheckResultResponse,
  type CheckSurface,
  type CheckTopologyLinkItem,
  type CheckVerdict,
  type NodeStatusChecks,
  type NodeStatusConflicts,
  type NodeStatusFull,
  type NodeStatusIndicator,
  type NodeStatusOnline,
  type NodeStatusPart,
  type NodeSurface,
  type ObservationEnvelope,
  type TopologySurface,
} from "@enoki/core";
import {
  checkRawRetentionMs,
  type CenterDatabase,
  type CheckRevision,
  type CheckSignal,
  type NeighborCorrection,
} from "@enoki/db";
import type { CheckRead } from "@enoki/engine";

import type { Observability } from "./observability.ts";
import {
  checkTarget,
  checkIsRetired,
  createQueryContext,
  evaluateCheck,
  observationFrame,
  resolveNodeAt,
  type CheckEvaluationOutcome,
  type ObservationFrame,
  type QueryContext,
} from "./rule-data.ts";
import { checkRunnerFor } from "./rule-runners.ts";
import type { SnapshotCache } from "./snapshot-cache.ts";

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
  snapshots?: SnapshotCache,
) {
  let lastSweep: number | undefined;

  function runnerFor(rule: CheckRevision) {
    return checkRunnerFor(rule);
  }

  type RunResult =
    | {
        status: "evaluated";
        verdict: CheckVerdict;
        signals: CheckSignal[];
      }
    | {
        status: "failed";
        error: string;
        signals: CheckSignal[];
      };

  function run(
    rule: CheckRevision,
    frame: ObservationFrame,
    now: number,
  ): RunResult {
    const dependencies = new Map<string, CheckSignal>();
    try {
      const { verdict } = evaluateCheck(
        database,
        frame,
        rule,
        now,
        reportEvaluation,
        {
          onRead(read) {
            for (const signal of readSignals(read))
              dependencies.set(signalKey(signal), signal);
          },
          getRunner: () => runnerFor(rule),
        },
      );
      return {
        status: "evaluated",
        verdict,
        signals: [...dependencies.values()],
      };
    } catch (error) {
      return {
        status: "failed",
        error:
          error instanceof Error
            ? error.message
            : "The check could not be evaluated.",
        signals: [...dependencies.values()],
      };
    }
  }

  function advance(
    rule: CheckRevision,
    frame: ObservationFrame,
    now: number,
    result: RunResult,
    observedAt?: number,
    replay = false,
  ): void {
    const { path, revisionId, binding } = rule;
    const previous = database.readCheckRuntime(path);
    const { nodeId: targetId } = checkTarget(rule, frame, database);
    const { runtime, transition } = advanceCheckRuntime({
      previous,
      revisionId,
      debounce: binding.header.debounce ?? 1,
      result,
      now,
      ...(observedAt === undefined ? {} : { observedAt }),
      ...(replay ? { replay: true } : {}),
      ...(targetId === undefined ? {} : { targetId }),
      evaluatePriorRevision: (priorRevisionId) => {
        const old = database.readRuleRevision(priorRevisionId, "check");
        return old === undefined ? undefined : run(old, frame, now);
      },
    });

    if (transition !== undefined) {
      database.recordTransition(
        {
          kind: "transitionEvent",
          observedAt: now,
          checkId: checkId(path),
          name: binding.header.name,
          nodeId: targetId ?? database.resolveNodeId(binding.sourceId),
          previousRevisionId: transition.previousRevisionId,
          revisionId: transition.revisionId,
          before: transition.before,
          after: transition.after,
          transitionCause: transition.transitionCause,
        },
        transition.notification,
      );
    }
    database.writeCheckRuntime(
      path,
      runtime,
      result.status === "failed"
        ? result.signals.length > 0
          ? result.signals
          : undefined
        : result.signals,
    );
  }

  function record(
    rule: CheckRevision,
    trigger: string,
    observedAt: number,
    result: RunResult,
    previous = database.readCheckRuntime(rule.path),
  ): void {
    if (result.status === "failed") {
      const runtimeConfirmed = confirmedRuntimeVerdict(previous, observedAt);
      const lastConfirmed =
        previous === undefined ||
        (previous.stable?.confirmedAt ?? previous.lastObservationAt ?? 0) <=
          observedAt
          ? runtimeConfirmed === undefined
            ? undefined
            : {
                verdict: runtimeConfirmed.verdict,
                confirmedAt: runtimeConfirmed.confirmedAt,
              }
          : database.readLastConfirmedVerdict(rule.path, observedAt);
      database.recordCheckEvaluation({
        path: rule.path,
        trigger,
        observedAt,
        revisionId: rule.revisionId,
        outcome: {
          status: "failed",
          errorCode: "check_evaluation_failed",
          error: result.error,
          ...(lastConfirmed === undefined ? {} : { lastConfirmed }),
        },
        signals: result.signals,
      });
      return;
    }
    database.recordCheckEvaluation({
      path: rule.path,
      trigger,
      observedAt,
      revisionId: rule.revisionId,
      outcome: { status: "evaluated", verdict: result.verdict },
      signals: result.signals,
    });
  }

  function envelopeSignals(
    envelope: ObservationEnvelope,
    observed: ObservationFrame,
  ): CheckSignal[] {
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
      const nodeId = observed.nodeIdForNeighbor(neighbor.anchors);
      if (nodeId === undefined) continue;
      signals.push({ nodeId, kind: "health", key: "" });
      for (const key of Object.keys(neighbor.attributes ?? {}))
        signals.push({ nodeId, kind: "attr", key });
    }
    return signals;
  }

  function createAcceptBatch(
    envelopes: readonly ObservationEnvelope[],
    now: number,
    replay: boolean,
    corrections: readonly NeighborCorrection[],
    reachesLiveFrontier = true,
  ) {
    type LiveTrigger = {
      rule: CheckRevision;
      at: number;
      trigger: string;
      recordedHistory: boolean;
    };
    const changes: readonly (ObservationEnvelope | NeighborCorrection)[] =
      corrections.length === 0
        ? envelopes
        : [...envelopes, ...corrections].sort(
            (a, b) => a.observedAt - b.observedAt,
          );
    const pendingReplay = new Map<string, LiveTrigger>();
    const pendingLive = new Map<string, LiveTrigger>();
    let nextIndex = 0;

    function createSliceReaders() {
      const frames = new Map<number, ObservationFrame>();
      const frame = (time: number) => {
        let existing = frames.get(time);
        if (existing === undefined) {
          existing = observationFrame(database, time);
          frames.set(time, existing);
        }
        return existing;
      };
      return {
        frame,
        skipHistorical: (rule: CheckRevision, time: number): boolean =>
          checkIsRetired(
            rule,
            frame(time),
            database,
            frame(Math.max(now, time)).retired,
          ),
        updateLive: (
          { rule, at, trigger, recordedHistory }: LiveTrigger,
          replaying: boolean,
        ): void => {
          const previous = database.readCheckRuntime(rule.path);
          if (
            previous?.lastObservationAt !== undefined &&
            at < previous.lastObservationAt
          ) {
            return;
          }
          const current = frame(now);
          const result = run(rule, current, now);
          const resultState =
            result.status === "failed" ? "failed" : result.verdict.state;
          if (
            at === now ||
            (!recordedHistory && previous?.latest.state !== resultState)
          ) {
            record(rule, trigger, now, result, previous);
          }
          advance(rule, current, now, result, at, replaying);
        },
      };
    }

    function runSliceRange(limit: number): number {
      if (nextIndex >= changes.length) return 0;
      const { frame, skipHistorical, updateLive } = createSliceReaders();
      const liveRules = database
        .readRules(undefined, "check")
        .filter((rule) => !checkIsRetired(rule, frame(now), database));
      const endIndex = Math.min(changes.length, nextIndex + Math.max(1, limit));
      const sliceStart = nextIndex;
      while (nextIndex < endIndex) {
        const envelope = changes[nextIndex]!;
        nextIndex++;
        const at = envelope.observedAt;
        if (liveRules.length === 0 && at === now) continue;
        const signals =
          "signals" in envelope
            ? envelope.signals
            : envelopeSignals(envelope, frame(at));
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

        const trigger = JSON.stringify([
          "envelope",
          envelope.observerId,
          envelope.envelopeId,
        ]);
        const historical = new Set<string>();
        if (at < now && at >= now - checkRawRetentionMs) {
          for (const rule of database.readRules(at, "check")) {
            if (skipHistorical(rule, at)) continue;
            const result = run(rule, frame(at), now);
            if (!matches(result.signals)) continue;
            record(rule, trigger, at, result);
            historical.add(rule.path);
          }
        }
        if (at > now) continue;

        const livePaths = database.checksForSignals(signals);
        for (const rule of liveRules) {
          const movedTarget =
            rule.binding.targetAddress !== undefined &&
            "output" in envelope &&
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
            pendingLive.set(rule.path, live);
          }
        }
      }
      if (nextIndex === changes.length && reachesLiveFrontier) {
        for (const live of pendingReplay.values()) updateLive(live, true);
        for (const live of pendingLive.values()) updateLive(live, false);
      }
      return endIndex - sliceStart;
    }

    return {
      totalItems: changes.length,
      reachesLiveFrontier,
      remainingItems: (): number => changes.length - nextIndex,
      oldestRemainingAt: (): number | undefined =>
        changes[nextIndex]?.observedAt,
      isDone: (): boolean => nextIndex >= changes.length,
      runAllSync: (): void => {
        if (changes.length === 0) return;
        runSliceRange(changes.length);
      },
      runNextSlice: (limit: number): number => runSliceRange(limit),
    };
  }

  function accept(
    envelopes: readonly ObservationEnvelope[],
    now: number,
    replay: boolean,
    corrections: readonly NeighborCorrection[],
    reachesLiveFrontier = true,
  ): void {
    createAcceptBatch(
      envelopes,
      now,
      replay,
      corrections,
      reachesLiveFrontier,
    ).runAllSync();
  }

  /** Prepares a chronologically ordered catchup session for multi-slice async evaluation. */
  function prepareCatchup(
    envelopes: readonly ObservationEnvelope[],
    acceptedAt: number,
    corrections: readonly NeighborCorrection[],
    reachesLiveFrontier = true,
  ) {
    const {
      totalItems,
      reachesLiveFrontier: convergesFrontier,
      remainingItems,
      oldestRemainingAt,
      isDone,
      runNextSlice,
    } = createAcceptBatch(
      envelopes,
      acceptedAt,
      true,
      corrections,
      reachesLiveFrontier,
    );
    return {
      totalItems,
      reachesLiveFrontier: convergesFrontier,
      remainingItems,
      oldestRemainingAt,
      isDone,
      runNextSlice,
    };
  }

  function outcomeFields(
    outcome: Exclude<CheckEvaluationOutcome, { status: "inactive" }>,
    rulePath: string,
    at: number,
  ) {
    if (outcome.status === "evaluated") {
      return { status: "evaluated" as const, verdict: outcome.verdict };
    }
    if (outcome.status === "insufficient") {
      return {
        status: "insufficient" as const,
        coverage: { retainedFrom: outcome.retainedFrom },
      };
    }
    const lastConfirmed = database.readLastConfirmedVerdict(rulePath, at);
    return {
      status: "failed" as const,
      errorCode: "check_evaluation_failed" as const,
      error: outcome.error,
      ...(lastConfirmed === undefined ? {} : { lastConfirmed }),
    };
  }

  function evaluateSurfaceCheck(
    query: ReturnType<typeof createQueryContext>,
    rule: CheckRevision,
  ) {
    const outcome = query.evaluateCheckRule(rule, reportEvaluation, {
      getRunner: () => runnerFor(rule),
    });
    if (outcome.status === "inactive") return undefined;
    const check: CheckSurface = {
      checkId: checkId(rule.path),
      revisionId: rule.revisionId,
      name: rule.binding.header.name,
      sourceId: outcome.sourceId,
      ...(outcome.targetId === undefined ? {} : { targetId: outcome.targetId }),
      ...outcomeFields(outcome, rule.path, query.at),
    };
    return {
      check,
      ...(outcome.targetAddress === undefined
        ? {}
        : { targetAddress: outcome.targetAddress }),
    };
  }

  function collectTargetAddressNodes(
    at: number,
    query: QueryContext,
    baseNodes: readonly NodeSurface[],
  ): NodeSurface[] {
    const nodes = new Map(baseNodes.map((node) => [node.nodeId, node]));
    const guardrails = database.readGuardrails();
    for (const rule of database.readRules(at, "check")) {
      const sourceId = query.resolveEndpoint(rule.binding.sourceId);
      const { nodeId: targetId, targetAddress } = query.targetOf(rule);
      if (
        query.retiredAt(sourceId) !== undefined ||
        (targetId !== undefined && query.retiredAt(targetId) !== undefined)
      ) {
        continue;
      }
      if (
        targetAddress !== undefined &&
        targetId !== undefined &&
        !nodes.has(targetId)
      ) {
        nodes.set(
          targetId,
          withGuardrail(
            projectNodeSurface(unobservedAddressNode(targetId, targetAddress)),
            guardrails.get(targetId),
          ),
        );
      }
    }
    return [...nodes.values()];
  }

  function findNodeAt(
    requestedId: string,
    at: number,
    now: number,
    query = createQueryContext(database, at, now, undefined, snapshots),
  ):
    | {
        kind: "retired";
        retirement: NonNullable<ReturnType<CenterDatabase["readRetirement"]>>;
        snapshot: NodeSurface;
      }
    | {
        kind: "active";
        nodeId: string;
        query: QueryContext;
      }
    | undefined {
    const resolved = resolveNodeAt(database, requestedId, at, () =>
      query.frame(),
    );
    if (resolved === undefined) return undefined;
    if (resolved.kind === "retired") {
      return {
        kind: "retired",
        retirement: resolved.retirement,
        snapshot: resolved.snapshot,
      };
    }
    return { kind: "active", nodeId: resolved.nodeId, query };
  }

  /** Projects verdicts at the requested time without recording heartbeats or advancing debounce. */
  function read(
    at: number,
    now: number,
    query = createQueryContext(database, at, now, undefined, snapshots),
  ): TopologySurface {
    const frame = query.frame();
    const cached = snapshots?.getDirectory(database, at, "status", now);
    if (cached !== undefined) return cached;
    const summaries: {
      check: CheckSurface;
      targetAddress?: { address: string; scopeKey: string };
    }[] = [];
    for (const rule of database.readRules(at, "check")) {
      const summary = evaluateSurfaceCheck(query, rule);
      if (summary === undefined) continue;
      summaries.push(summary);
    }
    const topology = projectCheckTopology(
      frame.topology,
      summaries,
      database.readGuardrails(),
    );
    return snapshots === undefined
      ? topology
      : snapshots.setDirectory(
          database,
          at,
          "status",
          topology,
          query.validUntilNow(),
        );
  }

  /** Projects node directory and topology without evaluating omitted status or cross-node checks. */
  function readDirectory(
    at: number,
    now: number,
    includes: { status: boolean; checkLinks: boolean },
    query = createQueryContext(database, at, now, undefined, snapshots),
  ): TopologySurface {
    if (includes.status) return read(at, now, query);
    const frame = query.frame();
    const dirKey = includes.checkLinks ? "links" : "base";
    const cached = snapshots?.getDirectory(database, at, dirKey, now);
    if (cached !== undefined) return cached;
    if (!includes.checkLinks) {
      const topology = {
        ...frame.topology,
        nodes: collectTargetAddressNodes(at, query, frame.topology.nodes),
      };
      return snapshots === undefined
        ? topology
        : snapshots.setDirectory(
            database,
            at,
            "base",
            topology,
            query.validUntilNow(),
          );
    }
    const summaries: {
      check: CheckSurface;
      targetAddress?: { address: string; scopeKey: string };
    }[] = [];
    for (const rule of database.readRules(at, "check")) {
      const sourceId = query.resolveEndpoint(rule.binding.sourceId);
      const { nodeId: targetId } = query.targetOf(rule);
      if (targetId === undefined || targetId === sourceId) continue;
      const summary = evaluateSurfaceCheck(query, rule);
      if (summary !== undefined) summaries.push(summary);
    }
    const topology = projectCheckTopology(
      frame.topology,
      summaries,
      database.readGuardrails(),
    );
    const result = {
      ...topology,
      nodes: collectTargetAddressNodes(at, query, topology.nodes),
    };
    return snapshots === undefined
      ? result
      : snapshots.setDirectory(
          database,
          at,
          "links",
          result,
          query.validUntilNow(),
        );
  }

  /** Evaluates only the checks owned by `requestedId`, or all topology checks when `evaluateAllChecks` is set. */
  function readForNode(
    requestedId: string,
    at: number,
    now: number,
    evaluateChecks = true,
    evaluateAllChecks = false,
  ) {
    const found = findNodeAt(requestedId, at, now);
    if (found === undefined) return undefined;
    if (found.kind === "retired") {
      const node = projectRetiredNode(
        found.snapshot,
        found.retirement,
        database.readGuardrail(found.retirement.nodeId),
      );
      return {
        node,
        at: found.retirement.snapshotAt,
        requestedAt: at,
        topology: {
          at: found.retirement.snapshotAt,
          nodes: [node],
          lanScopes: [],
          links: [],
          checkLinks: [],
        },
        frame: undefined,
        query: undefined,
      };
    }
    const { nodeId, query } = found;
    const frame = query.frame();
    if (evaluateChecks) {
      const cachedStatus = snapshots?.getDirectory(database, at, "status", now);
      const cachedNode = cachedStatus?.nodes.find(
        (entry) => entry.nodeId === nodeId,
      );
      if (cachedStatus !== undefined && cachedNode !== undefined) {
        return {
          node: cachedNode,
          at: cachedStatus.at,
          requestedAt: at,
          topology: cachedStatus,
          frame,
          query,
        };
      }
    }
    const baseTopology = frame.nodes.has(nodeId)
      ? frame.topology
      : {
          ...frame.topology,
          nodes: collectTargetAddressNodes(at, query, frame.topology.nodes),
        };
    if (!evaluateChecks) {
      const node = baseTopology.nodes.find((entry) => entry.nodeId === nodeId);
      if (node === undefined) return undefined;
      return {
        node,
        at: baseTopology.at,
        requestedAt: at,
        topology: baseTopology,
        frame,
        query,
      };
    }
    const summaries: {
      check: CheckSurface;
      targetAddress?: { address: string; scopeKey: string };
    }[] = [];
    for (const rule of database.readRules(at, "check")) {
      const sourceId = query.resolveEndpoint(rule.binding.sourceId);
      const { nodeId: targetId } = query.targetOf(rule);
      if (!evaluateAllChecks && (targetId ?? sourceId) !== nodeId) continue;
      const summary = evaluateSurfaceCheck(query, rule);
      if (summary !== undefined) summaries.push(summary);
    }
    const topology = projectCheckTopology(
      baseTopology,
      summaries,
      database.readGuardrails(),
    );
    const node = topology.nodes.find((entry) => entry.nodeId === nodeId);
    if (node === undefined) return undefined;
    return { node, at: topology.at, requestedAt: at, topology, frame, query };
  }

  function onlineFields(node: NodeSurface) {
    return {
      ...(node.lastSelfAt === undefined ? {} : { lastSelfAt: node.lastSelfAt }),
      ...(node.lastSeenAt === undefined ? {} : { lastSeenAt: node.lastSeenAt }),
      ...(node.collectorErrors === undefined
        ? {}
        : { collectorErrors: node.collectorErrors }),
    };
  }

  function readCanonicalOnlineStatus(
    nodeId: string,
    at: number,
  ): NodeStatusOnline | undefined {
    const hasSelf = database.hasSelfObservationAt(nodeId, at);
    const activeNeighborAt = database.activeNeighborObservedAt(nodeId, at);
    if (!hasSelf && activeNeighborAt === undefined) {
      return undefined;
    }
    const onlineState = database.readNodeOnlineStateAt(nodeId, at);
    const attrs = database.readNodeAttributesAt(nodeId, at);
    const declaredLifecycle =
      attrs["sys.lifecycle"]?.claimAuthority === "self" &&
      typeof attrs["sys.lifecycle"].value === "string"
        ? attrs["sys.lifecycle"].value
        : undefined;
    const lifecycle =
      declaredLifecycle === "ephemeral" ? "ephemeral" : "alwaysOn";
    const lastSelfAt = database.lastSelfObservationAt(nodeId, at);
    let lastSeenAt: number | undefined;
    const tailnetOnline = attrs["overlay.tailnet.online"];
    if (tailnetOnline?.value === false) {
      const tailnetContact = attrs["overlay.tailnet.last_seen_at"];
      const contactAt =
        tailnetContact !== undefined &&
        typeof tailnetContact.value === "number" &&
        tailnetContact.value >= 0 &&
        tailnetContact.value <= tailnetContact.lastConfirmedMs
          ? tailnetContact.value
          : database.lastAttributeConfirmationAt(
              nodeId,
              "overlay.tailnet.online",
              tailnetOnline.claimAuthority,
              true,
              at,
            );
      lastSeenAt =
        contactAt === undefined
          ? lastSelfAt
          : Math.max(lastSelfAt ?? contactAt, contactAt);
    } else {
      lastSeenAt =
        activeNeighborAt === undefined
          ? lastSelfAt
          : Math.max(lastSelfAt ?? activeNeighborAt, activeNeighborAt);
    }
    const errors = extractCollectorErrors(
      Object.fromEntries(
        Object.entries(attrs).map(([key, revision]) => [key, revision.value]),
      ),
    );
    return {
      at,
      nodeId,
      lifecycle,
      onlineState,
      ...(lastSelfAt === undefined ? {} : { lastSelfAt }),
      ...(lastSeenAt === undefined ? {} : { lastSeenAt }),
      ...errors,
    };
  }

  function readNodeStatus(
    requestedId: string,
    at: number,
    now: number,
    part?: NodeStatusPart,
  ):
    | NodeStatusFull
    | NodeStatusOnline
    | NodeStatusChecks
    | NodeStatusConflicts
    | NodeStatusIndicator
    | undefined {
    let cachedQuery: QueryContext | undefined;
    if (part === "online") {
      const resolved = resolveNodeAt(database, requestedId, at, () =>
        (cachedQuery ??= createQueryContext(
          database,
          at,
          now,
          undefined,
          snapshots,
        )).frame(),
      );
      if (resolved === undefined) return undefined;
      if (resolved.kind === "retired") {
        const retired = projectRetiredNode(
          resolved.snapshot,
          resolved.retirement,
          database.readGuardrail(resolved.retirement.nodeId),
        );
        return {
          at,
          nodeId: retired.nodeId,
          lifecycle: retired.lifecycle,
          retiredAt: resolved.retirement.retiredAt,
          snapshotAt: resolved.retirement.snapshotAt,
          onlineState: retired.onlineState,
          ...onlineFields(retired),
        };
      }
      if (/^n[0-9]{8,}$/u.test(resolved.nodeId)) {
        const online = readCanonicalOnlineStatus(resolved.nodeId, at);
        if (online !== undefined) return online;
      }
    }
    const found = findNodeAt(requestedId, at, now, cachedQuery);
    if (found === undefined) return undefined;
    if (found.kind === "retired") {
      const retired = projectRetiredNode(
        found.snapshot,
        found.retirement,
        database.readGuardrail(found.retirement.nodeId),
      );
      const base = {
        at,
        nodeId: retired.nodeId,
        lifecycle: retired.lifecycle,
        retiredAt: found.retirement.retiredAt,
        snapshotAt: found.retirement.snapshotAt,
      };
      if (part === "online") {
        return {
          ...base,
          onlineState: retired.onlineState,
          ...onlineFields(retired),
        };
      }
      if (part === "checks") {
        return { ...base, checks: [] };
      }
      if (part === "conflicts") {
        return { ...base, topologyConflicts: retired.topologyConflicts };
      }
      if (part === "indicator") {
        return {
          ...base,
          nodeIndicator: retired.nodeIndicator,
          activeAlerts: [],
        };
      }
      return {
        ...base,
        onlineState: retired.onlineState,
        topologyConflicts: retired.topologyConflicts,
        nodeIndicator: retired.nodeIndicator,
        activeAlerts: [],
        ...onlineFields(retired),
      };
    }

    const { nodeId, query } = found;
    const frame = query.frame();
    const surface =
      frame.nodes.get(nodeId) ??
      collectTargetAddressNodes(at, query, []).find(
        (entry) => entry.nodeId === nodeId,
      );
    if (surface === undefined) return undefined;
    const base = {
      at,
      nodeId: surface.nodeId,
      lifecycle: surface.lifecycle,
    };
    if (part === "online") {
      return {
        ...base,
        onlineState: surface.onlineState,
        ...onlineFields(surface),
      };
    }
    if (part === "conflicts") {
      return { ...base, topologyConflicts: surface.topologyConflicts };
    }
    if (part === "checks") {
      const { items } = readCheckResults(
        at,
        now,
        { node: surface.nodeId },
        query,
      );
      return { ...base, checks: items };
    }
    const indicator = deriveNodeIndicator({
      onlineState: surface.onlineState,
      activeAlerts: surface.activeAlerts,
    });
    if (part === "indicator") {
      return {
        ...base,
        nodeIndicator: indicator,
        activeAlerts: surface.activeAlerts,
        ...(surface.highestAlertSeverity === undefined
          ? {}
          : { highestAlertSeverity: surface.highestAlertSeverity }),
      };
    }
    return {
      ...base,
      onlineState: surface.onlineState,
      topologyConflicts: surface.topologyConflicts,
      nodeIndicator: indicator,
      activeAlerts: surface.activeAlerts,
      ...(surface.highestAlertSeverity === undefined
        ? {}
        : { highestAlertSeverity: surface.highestAlertSeverity }),
      ...onlineFields(surface),
    };
  }

  function buildCheckItem(
    rule: CheckRevision,
    outcome: Exclude<CheckEvaluationOutcome, { status: "inactive" }>,
    at: number,
  ): CheckResultCollectionItem {
    return {
      checkId: checkId(rule.path),
      revisionId: rule.revisionId,
      name: rule.binding.header.name,
      sourceId: outcome.sourceId,
      ...(outcome.targetId === undefined ? {} : { targetId: outcome.targetId }),
      ownerNodeId: outcome.ownerNodeId,
      ...outcomeFields(outcome, rule.path, at),
    };
  }

  function readCheck(
    id: string,
    at: number,
    now: number,
    query = createQueryContext(database, at, now, undefined, snapshots),
  ): CheckResultResponse | undefined {
    const path = `checks/${id}.ts`;
    const rule = database.readRuleAt(path, at, "check");
    const lifespan = database.readRuleLifespan(path, at);
    if (lifespan === undefined) return undefined;
    if (rule === undefined) {
      return {
        at,
        checkId: id,
        status: "inactive",
        firstActivatedAt: lifespan.firstActivatedAt,
        ...(lifespan.latestEndedAt === undefined
          ? {}
          : { latestEndedAt: lifespan.latestEndedAt }),
      };
    }
    const outcome = query.evaluateCheckRule(rule, reportEvaluation, {
      getRunner: () => runnerFor(rule),
    });
    if (outcome.status === "inactive") {
      return {
        at,
        checkId: id,
        status: "inactive",
        firstActivatedAt: lifespan.firstActivatedAt,
        ...(lifespan.latestEndedAt === undefined
          ? {}
          : { latestEndedAt: lifespan.latestEndedAt }),
        retiredAt: outcome.retiredAt,
      };
    }
    return { at, ...buildCheckItem(rule, outcome, at) };
  }

  function readCheckResults(
    at: number,
    now: number,
    options: {
      node?: string;
      includeRecent?: boolean;
      includeAvailability?: boolean;
    } = {},
    query = createQueryContext(database, at, now, undefined, snapshots),
  ): { at: number; items: CheckResultCollectionItem[] } {
    const filterNodeId =
      options.node === undefined
        ? undefined
        : query.resolveEndpoint(options.node);
    if (
      filterNodeId !== undefined &&
      query.retiredAt(filterNodeId) !== undefined
    ) {
      return { at, items: [] };
    }
    const items: CheckResultCollectionItem[] = [];
    for (const rule of database.readRules(at, "check")) {
      if (filterNodeId !== undefined) {
        const sourceId = query.resolveEndpoint(rule.binding.sourceId);
        const { nodeId: targetId } = query.targetOf(rule);
        if ((targetId ?? sourceId) !== filterNodeId) continue;
      }
      const outcome = query.evaluateCheckRule(rule, reportEvaluation, {
        getRunner: () => runnerFor(rule),
      });
      if (outcome.status === "inactive") continue;
      const item = buildCheckItem(rule, outcome, at);
      items.push({
        ...item,
        ...(options.includeRecent
          ? {
              recent: database.readRecentCheckEvaluations(rule.path, at, now),
            }
          : {}),
        ...(options.includeAvailability
          ? { availability: database.readCheckAvailability(rule.path, at, now) }
          : {}),
      });
    }
    return { at, items };
  }

  function formatCheckLink(
    rulePath: string,
    name: string,
    at: number,
    outcome: CheckEvaluationOutcome,
  ): CheckTopologyLinkItem | undefined {
    if (
      outcome.status === "inactive" ||
      outcome.targetId === undefined ||
      outcome.targetId === outcome.sourceId
    )
      return undefined;
    const id = checkId(rulePath);
    return {
      kind: "check",
      linkId: `check:${id}`,
      checkId: id,
      name,
      sourceId: outcome.sourceId,
      targetId: outcome.targetId,
      ...outcomeFields(outcome, rulePath, at),
    };
  }

  function evaluateCrossCheckRule(
    query: QueryContext,
    rule: CheckRevision,
  ): CheckTopologyLinkItem | undefined {
    const sourceId = query.resolveEndpoint(rule.binding.sourceId);
    const { nodeId: targetId } = query.targetOf(rule);
    if (targetId === undefined || targetId === sourceId) return undefined;
    if (
      query.retiredAt(sourceId) !== undefined ||
      query.retiredAt(targetId) !== undefined
    )
      return undefined;
    const outcome = query.evaluateCheckRule(rule, reportEvaluation, {
      getRunner: () => runnerFor(rule),
    });
    return formatCheckLink(
      rule.path,
      rule.binding.header.name,
      query.at,
      outcome,
    );
  }

  function readCheckLinks(
    at: number,
    now: number,
    filterNodeId?: string,
    query: QueryContext = createQueryContext(
      database,
      at,
      now,
      undefined,
      snapshots,
    ),
  ): CheckTopologyLinkItem[] {
    const links: CheckTopologyLinkItem[] = [];
    for (const rule of database.readRules(at, "check")) {
      const sourceId = query.resolveEndpoint(rule.binding.sourceId);
      const { nodeId: targetId } = query.targetOf(rule);
      if (targetId === undefined || targetId === sourceId) continue;
      if (
        filterNodeId !== undefined &&
        sourceId !== filterNodeId &&
        targetId !== filterNodeId
      )
        continue;
      const link = evaluateCrossCheckRule(query, rule);
      if (link !== undefined) links.push(link);
    }
    return links;
  }

  function readCheckLink(
    id: string,
    at: number,
    now: number,
  ): CheckTopologyLinkItem | undefined {
    const path = `checks/${id}.ts`;
    if (!rulePathSchema.safeParse(path).success) return undefined;
    const rule = database.readRuleAt(path, at, "check");
    if (rule === undefined) return undefined;
    return evaluateCrossCheckRule(
      createQueryContext(database, at, now, undefined, snapshots),
      rule,
    );
  }

  return {
    /** Called inside the transaction that accepts a first-seen observation. */
    accept,
    prepareCatchup,
    /** Called inside the same transaction that creates or ends this revision. */
    activate(
      path: string,
      revision: CheckRevision | undefined,
      now: number,
    ): void {
      if (revision === undefined) {
        database.removeCheckRuntime(path);
        return;
      }
      const frame = observationFrame(database, now);
      if (checkIsRetired(revision, frame, database)) return;
      const result = run(revision, frame, now);
      record(revision, `revision:${revision.revisionId}`, now, result);
      advance(revision, frame, now, result);
    },
    sweep(now: number): void {
      if (lastSweep !== undefined && now - lastSweep < sweepInterval) return;
      const rules = database.readRules(undefined, "check");
      database.transact(() => {
        database.maintainEvaluations(now);
        if (rules.length === 0) return;
        const frame = observationFrame(database, now);
        const tick = Math.floor(now / sweepInterval) * sweepInterval;
        const trigger = `sweep:${tick}`;
        for (const rule of rules) {
          if (checkIsRetired(rule, frame, database)) continue;
          const swept = database.hasCheckEvaluation(rule.path, trigger);
          if (swept && !database.readCheckRuntime(rule.path)?.needsRefresh)
            continue;
          const result = run(rule, frame, now);
          // A migrated dependency refreshes current state without adding a second heartbeat to this bucket.
          if (!swept) record(rule, trigger, now, result);
          advance(rule, frame, now, result, undefined, swept);
        }
      });
      lastSweep = now;
    },
    read,
    readDirectory,
    readForNode,
    readNodeStatus,
    readCheck,
    readCheckResults,
    readCheckLinks,
    readCheckLink,
  };
}

export type CheckService = ReturnType<typeof createCheckService>;
export type CatchupSession = ReturnType<CheckService["prepareCatchup"]>;

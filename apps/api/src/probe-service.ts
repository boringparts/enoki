import {
  rulePathSchema,
  type ObservationEnvelope,
  type ProbeAvailabilitySummary,
  type ProbeLink,
  type ProbeResultCollectionItem,
  type ProbeResultResponse,
  type ProbeResultsCollection,
  type ProbeVerdict,
  type ProgrammaticReading,
} from "@enoki/core";
import {
  probeRawRetainedFrom,
  type CenterDatabase,
  type ProbeRevision,
  type ProbeSignal,
} from "@enoki/db";
import type { ProbeRead } from "@enoki/engine";

import type { Observability } from "./observability.ts";
import {
  createQueryContext,
  envelopeSignals,
  probeEnvelopeTrigger,
  evaluateProbe,
  observationFrame,
  observePublishedLanScopes,
  readSignals,
  resolveRuleTarget,
  ruleTargetsRetired,
  signalKey,
  type ObservationFrame,
  type ProbeEvaluationOutcome,
  type QueryContext,
} from "./rule-data.ts";
import { probeRunnerFor } from "./rule-runners.ts";
import type {
  SnapshotCache,
  SnapshotProbeBundle,
  SnapshotProbeItem,
} from "./snapshot-cache.ts";

const sweepInterval = 30_000;

function probeIdFromPath(path: string): string {
  return path.slice("probes/".length, -".ts".length);
}

/** Host-level point-in-time summary of one probe for alert evaluation and internal orchestration. */
export type HostProbeSnapshot = {
  readonly probeId: string;
  readonly path: string;
  readonly revisionId: number;
  readonly name: string;
  readonly sourceId: string;
  readonly targetId?: string;
  readonly ownerNodeId: string;
  readonly status: "evaluated" | "failed" | "insufficient";
  readonly verdict?: ProbeVerdict;
  readonly staleInput?: boolean;
  readonly reading?: ProgrammaticReading;
  readonly error?: string;
  readonly retainedFrom?: number;
  readonly consecutiveFailures: number;
  readonly availability: ProbeAvailabilitySummary;
};

/** Owns probe evaluation scheduling, historical point-in-time evaluation, topology probe links, and host-level snapshots. */
export function createProbeService(
  database: CenterDatabase,
  reportEvaluation: Observability["probeEvaluationFinished"],
  snapshots?: SnapshotCache,
  leaseExpiryGraceUntil = () => Number.NEGATIVE_INFINITY,
  wallNow?: () => number,
) {
  let lastSweep: number | undefined;

  const scheduled = new Map<
    string,
    { revisionId: number; evaluatedAt: number; result: RunResult }
  >();

  type RunResult =
    | {
        status: "evaluated";
        verdict: ProbeVerdict;
        nextExpiryAt: number;
        staleInput: boolean;
        signals: ProbeSignal[];
      }
    | {
        status: "failed";
        error: string;
        signals: ProbeSignal[];
      };

  type IsInputEvent = (signal: ProbeSignal, at: number) => boolean;

  function run(
    rule: ProbeRevision,
    frame: ObservationFrame,
    now: number,
    {
      query,
      isInputEvent,
      revisionActivation = false,
    }: {
      query?: QueryContext;
      isInputEvent?: IsInputEvent | undefined;
      revisionActivation?: boolean;
    } = {},
  ): RunResult {
    const at = frame.topology.at;
    const evalNow = Math.max(now, at);
    const dependencies = new Map<string, ProbeSignal>();
    const recordRead = (read: ProbeRead) => {
      for (const signal of readSignals(read)) {
        dependencies.set(signalKey(signal), signal);
      }
    };
    try {
      const { verdict, nextExpiryAt, staleInput } = evaluateProbe(
        database,
        frame,
        rule,
        evalNow,
        reportEvaluation,
        {
          onRead: recordRead,
          ...(isInputEvent === undefined ? {} : { isInputEvent }),
          revisionActivation,
          getRunner: () => probeRunnerFor(rule),
          query:
            query ??
            createQueryContext(database, at, evalNow, frame, snapshots),
        },
      );
      return {
        status: "evaluated",
        verdict,
        nextExpiryAt: verdict.state === "unknown" ? Infinity : nextExpiryAt,
        staleInput,
        signals: [...dependencies.values()],
      };
    } catch (error) {
      return {
        status: "failed",
        error:
          error instanceof Error
            ? error.message
            : "The probe could not be evaluated.",
        signals: [...dependencies.values()],
      };
    }
  }

  function setDependencies(
    rule: ProbeRevision,
    frame: ObservationFrame,
    signals: readonly ProbeSignal[],
  ): void {
    const resolvedTargetId = resolveRuleTarget(rule, frame, database).nodeId;
    database.setProbeDependencies(rule.path, signals, resolvedTargetId);
  }

  function record(
    rule: ProbeRevision,
    trigger: string,
    observedAt: number,
    result: RunResult,
  ): boolean {
    return database.recordProbeEvaluation({
      probePath: rule.path,
      trigger,
      observedAt,
      revisionId: rule.revisionId,
      outcome:
        result.status === "failed"
          ? {
              status: "failed",
              errorCode: "probe_evaluation_failed",
              error: result.error,
            }
          : {
              status: "evaluated",
              verdict: result.verdict,
            },
    });
  }

  function restoreFromLatest(
    rule: ProbeRevision,
    at: number,
    now: number,
  ): RunResult | undefined {
    const latest = database.readLatestProbeEvaluation(rule.path, at);
    if (latest?.revisionId !== rule.revisionId) return undefined;
    return run(rule, observationFrame(database, latest.observedAt), now);
  }

  function reviewExpiries(
    rule: ProbeRevision,
    result: RunResult,
    now: number,
  ): RunResult {
    const graceUntil = leaseExpiryGraceUntil();
    if (now < graceUntil) return result;
    while (result.status === "evaluated" && result.nextExpiryAt <= now) {
      const boundary = Math.max(result.nextExpiryAt, graceUntil);
      const frame = observationFrame(database, boundary);
      if (ruleTargetsRetired(rule, frame, database)) {
        return { ...result, nextExpiryAt: Infinity };
      }
      const next = run(rule, frame, now);
      if (
        result.verdict.state !== "unknown" &&
        next.status === "evaluated" &&
        next.verdict.state === "unknown" &&
        next.staleInput
      ) {
        record(rule, `expiry:${rule.revisionId}:${boundary}`, boundary, next);
      }
      setDependencies(rule, frame, next.signals);
      result = next;
    }
    return result;
  }

  function createAcceptBatch(
    envelopes: readonly ObservationEnvelope[],
    now: number,
    replay: boolean,
    reachesLiveFrontier = true,
  ) {
    type LiveTrigger = {
      rule: ProbeRevision;
      trigger: string;
      recordedHistory: boolean;
      isInputEvent?: IsInputEvent;
    };
    const pendingLive = new Map<string, LiveTrigger>();
    const historicalDependencies = new Map<
      number,
      {
        at: number;
        result: RunResult;
        targetId: string | undefined;
      }
    >();
    let nextIndex = 0;
    let sawTopology = false;

    function createSliceReaders() {
      const frames = new Map<number, ObservationFrame>();
      const queries = new Map<number, QueryContext>();
      const frame = (time: number) => {
        let existing = frames.get(time);
        if (existing === undefined) {
          existing = observationFrame(database, time);
          frames.set(time, existing);
        }
        return existing;
      };
      const queryAt = (time: number) => {
        let existing = queries.get(time);
        if (existing === undefined) {
          existing = createQueryContext(
            database,
            time,
            Math.max(now, time),
            frame(time),
          );
          queries.set(time, existing);
        }
        return existing;
      };
      return {
        frame,
        queryAt,
        skipHistorical: (rule: ProbeRevision, time: number): boolean =>
          ruleTargetsRetired(
            rule,
            frame(time),
            database,
            frame(Math.max(now, time)).retired,
          ),
        updateLive: ({
          rule,
          trigger,
          recordedHistory,
          isInputEvent,
        }: LiveTrigger): void => {
          const previous = scheduled.get(rule.path);
          if (previous !== undefined && previous.evaluatedAt > now) return;
          const frontierAt = replay ? Math.max(now, wallNow?.() ?? now) : now;
          const currentFrame = frame(frontierAt);
          if (ruleTargetsRetired(rule, currentFrame, database)) return;
          const result = run(rule, currentFrame, frontierAt, {
            query: queryAt(frontierAt),
            isInputEvent,
          });
          // Expiry belongs to the sweep even if the queued trigger was fresh
          // at admission. Leave the prior schedule available for that sweep.
          if (
            (replay || frontierAt < leaseExpiryGraceUntil()) &&
            result.status === "evaluated" &&
            result.staleInput
          )
            return;
          // A historical trigger has already recorded its own observation.
          if (!recordedHistory) {
            record(rule, trigger, frontierAt, result);
          }
          setDependencies(rule, currentFrame, result.signals);
          scheduled.set(rule.path, {
            revisionId: rule.revisionId,
            evaluatedAt: frontierAt,
            result,
          });
        },
      };
    }

    function runSliceRange(limit: number): number {
      if (nextIndex >= envelopes.length) return 0;
      const sliceStart = nextIndex;
      const endIndex = Math.min(
        envelopes.length,
        nextIndex + Math.max(1, limit),
      );
      const accepted = envelopes.slice(sliceStart, endIndex);
      sawTopology ||= accepted.some(
        ({ observedAt, output }) =>
          observedAt <= now && output.topology !== undefined,
      );
      observePublishedLanScopes(
        database,
        accepted,
        now,
        sawTopology && reachesLiveFrontier && endIndex === envelopes.length,
      );
      const { frame, queryAt, skipHistorical, updateLive } =
        createSliceReaders();
      const liveRules = database
        .readRules(undefined, "probe")
        .filter((rule) => !ruleTargetsRetired(rule, frame(now), database));
      const liveRevisionIds = new Set(liveRules.map((rule) => rule.revisionId));
      const retainedFrom = probeRawRetainedFrom(now);
      while (nextIndex < endIndex) {
        const change = envelopes[nextIndex]!;
        nextIndex++;
        const at = change.observedAt;
        if (at > now) continue;
        if (liveRules.length === 0 && at === now && !replay) continue;
        const signals = envelopeSignals(database, change);
        const touched = new Set(signals.map(signalKey));
        const matches = (entries: readonly ProbeSignal[]) =>
          entries.some((entry) =>
            touched.has(
              signalKey({
                ...entry,
                nodeId: database.resolveNodeId(entry.nodeId),
              }),
            ),
          );
        const isInputEvent = replay
          ? undefined
          : (signal: ProbeSignal, inputAt: number) =>
              at === inputAt && touched.has(signalKey(signal));
        const trigger = probeEnvelopeTrigger(change);
        const livePaths = database.probesForSignals(signals);
        const liveTargetChanged = (rule: ProbeRevision): boolean => {
          if (
            change.output.topology === undefined ||
            rule.binding.targetAddress === undefined
          )
            return false;
          const nextTargetId = resolveRuleTarget(
            rule,
            frame(now),
            database,
          ).nodeId;
          const previousTargetId = database.readProbeTargetId(rule.path);
          return previousTargetId === undefined
            ? nextTargetId !== undefined
            : database.resolveNodeId(previousTargetId) !== nextTargetId;
        };
        const historical = new Set<string>();
        if ((replay || at < now) && at >= retainedFrom) {
          for (const rule of database.readRules(at, "probe")) {
            if (skipHistorical(rule, at)) continue;
            const live = scheduled.get(rule.path);
            // Live dependencies can only exclude an observation at or after
            // the frame that established them, and before they might expire.
            // A topology claim that changes the live target without matching
            // its prior inputs keeps its own live attachment event.
            if (
              !replay &&
              !livePaths.has(rule.path) &&
              live?.revisionId === rule.revisionId &&
              ((live.evaluatedAt <= at &&
                live.result.status === "evaluated" &&
                live.result.nextExpiryAt > at) ||
                liveTargetChanged(rule))
            )
              continue;
            const currentFrame = frame(at);
            const previous = historicalDependencies.get(rule.revisionId);
            const targetId =
              rule.binding.targetAddress === undefined
                ? undefined
                : resolveRuleTarget(rule, currentFrame, database).nodeId;
            const targetChanged =
              previous !== undefined &&
              change.output.topology !== undefined &&
              targetId !== previous.targetId;
            // A recorded event between catchup samples may have selected a
            // different execution branch from the cached historical frame.
            if (
              previous !== undefined &&
              !matches(previous.result.signals) &&
              !targetChanged &&
              previous.result.status === "evaluated" &&
              previous.result.nextExpiryAt > at &&
              (database.readLatestProbeEvaluation(rule.path, at)?.observedAt ??
                -Infinity) <= previous.at
            )
              continue;
            const result = run(rule, currentFrame, now, {
              query: queryAt(at),
              isInputEvent,
            });
            historicalDependencies.set(rule.revisionId, {
              at,
              result,
              targetId,
            });
            if (!matches(result.signals) && !targetChanged) continue;
            // A live batch can still be evaluated at its original observation time.
            // Apply grace to the active revision on either evaluation path.
            if (
              !replay &&
              liveRevisionIds.has(rule.revisionId) &&
              now < leaseExpiryGraceUntil() &&
              result.status === "evaluated" &&
              result.staleInput
            )
              continue;
            record(rule, trigger, at, result);
            historical.add(rule.path);
          }
        }

        for (const rule of liveRules) {
          const targetChanged = liveTargetChanged(rule);
          const recordedHistory = historical.has(rule.path);
          if (!livePaths.has(rule.path) && !recordedHistory && !targetChanged)
            continue;
          const previous = scheduled.get(rule.path);
          if (!replay) {
            const priorResult =
              previous?.revisionId === rule.revisionId
                ? previous.result
                : restoreFromLatest(rule, at - 1, now);
            if (priorResult !== undefined) {
              const result = reviewExpiries(rule, priorResult, at);
              scheduled.set(rule.path, {
                revisionId: rule.revisionId,
                evaluatedAt: previous?.evaluatedAt ?? at,
                result,
              });
            }
          }
          pendingLive.set(rule.path, {
            rule,
            trigger,
            recordedHistory,
            ...(isInputEvent === undefined ? {} : { isInputEvent }),
          });
        }
      }
      if (nextIndex === envelopes.length && reachesLiveFrontier) {
        for (const live of pendingLive.values()) updateLive(live);
      }
      return endIndex - sliceStart;
    }

    return {
      totalItems: envelopes.length,
      reachesLiveFrontier,
      remainingItems: (): number => envelopes.length - nextIndex,
      oldestRemainingAt: (): number | undefined =>
        envelopes[nextIndex]?.observedAt,
      isDone: (): boolean => nextIndex >= envelopes.length,
      runAllSync: (): void => {
        if (envelopes.length === 0) return;
        runSliceRange(envelopes.length);
      },
      runNextSlice: (limit: number): number => runSliceRange(limit),
    };
  }

  function accept(
    envelopes: readonly ObservationEnvelope[],
    now: number,
    replay: boolean,
    reachesLiveFrontier = true,
  ): void {
    createAcceptBatch(envelopes, now, replay, reachesLiveFrontier).runAllSync();
  }

  /** Prepares a chronologically ordered catchup session for multi-slice async probe evaluation. */
  function prepareCatchup(
    envelopes: readonly ObservationEnvelope[],
    acceptedAt: number,
    reachesLiveFrontier = true,
  ) {
    const {
      totalItems,
      reachesLiveFrontier: convergesFrontier,
      remainingItems,
      oldestRemainingAt,
      isDone,
      runNextSlice,
    } = createAcceptBatch(envelopes, acceptedAt, true, reachesLiveFrontier);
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
    outcome: Exclude<ProbeEvaluationOutcome, { status: "inactive" }>,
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
    return {
      status: "failed" as const,
      errorCode: "probe_evaluation_failed" as const,
      error: outcome.error,
    };
  }

  function buildProbeItem(
    entry: SnapshotProbeItem,
    outcome: Exclude<ProbeEvaluationOutcome, { status: "inactive" }>,
  ): ProbeResultCollectionItem {
    return {
      probeId: entry.probeId,
      revisionId: entry.revisionId,
      name: entry.name,
      sourceId: outcome.sourceId,
      ...(outcome.targetId === undefined ? {} : { targetId: outcome.targetId }),
      ownerNodeId: outcome.ownerNodeId,
      ...outcomeFields(outcome),
    };
  }

  function buildProbeBundle(
    at: number,
    now: number,
    query: QueryContext = createQueryContext(
      database,
      at,
      now,
      undefined,
      snapshots,
    ),
  ): SnapshotProbeBundle {
    const items: SnapshotProbeItem[] = [];
    const links: ProbeLink[] = [];
    for (const rule of database.readRules(at, "probe")) {
      const id = probeIdFromPath(rule.path);
      const outcome = query.evaluateProbeRule(rule, reportEvaluation, {
        getRunner: () => probeRunnerFor(rule),
      });
      items.push({
        probeId: id,
        path: rule.path,
        revisionId: rule.revisionId,
        name: rule.binding.header.name,
        outcome,
      });
      if (
        outcome.status !== "inactive" &&
        outcome.targetId !== undefined &&
        outcome.targetId !== outcome.sourceId
      ) {
        links.push({
          kind: "probe",
          linkId: `probe:${id}`,
          probeId: id,
          name: rule.binding.header.name,
          sourceId: outcome.sourceId,
          targetId: outcome.targetId,
          ...outcomeFields(outcome),
        });
      }
    }
    return { items, links, validUntilNow: query.validUntilNow() };
  }

  function getProbesBundle(
    at: number,
    now: number,
    query?: QueryContext,
  ): SnapshotProbeBundle {
    if (snapshots === undefined) return buildProbeBundle(at, now, query);
    return snapshots.getOrBuildProbes(database, at, now, () =>
      buildProbeBundle(at, now, query),
    );
  }

  function readProbe(
    id: string,
    at: number,
    now: number,
    options: {
      includeRecent?: boolean;
      includeAvailability?: boolean;
      timeZone?: string;
    } = {},
    query?: QueryContext,
  ): ProbeResultResponse | undefined {
    const path = `probes/${id}.ts`;
    const lifespan = database.readRuleLifespan(path, at);
    if (lifespan === undefined) return undefined;
    const extras = {
      ...(options.includeRecent
        ? { recent: database.readRecentProbeEvaluations(path, at, now) }
        : {}),
      ...(options.includeAvailability
        ? {
            availability: database.readProbeAvailability(
              path,
              at,
              now,
              options.timeZone,
            ),
          }
        : {}),
    };
    const bundle = getProbesBundle(at, now, query);
    const entry = bundle.items.find((candidate) => candidate.path === path);
    if (entry === undefined) {
      return {
        at,
        probeId: id,
        status: "inactive",
        firstActivatedAt: lifespan.firstActivatedAt,
        ...(lifespan.latestEndedAt === undefined
          ? {}
          : { latestEndedAt: lifespan.latestEndedAt }),
        ...extras,
      };
    }
    if (entry.outcome.status === "inactive") {
      return {
        at,
        probeId: id,
        status: "inactive",
        firstActivatedAt: lifespan.firstActivatedAt,
        ...(lifespan.latestEndedAt === undefined
          ? {}
          : { latestEndedAt: lifespan.latestEndedAt }),
        retiredAt: entry.outcome.retiredAt,
        ...extras,
      };
    }
    return {
      at,
      ...buildProbeItem(entry, entry.outcome),
      ...extras,
    };
  }

  function readProbeResults(
    at: number,
    now: number,
    options: {
      node?: string;
      nodeScope?: "endpoints";
      includeRecent?: boolean;
      includeAvailability?: boolean;
      timeZone?: string;
    } = {},
    query?: QueryContext,
  ): ProbeResultsCollection {
    let filterNodeId: string | undefined;
    if (options.node !== undefined) {
      const ctx =
        query ?? createQueryContext(database, at, now, undefined, snapshots);
      filterNodeId = ctx.resolveEndpoint(options.node);
      if (ctx.retiredAt(filterNodeId) !== undefined) {
        return { at, items: [] };
      }
    }
    const bundle = getProbesBundle(at, now, query);
    const items: ProbeResultCollectionItem[] = [];
    for (const entry of bundle.items) {
      const { outcome } = entry;
      if (outcome.status === "inactive") continue;
      if (filterNodeId !== undefined) {
        const matches =
          options.nodeScope === "endpoints"
            ? outcome.sourceId === filterNodeId ||
              outcome.targetId === filterNodeId
            : outcome.ownerNodeId === filterNodeId;
        if (!matches) continue;
      }
      items.push({
        ...buildProbeItem(entry, outcome),
        ...(options.includeRecent
          ? {
              recent: database.readRecentProbeEvaluations(entry.path, at, now),
            }
          : {}),
        ...(options.includeAvailability
          ? {
              availability: database.readProbeAvailability(
                entry.path,
                at,
                now,
                options.timeZone,
              ),
            }
          : {}),
      });
    }
    return { at, items };
  }

  function readProbeLinks(
    at: number,
    now: number,
    filterNodeId?: string,
    query?: QueryContext,
  ): ProbeLink[] {
    const bundle = getProbesBundle(at, now, query);
    if (filterNodeId === undefined) return [...bundle.links];
    return bundle.links.filter(
      (link) =>
        link.sourceId === filterNodeId || link.targetId === filterNodeId,
    );
  }

  function readProbeLink(
    id: string,
    at: number,
    now: number,
  ): ProbeLink | undefined {
    const path = `probes/${id}.ts`;
    if (!rulePathSchema.safeParse(path).success) return undefined;
    if (database.readRuleAt(path, at, "probe") === undefined) return undefined;
    return getProbesBundle(at, now).links.find((link) => link.probeId === id);
  }

  function buildHostSnapshot(
    entry: SnapshotProbeItem,
    at: number,
    now: number,
  ): HostProbeSnapshot | undefined {
    const { outcome } = entry;
    if (outcome.status === "inactive") return undefined;
    const reading =
      outcome.status === "evaluated" && "reading" in outcome.verdict
        ? outcome.verdict.reading
        : undefined;
    let consecutiveFailures = 0;
    if (outcome.status === "evaluated" && outcome.verdict.state === "down") {
      const dbDown = database.readConsecutiveProbeFailures(entry.path, at);
      if (dbDown === 0) {
        consecutiveFailures = 1;
      } else {
        const latest = database.readLatestProbeEvaluation(entry.path, at);
        const hasNewerInput =
          outcome.latestInputAt !== undefined &&
          latest !== undefined &&
          outcome.latestInputAt > latest.observedAt;
        consecutiveFailures = hasNewerInput ? dbDown + 1 : dbDown;
      }
    }
    return {
      probeId: entry.probeId,
      path: entry.path,
      revisionId: entry.revisionId,
      name: entry.name,
      sourceId: outcome.sourceId,
      ...(outcome.targetId === undefined ? {} : { targetId: outcome.targetId }),
      ownerNodeId: outcome.ownerNodeId,
      status: outcome.status,
      ...(outcome.status === "evaluated"
        ? { verdict: outcome.verdict, staleInput: outcome.staleInput }
        : {}),
      ...(reading === undefined ? {} : { reading }),
      ...(outcome.status === "failed" ? { error: outcome.error } : {}),
      ...(outcome.status === "insufficient"
        ? { retainedFrom: outcome.retainedFrom }
        : {}),
      consecutiveFailures,
      availability: database.readProbeAvailability(entry.path, at, now),
    };
  }

  function buildHostSnapshots(
    bundle: SnapshotProbeBundle,
    at: number,
    now: number,
  ): readonly HostProbeSnapshot[] {
    return bundle.items.flatMap(
      (entry) => buildHostSnapshot(entry, at, now) ?? [],
    );
  }

  /** Reads probe snapshots lazily and shares previously read results within a frame. */
  function createHostProbeReader(at: number, now: number, query: QueryContext) {
    const cache = new Map<string, HostProbeSnapshot | undefined>();
    function read(id: string, rule: ProbeRevision | undefined) {
      if (!cache.has(id)) {
        cache.set(
          id,
          rule === undefined
            ? undefined
            : buildHostSnapshot(
                {
                  probeId: id,
                  path: rule.path,
                  revisionId: rule.revisionId,
                  name: rule.binding.header.name,
                  outcome: query.evaluateProbeRule(rule, reportEvaluation, {
                    getRunner: () => probeRunnerFor(rule),
                  }),
                },
                at,
                now,
              ),
        );
      }
      return cache.get(id);
    }
    return (id?: string): readonly HostProbeSnapshot[] => {
      if (id !== undefined) {
        const snapshot = cache.has(id)
          ? cache.get(id)
          : read(id, database.readRuleAt(`probes/${id}.ts`, at, "probe"));
        return snapshot === undefined ? [] : [snapshot];
      }
      return database
        .readRules(at, "probe")
        .flatMap((rule) => read(probeIdFromPath(rule.path), rule) ?? []);
    };
  }

  /** Pre-reads active probe snapshots, consecutive failure counts, and 90-day availability for host orchestrators such as alerts. */
  function readProbesAt(
    at: number,
    now: number,
    query?: QueryContext,
  ): readonly HostProbeSnapshot[] {
    if (snapshots === undefined) {
      return buildHostSnapshots(buildProbeBundle(at, now, query), at, now);
    }
    const dayStart = Math.floor(at / 86_400_000) * 86_400_000;
    const rawRetainedFrom = probeRawRetainedFrom(now);
    return snapshots.getOrBuildHostProbes(
      database,
      at,
      now,
      { dayStart, rawRetainedFrom },
      () => buildProbeBundle(at, now, query),
      (bundle) => buildHostSnapshots(bundle, at, now),
    );
  }

  return {
    /** Called inside the transaction that accepts a first-seen observation. */
    accept,
    prepareCatchup,
    /** Called inside the same transaction that creates or ends this probe revision. */
    activate(
      path: string,
      revision: ProbeRevision | undefined,
      now: number,
    ): void {
      if (revision === undefined) {
        scheduled.delete(path);
        database.removeProbeDependencies(path);
        return;
      }
      const frame = observationFrame(database, now);
      if (ruleTargetsRetired(revision, frame, database)) {
        scheduled.delete(path);
        database.removeProbeDependencies(path);
        return;
      }
      const result = run(revision, frame, now, {
        revisionActivation: true,
      });
      if (
        now >= leaseExpiryGraceUntil() ||
        result.status !== "evaluated" ||
        !result.staleInput
      )
        record(revision, `revision:${revision.revisionId}`, now, result);
      setDependencies(revision, frame, result.signals);
      scheduled.set(path, {
        revisionId: revision.revisionId,
        evaluatedAt: now,
        result,
      });
    },
    /** Returns the probes whose leases were checked at an expiry boundary. */
    sweep(now: number): ReadonlySet<string> {
      const expired = new Set<string>();
      const periodicSweep =
        lastSweep === undefined || now - lastSweep >= sweepInterval;
      if (
        !periodicSweep &&
        ![...scheduled.values()].some(
          ({ result }) =>
            result.status === "evaluated" && result.nextExpiryAt <= now,
        )
      )
        return expired;
      const rules = database.readRules(undefined, "probe");
      database.transact(() => {
        if (rules.length === 0) return;
        for (const rule of rules) {
          const previous = scheduled.get(rule.path);
          let result =
            previous?.revisionId === rule.revisionId
              ? previous.result
              : undefined;
          if (result === undefined) {
            // Rebuild the expiry from the last recorded frame after restart.
            result = restoreFromLatest(rule, now, now);
            if (result === undefined) continue;
          }
          const next = reviewExpiries(rule, result, now);
          if (next !== result) expired.add(rule.path);
          scheduled.set(rule.path, {
            revisionId: rule.revisionId,
            evaluatedAt: previous?.evaluatedAt ?? now,
            result: next,
          });
        }
      });
      if (periodicSweep) lastSweep = now;
      return expired;
    },
    readProbe,
    readProbeResults,
    readProbeLinks,
    readProbeLink,
    readProbesAt,
    createHostProbeReader,
  };
}

export type ProbeService = ReturnType<typeof createProbeService>;
export type ProbeCatchupSession = ReturnType<ProbeService["prepareCatchup"]>;

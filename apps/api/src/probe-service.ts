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
  type NeighborCorrection,
  type ProbeRevision,
  type ProbeSignal,
} from "@enoki/db";
import type { ProbeRead } from "@enoki/engine";

import type { Observability } from "./observability.ts";
import {
  checkIsRetired,
  createQueryContext,
  envelopeSignals,
  evaluateProbe,
  observationFrame,
  readSignals,
  signalKey,
  type ObservationFrame,
  type ProbeEvaluationOutcome,
  type QueryContext,
} from "./rule-data.ts";
import { probeRunnerFor } from "./rule-runners.ts";
import type { SnapshotCache } from "./snapshot-cache.ts";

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
) {
  let lastSweep: number | undefined;

  type RunResult =
    | {
        status: "evaluated";
        verdict: ProbeVerdict;
        signals: ProbeSignal[];
      }
    | {
        status: "failed";
        error: string;
        signals: ProbeSignal[];
      };

  function run(
    rule: ProbeRevision,
    frame: ObservationFrame,
    now: number,
    query?: QueryContext,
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
      const { verdict } = evaluateProbe(
        database,
        frame,
        rule,
        evalNow,
        reportEvaluation,
        {
          onRead: recordRead,
          getRunner: () => probeRunnerFor(rule),
          query:
            query ??
            createQueryContext(database, at, evalNow, frame, snapshots),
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
            : "The probe could not be evaluated.",
        signals: [...dependencies.values()],
      };
    }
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

  function createAcceptBatch(
    envelopes: readonly ObservationEnvelope[],
    now: number,
    replay: boolean,
    corrections: readonly NeighborCorrection[],
    reachesLiveFrontier = true,
  ) {
    type LiveTrigger = {
      rule: ProbeRevision;
      at: number;
      trigger: string;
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
          checkIsRetired(
            rule,
            frame(time),
            database,
            frame(Math.max(now, time)).retired,
          ),
        updateLive: ({ rule, at, trigger }: LiveTrigger): void => {
          const currentFrame = frame(now);
          const result = run(rule, currentFrame, now, queryAt(now));
          // Historical packets (at < now) already recorded honestly under their own observedAt;
          // live frontier evaluation records at now when the change reaches now and refreshes dependency tracking.
          if (at === now) {
            record(rule, trigger, now, result);
          }
          database.setProbeDependencies(rule.path, result.signals);
        },
      };
    }

    function runSliceRange(limit: number): number {
      if (nextIndex >= changes.length) return 0;
      const { frame, queryAt, skipHistorical, updateLive } =
        createSliceReaders();
      const liveRules = database
        .readRules(undefined, "probe")
        .filter((rule) => !checkIsRetired(rule, frame(now), database));
      const endIndex = Math.min(changes.length, nextIndex + Math.max(1, limit));
      const sliceStart = nextIndex;
      const retainedFrom = probeRawRetainedFrom(now);
      while (nextIndex < endIndex) {
        const change = changes[nextIndex]!;
        nextIndex++;
        const at = change.observedAt;
        if (at > now) continue;
        if (liveRules.length === 0 && at === now) continue;
        const signals =
          "signals" in change
            ? change.signals
            : envelopeSignals(database, change, frame(at));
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
        const trigger =
          "signals" in change
            ? JSON.stringify(["correction", change.observedAt, change.signals])
            : JSON.stringify([
                "envelope",
                change.observerId,
                change.envelopeId,
              ]);
        const historical = new Set<string>();
        if (at < now && at >= retainedFrom) {
          for (const rule of database.readRules(at, "probe")) {
            if (skipHistorical(rule, at)) continue;
            const result = run(rule, frame(at), now, queryAt(at));
            if (!matches(result.signals)) continue;
            record(rule, trigger, at, result);
            historical.add(rule.path);
          }
        }

        const livePaths = database.probesForSignals(signals);
        const topologyChanged =
          "output" in change && change.output.topology !== undefined;
        for (const rule of liveRules) {
          const targetChanged =
            topologyChanged && rule.binding.targetAddress !== undefined;
          if (
            !livePaths.has(rule.path) &&
            !historical.has(rule.path) &&
            !targetChanged
          )
            continue;
          const live = { rule, at, trigger };
          if (replay && at < now) {
            pendingReplay.set(rule.path, live);
          } else {
            pendingReplay.delete(rule.path);
            pendingLive.set(rule.path, live);
          }
        }
      }
      if (nextIndex === changes.length && reachesLiveFrontier) {
        for (const live of pendingReplay.values()) updateLive(live);
        for (const live of pendingLive.values()) updateLive(live);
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

  /** Prepares a chronologically ordered catchup session for multi-slice async probe evaluation. */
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
    rule: ProbeRevision,
    outcome: Exclude<ProbeEvaluationOutcome, { status: "inactive" }>,
  ): ProbeResultCollectionItem {
    return {
      probeId: probeIdFromPath(rule.path),
      revisionId: rule.revisionId,
      name: rule.binding.header.name,
      sourceId: outcome.sourceId,
      ...(outcome.targetId === undefined ? {} : { targetId: outcome.targetId }),
      ownerNodeId: outcome.ownerNodeId,
      ...outcomeFields(outcome),
    };
  }

  function readProbe(
    id: string,
    at: number,
    now: number,
    options: {
      includeRecent?: boolean;
      includeAvailability?: boolean;
    } = {},
    query = createQueryContext(database, at, now, undefined, snapshots),
  ): ProbeResultResponse | undefined {
    const path = `probes/${id}.ts`;
    const rule = database.readRuleAt(path, at, "probe");
    const lifespan = database.readRuleLifespan(path, at);
    if (lifespan === undefined) return undefined;
    const extras = {
      ...(options.includeRecent
        ? { recent: database.readRecentProbeEvaluations(path, at, now) }
        : {}),
      ...(options.includeAvailability
        ? { availability: database.readProbeAvailability(path, at, now) }
        : {}),
    };
    if (rule === undefined) {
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
    const outcome = query.evaluateProbeRule(rule, reportEvaluation, {
      getRunner: () => probeRunnerFor(rule),
    });
    if (outcome.status === "inactive") {
      return {
        at,
        probeId: id,
        status: "inactive",
        firstActivatedAt: lifespan.firstActivatedAt,
        ...(lifespan.latestEndedAt === undefined
          ? {}
          : { latestEndedAt: lifespan.latestEndedAt }),
        retiredAt: outcome.retiredAt,
        ...extras,
      };
    }
    return {
      at,
      ...buildProbeItem(rule, outcome),
      ...extras,
    };
  }

  function readProbeResults(
    at: number,
    now: number,
    options: {
      node?: string;
      includeRecent?: boolean;
      includeAvailability?: boolean;
    } = {},
    query = createQueryContext(database, at, now, undefined, snapshots),
  ): ProbeResultsCollection {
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
    const items: ProbeResultCollectionItem[] = [];
    for (const rule of database.readRules(at, "probe")) {
      if (filterNodeId !== undefined) {
        const sourceId = query.resolveEndpoint(rule.binding.sourceId);
        const { nodeId: targetId } = query.targetOf(rule);
        if ((targetId ?? sourceId) !== filterNodeId) continue;
      }
      const outcome = query.evaluateProbeRule(rule, reportEvaluation, {
        getRunner: () => probeRunnerFor(rule),
      });
      if (outcome.status === "inactive") continue;
      items.push({
        ...buildProbeItem(rule, outcome),
        ...(options.includeRecent
          ? { recent: database.readRecentProbeEvaluations(rule.path, at, now) }
          : {}),
        ...(options.includeAvailability
          ? {
              availability: database.readProbeAvailability(rule.path, at, now),
            }
          : {}),
      });
    }
    return { at, items };
  }

  function evaluateCrossProbeRule(
    query: QueryContext,
    rule: ProbeRevision,
  ): ProbeLink | undefined {
    const sourceId = query.resolveEndpoint(rule.binding.sourceId);
    const { nodeId: targetId } = query.targetOf(rule);
    if (targetId === undefined || targetId === sourceId) return undefined;
    if (
      query.retiredAt(sourceId) !== undefined ||
      query.retiredAt(targetId) !== undefined
    )
      return undefined;
    const outcome = query.evaluateProbeRule(rule, reportEvaluation, {
      getRunner: () => probeRunnerFor(rule),
    });
    if (
      outcome.status === "inactive" ||
      outcome.targetId === undefined ||
      outcome.targetId === outcome.sourceId
    )
      return undefined;
    const id = probeIdFromPath(rule.path);
    return {
      kind: "probe",
      linkId: `probe:${id}`,
      probeId: id,
      name: rule.binding.header.name,
      sourceId: outcome.sourceId,
      targetId: outcome.targetId,
      ...outcomeFields(outcome),
    };
  }

  function readProbeLinks(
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
  ): ProbeLink[] {
    const links: ProbeLink[] = [];
    for (const rule of database.readRules(at, "probe")) {
      const sourceId = query.resolveEndpoint(rule.binding.sourceId);
      const { nodeId: targetId } = query.targetOf(rule);
      if (targetId === undefined || targetId === sourceId) continue;
      if (
        filterNodeId !== undefined &&
        sourceId !== filterNodeId &&
        targetId !== filterNodeId
      )
        continue;
      const link = evaluateCrossProbeRule(query, rule);
      if (link !== undefined) links.push(link);
    }
    return links;
  }

  function readProbeLink(
    id: string,
    at: number,
    now: number,
  ): ProbeLink | undefined {
    const path = `probes/${id}.ts`;
    if (!rulePathSchema.safeParse(path).success) return undefined;
    const rule = database.readRuleAt(path, at, "probe");
    if (rule === undefined) return undefined;
    return evaluateCrossProbeRule(
      createQueryContext(database, at, now, undefined, snapshots),
      rule,
    );
  }

  /** Pre-reads active probe snapshots, consecutive failure counts, and 90-day availability for host orchestrators such as alerts. */
  function readProbesAt(
    at: number,
    now: number,
    query = createQueryContext(database, at, now, undefined, snapshots),
  ): HostProbeSnapshot[] {
    const entries: HostProbeSnapshot[] = [];
    for (const rule of database.readRules(at, "probe")) {
      const outcome = query.evaluateProbeRule(rule, reportEvaluation, {
        getRunner: () => probeRunnerFor(rule),
      });
      if (outcome.status === "inactive") continue;
      const reading =
        outcome.status === "evaluated" && "reading" in outcome.verdict
          ? outcome.verdict.reading
          : undefined;
      entries.push({
        probeId: probeIdFromPath(rule.path),
        path: rule.path,
        revisionId: rule.revisionId,
        name: rule.binding.header.name,
        sourceId: outcome.sourceId,
        ...(outcome.targetId === undefined
          ? {}
          : { targetId: outcome.targetId }),
        ownerNodeId: outcome.ownerNodeId,
        status: outcome.status,
        ...(outcome.status === "evaluated" ? { verdict: outcome.verdict } : {}),
        ...(reading === undefined ? {} : { reading }),
        ...(outcome.status === "failed" ? { error: outcome.error } : {}),
        ...(outcome.status === "insufficient"
          ? { retainedFrom: outcome.retainedFrom }
          : {}),
        consecutiveFailures: database.readConsecutiveProbeFailures(
          rule.path,
          at,
        ),
        availability: database.readProbeAvailability(rule.path, at, now),
      });
    }
    return entries;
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
        database.removeProbeDependencies(path);
        return;
      }
      const frame = observationFrame(database, now);
      if (checkIsRetired(revision, frame, database)) {
        database.removeProbeDependencies(path);
        return;
      }
      const result = run(revision, frame, now);
      record(revision, `revision:${revision.revisionId}`, now, result);
      database.setProbeDependencies(revision.path, result.signals);
    },
    sweep(now: number): void {
      if (lastSweep !== undefined && now - lastSweep < sweepInterval) return;
      const rules = database.readRules(undefined, "probe");
      database.transact(() => {
        database.maintainProbeEvaluations(now);
        if (rules.length === 0) return;
        const frame = observationFrame(database, now);
        const tick = Math.floor(now / sweepInterval) * sweepInterval;
        const trigger = `sweep:${tick}`;
        for (const rule of rules) {
          if (checkIsRetired(rule, frame, database)) continue;
          if (database.hasProbeEvaluation(rule.path, trigger)) continue;
          const result = run(rule, frame, now);
          record(rule, trigger, now, result);
          database.setProbeDependencies(rule.path, result.signals);
        }
      });
      lastSweep = now;
    },
    readProbe,
    readProbeResults,
    readProbeLinks,
    readProbeLink,
    readProbesAt,
  };
}

export type ProbeService = ReturnType<typeof createProbeService>;
export type ProbeCatchupSession = ReturnType<ProbeService["prepareCatchup"]>;

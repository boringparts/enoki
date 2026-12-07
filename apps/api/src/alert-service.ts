import {
  advanceAlertRuntime,
  alertIdFromKey,
  BUILTIN_ALERTS_BY_ID,
  deriveNodeIndicator,
  withAlertIndicators,
  type ActiveAlert,
  type AlertKind,
  type AlertScope,
  type AlertSeverity,
  type AlertState,
  type AlertTransitionEvent,
  type AlertVerdict,
  type BuiltinAlertId,
  type NodeIndicator,
  type NodeSurface,
  type ObservationEnvelope,
  type ProgrammaticReading,
  type TopologySurface,
} from "@enoki/core";
import type {
  AlertRevision,
  AlertSignal,
  CenterDatabase,
  NeighborCorrection,
} from "@enoki/db";
import type { AlertProbeSnapshot, LensAlertSnapshot } from "@enoki/engine";

import type { Observability } from "./observability.ts";
import type { HostProbeSnapshot, ProbeService } from "./probe-service.ts";
import {
  checkIsRetired,
  createQueryContext,
  envelopeSignals,
  evaluateAlert,
  observationFrame,
  resolveNodeAt,
  type ObservationFrame,
  type QueryContext,
} from "./rule-data.ts";
import { alertRunnerFor } from "./rule-runners.ts";
import type { SnapshotAlertBundle, SnapshotCache } from "./snapshot-cache.ts";

const sweepInterval = 30_000;

export function toEngineProbeSnapshots(
  hostProbes: readonly HostProbeSnapshot[],
): AlertProbeSnapshot[] {
  return hostProbes.map((probe) => ({
    id: probe.probeId,
    name: probe.name,
    sourceId: probe.sourceId,
    ...(probe.targetId === undefined ? {} : { targetId: probe.targetId }),
    ownerNodeId: probe.ownerNodeId,
    status: probe.status,
    state: probe.status === "evaluated" ? probe.verdict!.state : "unknown",
    ...(probe.reading === undefined ? {} : { reading: probe.reading }),
    consecutiveFailures: probe.consecutiveFailures,
    availability: probe.availability.availability,
  }));
}

function sortedCollectorIds(
  collectorErrors: Record<string, string> | undefined,
): string[] {
  if (collectorErrors === undefined) return [];
  const ids = new Set<string>();
  for (const key of Object.keys(collectorErrors)) {
    const match = /^edge\.collector\.(.+)\.last_error$/u.exec(key);
    ids.add(match?.[1] ?? key);
  }
  return [...ids].sort();
}

function sortedConflictKinds(node: NodeSurface): string[] {
  const kinds = new Set<string>();
  for (const conflict of node.topologyConflicts) kinds.add(conflict.kind);
  return [...kinds].sort();
}

function builtinNodeOfflineVerdict(node: NodeSurface): AlertVerdict {
  if (node.lifecycle === "alwaysOn" && node.onlineState === "offline") {
    return { state: "critical", reading: { value: "offline" } };
  }
  if (node.lifecycle === "alwaysOn") {
    return { state: "ok" };
  }
  return { state: "not_applicable" };
}

function builtinTopologyConflictVerdict(node: NodeSurface): AlertVerdict {
  const kinds = sortedConflictKinds(node);
  return kinds.length > 0
    ? { state: "critical", reading: { value: kinds.join(", ") } }
    : { state: "ok" };
}

function builtinCollectorErrorVerdict(node: NodeSurface): AlertVerdict {
  const collectors = sortedCollectorIds(node.collectorErrors);
  return collectors.length > 0
    ? { state: "warning", reading: { value: collectors.join(", ") } }
    : { state: "ok" };
}

function builtinSeverityReading(
  id: BuiltinAlertId,
  node: NodeSurface,
): { severity: AlertSeverity; reading?: ActiveAlert["reading"] } | undefined {
  const verdict =
    id === "builtin:node-offline"
      ? builtinNodeOfflineVerdict(node)
      : id === "builtin:topology-conflict"
        ? builtinTopologyConflictVerdict(node)
        : id === "builtin:collector-error"
          ? builtinCollectorErrorVerdict(node)
          : { state: "ok" as const };
  if (verdict.state === "critical" || verdict.state === "warning") {
    return {
      severity: verdict.state,
      ...(verdict.reading === undefined ? {} : { reading: verdict.reading }),
    };
  }
  return undefined;
}

function compareActiveAlerts(left: ActiveAlert, right: ActiveAlert): number {
  const rank = (severity: AlertSeverity) => (severity === "critical" ? 0 : 1);
  return (
    rank(left.severity) - rank(right.severity) ||
    right.activeSince - left.activeSince ||
    left.alertId.localeCompare(right.alertId) ||
    (left.subjectNodeId ?? "").localeCompare(right.subjectNodeId ?? "")
  );
}

function toLensAlertSnapshot(alert: ActiveAlert): LensAlertSnapshot {
  return {
    alertKey: alert.alertKey,
    alertId: alert.alertId,
    kind: alert.kind,
    scope: alert.scope,
    title: alert.title,
    severity: alert.severity,
    ...(alert.subjectNodeId === undefined
      ? {}
      : { subjectNodeId: alert.subjectNodeId }),
    ...(alert.reading === undefined ? {} : { reading: alert.reading }),
    activeSince: alert.activeSince,
  };
}

export type AlertTransitionListener = (
  events: readonly AlertTransitionEvent[],
) => void;

export type AlertServiceOptions = {
  readonly database: CenterDatabase;
  readonly probes?: ProbeService | undefined;
  readonly reportEvaluation: Observability["alertEvaluationFinished"];
  readonly snapshots?: SnapshotCache | undefined;
  readonly onConfirmedLiveTransitions?: AlertTransitionListener | undefined;
};

/**
 * Orchestrates custom alert rules and the four platform builtin anomalies through the
 * unified `advanceAlertRuntime` state machine and projects five-state node indicators.
 */
export function createAlertService({
  database,
  probes,
  reportEvaluation,
  snapshots,
  onConfirmedLiveTransitions: initialListener,
}: AlertServiceOptions) {
  type FrontierOriginSnapshot = {
    state: AlertState;
    revisionId: number;
    activeSince?: number;
  };

  let liveListener: AlertTransitionListener | undefined = initialListener;
  let lastSweep: number | undefined;
  let nextExpiryAt: number | undefined;
  const externalFailures = new Map<string, Map<string, string>>();
  // Preserves pre-catchup live states across multiple async chunks until reaching live frontier.
  const pendingFrontierOrigin = new Map<
    string,
    FrontierOriginSnapshot | null
  >();
  const pendingFrontierLatestEvent = new Map<string, AlertTransitionEvent>();
  const pendingCatchupPaths = new Set<string>();

  function recordLiveExpiry(now: number, candidate: number): void {
    if (!Number.isFinite(candidate) || candidate <= now) return;
    nextExpiryAt =
      nextExpiryAt === undefined
        ? candidate
        : Math.min(nextExpiryAt, candidate);
  }

  function builtinMeta(alertId: BuiltinAlertId) {
    return BUILTIN_ALERTS_BY_ID.get(alertId)!;
  }

  function applyAlertEvaluation(input: {
    alertKey: string;
    alertId: string;
    alertKind: AlertKind;
    scope: AlertScope;
    title: string;
    description?: string;
    subjectNodeId?: string;
    revisionId: number;
    debounce: number;
    result: Parameters<typeof advanceAlertRuntime>[0]["result"];
    now: number;
    observedAt?: number | undefined;
    replay: boolean;
    recordCatchupOrigin?: boolean;
    evaluatePriorRevision?: (
      revisionId: number,
    ) => Parameters<typeof advanceAlertRuntime>[0]["result"] | undefined;
  }): AlertTransitionEvent | undefined {
    const subjectKey = input.subjectNodeId ?? "";
    const instanceKey = `${input.alertKey}\0${subjectKey}`;
    const previous = database.readAlertRuntime(input.alertKey, subjectKey);
    if (input.recordCatchupOrigin && !pendingFrontierOrigin.has(instanceKey)) {
      pendingFrontierOrigin.set(
        instanceKey,
        previous?.confirmed === undefined
          ? null
          : {
              state: previous.confirmed.verdict.state,
              revisionId: previous.confirmed.revisionId,
              ...(previous.activeSince === undefined
                ? {}
                : { activeSince: previous.activeSince }),
            },
      );
    }
    if (
      input.replay &&
      input.observedAt !== undefined &&
      previous?.lastObservationAt !== undefined &&
      input.observedAt < previous.lastObservationAt
    ) {
      return undefined;
    }
    const { runtime, transition } = advanceAlertRuntime({
      previous,
      revisionId: input.revisionId,
      debounce: input.debounce,
      result: input.result,
      now: input.now,
      observedAt: input.observedAt,
      replay: input.replay,
      ...(input.evaluatePriorRevision === undefined
        ? {}
        : { evaluatePriorRevision: input.evaluatePriorRevision }),
    });
    const unchanged =
      previous !== undefined &&
      transition === undefined &&
      JSON.stringify(previous.confirmed) ===
        JSON.stringify(runtime.confirmed) &&
      JSON.stringify(previous.latest) === JSON.stringify(runtime.latest) &&
      previous.pendingState === runtime.pendingState &&
      previous.pendingCount === runtime.pendingCount &&
      previous.activeSince === runtime.activeSince &&
      previous.lastObservationAt === runtime.lastObservationAt;
    if (!unchanged) {
      database.writeAlertRuntime({
        alertKey: input.alertKey,
        subjectNodeId: subjectKey,
        alertId: input.alertId,
        alertKind: input.alertKind,
        scope: input.scope,
        title: input.title,
        ...(input.description === undefined
          ? {}
          : { description: input.description }),
        revisionId: runtime.confirmed?.revisionId ?? input.revisionId,
        runtime,
        updatedAt: input.now,
      });
    }
    if (transition === undefined) return undefined;
    const event = database.recordAlertTransition({
      observedAt: input.observedAt ?? input.now,
      alertKey: input.alertKey,
      alertId: input.alertId,
      alertKind: input.alertKind,
      scope: input.scope,
      title: input.title,
      ...(input.subjectNodeId === undefined
        ? {}
        : { subjectNodeId: input.subjectNodeId }),
      previousRevisionId: transition.previousRevisionId,
      revisionId: transition.revisionId,
      fromState: transition.fromState,
      toState: transition.toState,
      cause: transition.cause,
      ...(transition.reading === undefined
        ? {}
        : { reading: transition.reading }),
      ...(transition.activeSince === undefined
        ? {}
        : { activeSince: transition.activeSince }),
    });
    if (input.recordCatchupOrigin) {
      pendingFrontierLatestEvent.set(instanceKey, event);
    }
    return event;
  }

  function reconcileRuleFailedBuiltin(
    frame: ObservationFrame,
    now: number,
    observedAt: number | undefined,
    replay: boolean,
    transitionsOut: AlertTransitionEvent[],
    recordCatchupOrigin = false,
  ): void {
    const meta = builtinMeta("builtin:rule-failed");
    const activePaths = new Set(
      database.readRules(frame.topology.at, "alert").map((rule) => rule.path),
    );
    const combined = new Map<string, Set<string>>();
    // Derive active custom rule failures across all persisted alert_runtime rows so
    // partial passes, external updates, or rule removals never clobber sibling failures.
    for (const row of database.listAlertRuntimes()) {
      if (row.alertKind !== "custom") continue;
      if (row.runtime.latest.state !== "failed") continue;
      if (!activePaths.has(row.alertKey)) continue;
      if (row.subjectNodeId !== "" && frame.retired.has(row.subjectNodeId)) {
        continue;
      }
      const node =
        row.subjectNodeId === ""
          ? undefined
          : frame.nodes.get(row.subjectNodeId);
      const countsAsRuleFailed =
        row.scope === "global" || node?.onlineState === "up";
      if (!countsAsRuleFailed) continue;
      const set = combined.get(row.subjectNodeId) ?? new Set<string>();
      set.add(row.alertId);
      combined.set(row.subjectNodeId, set);
    }
    for (const [sourceKey, subjects] of externalFailures) {
      for (const [subjectKey, message] of subjects) {
        if (subjectKey !== "" && frame.retired.has(subjectKey)) continue;
        const set = combined.get(subjectKey) ?? new Set<string>();
        set.add(`${sourceKey}: ${message}`);
        combined.set(subjectKey, set);
      }
    }
    const existingRows = database.listAlertRuntimes("builtin:rule-failed");
    const subjectKeys = new Set<string>([
      ...combined.keys(),
      ...existingRows.map((row) => row.subjectNodeId),
    ]);
    for (const subjectKey of subjectKeys) {
      const subjectNodeId = subjectKey === "" ? undefined : subjectKey;
      if (subjectNodeId !== undefined && frame.retired.has(subjectNodeId)) {
        database.removeAlertRuntime("builtin:rule-failed", subjectKey);
        continue;
      }
      const failedSet = combined.get(subjectKey);
      const verdict: AlertVerdict =
        failedSet !== undefined && failedSet.size > 0
          ? {
              state: "warning",
              reading: { value: [...failedSet].sort().join(", ") },
            }
          : { state: "ok" };
      const ev = applyAlertEvaluation({
        alertKey: meta.alertKey,
        alertId: meta.alertId,
        alertKind: "builtin",
        scope: meta.scope,
        title: meta.title,
        description: meta.description,
        ...(subjectNodeId === undefined ? {} : { subjectNodeId }),
        revisionId: 0,
        debounce: 1,
        result: { status: "evaluated", verdict },
        now,
        observedAt,
        replay,
        recordCatchupOrigin,
      });
      if (ev !== undefined) transitionsOut.push(ev);
    }
  }

  function evaluatePass(
    frame: ObservationFrame,
    now: number,
    {
      observedAt,
      replay = false,
      suppressNotifications = false,
      recordCatchupOrigin = false,
      ruleFilter,
      cleanRetired = true,
      includeBuiltins = true,
      query = createQueryContext(
        database,
        frame.topology.at,
        now,
        frame,
        undefined,
      ),
    }: {
      observedAt?: number | undefined;
      replay?: boolean;
      suppressNotifications?: boolean;
      recordCatchupOrigin?: boolean;
      ruleFilter?: (rule: AlertRevision) => boolean;
      cleanRetired?: boolean;
      includeBuiltins?: boolean;
      query?: QueryContext;
    } = {},
  ): number {
    const at = frame.topology.at;
    const transitions: AlertTransitionEvent[] = [];
    const activeNodeIds = new Set(frame.nodes.keys());
    let passNextExpiryAt = frame.nextLeaseExpiryAt;

    if (cleanRetired) {
      for (const record of database.listAlertRuntimes()) {
        if (
          record.subjectNodeId !== "" &&
          frame.retired.has(record.subjectNodeId)
        ) {
          database.removeAlertRuntimesForSubject(record.subjectNodeId);
        }
      }
    }

    const activeRules = database.readRules(at, "alert");
    const rulesToEvaluate =
      ruleFilter === undefined ? activeRules : activeRules.filter(ruleFilter);
    const needsProbes =
      rulesToEvaluate.some(
        (rule) => rule.binding.dependencies?.probes === true,
      ) && database.readRules(at, "probe").length > 0;
    // Evaluate probes at most once when at least one evaluated alert depends on probe snapshots.
    const hostProbes = needsProbes
      ? (probes?.readProbesAt(at, now, query) ?? [])
      : [];
    const engineProbes = toEngineProbeSnapshots(hostProbes);

    const activePaths = new Set(activeRules.map((rule) => rule.path));
    if (cleanRetired) {
      for (const record of database.listAlertRuntimes()) {
        if (
          record.alertKind === "custom" &&
          !activePaths.has(record.alertKey)
        ) {
          database.removeAlertRuntimesForKey(record.alertKey);
          database.removeAlertDependencies(record.alertKey);
        }
      }
    }

    const evaluatedKeys = new Set<string>();
    const signalsByPath = new Map<string, Map<string, AlertSignal>>();
    const addSignal = (path: string, signal: AlertSignal) => {
      let map = signalsByPath.get(path);
      if (map === undefined) {
        map = new Map();
        signalsByPath.set(path, map);
      }
      map.set(JSON.stringify([signal.nodeId, signal.kind, signal.key]), signal);
    };

    for (const rule of rulesToEvaluate) {
      const { header, dependencies } = rule.binding;
      const targets: Array<string | undefined> =
        header.scope === "node"
          ? [...activeNodeIds].sort()
          : [
              rule.binding.subjectNodeId === undefined
                ? undefined
                : database.resolveNodeId(rule.binding.subjectNodeId),
            ];

      if (header.scope === "global") {
        const expectedSubject = targets[0] ?? "";
        for (const row of database.listAlertRuntimes(rule.path)) {
          if (row.subjectNodeId !== expectedSubject) {
            database.removeAlertRuntime(rule.path, row.subjectNodeId);
          }
        }
      } else {
        for (const row of database.listAlertRuntimes(rule.path)) {
          if (
            row.subjectNodeId === "" ||
            !activeNodeIds.has(row.subjectNodeId)
          ) {
            database.removeAlertRuntime(rule.path, row.subjectNodeId);
          }
        }
      }

      if (dependencies?.probes) {
        addSignal(rule.path, { nodeId: "*", kind: "probe", key: "*" });
      }
      if (dependencies?.alerts || dependencies?.nodeIndicator) {
        addSignal(rule.path, { nodeId: "*", kind: "health", key: "*" });
      }

      for (const subjectNodeId of targets) {
        if (
          header.scope === "global" &&
          subjectNodeId !== undefined &&
          frame.retired.has(subjectNodeId)
        ) {
          continue;
        }
        const dedupKey = `${rule.path}\0${subjectNodeId ?? ""}`;
        if (evaluatedKeys.has(dedupKey)) continue;
        evaluatedKeys.add(dedupKey);

        const evaluation = evaluateAlert(
          database,
          frame,
          rule,
          subjectNodeId,
          engineProbes,
          now,
          reportEvaluation,
          { getRunner: () => alertRunnerFor(rule), query },
        );
        if (
          Number.isFinite(evaluation.nextExpiryAt) &&
          evaluation.nextExpiryAt > at
        ) {
          passNextExpiryAt = Math.min(
            passNextExpiryAt,
            evaluation.nextExpiryAt,
          );
        }
        for (const signal of evaluation.signals) {
          addSignal(rule.path, signal);
        }

        const transition = applyAlertEvaluation({
          alertKey: rule.path,
          alertId: alertIdFromKey(rule.path),
          alertKind: "custom",
          scope: header.scope,
          title: header.title,
          ...(header.description === undefined
            ? {}
            : { description: header.description }),
          ...(subjectNodeId === undefined ? {} : { subjectNodeId }),
          revisionId: rule.revisionId,
          debounce: header.debounce ?? 1,
          result: evaluation.result,
          now,
          observedAt,
          replay,
          recordCatchupOrigin,
          evaluatePriorRevision: (priorRevisionId) => {
            const old = database.readRuleRevision(priorRevisionId, "alert");
            if (old === undefined) return undefined;
            return evaluateAlert(
              database,
              frame,
              old,
              subjectNodeId,
              engineProbes,
              now,
              reportEvaluation,
              { query },
            ).result;
          },
        });
        if (transition !== undefined) transitions.push(transition);
      }

      const signalMap = signalsByPath.get(rule.path);
      if (signalMap !== undefined) {
        database.setAlertDependencies(rule.path, [...signalMap.values()]);
      }
    }

    if (includeBuiltins) {
      // Evaluate structural builtins for all non-retired nodes in the current frame.
      const structuralBuiltins: Array<{
        id: BuiltinAlertId;
        verdictFor: (node: NodeSurface) => AlertVerdict;
      }> = [
        { id: "builtin:node-offline", verdictFor: builtinNodeOfflineVerdict },
        {
          id: "builtin:topology-conflict",
          verdictFor: builtinTopologyConflictVerdict,
        },
        {
          id: "builtin:collector-error",
          verdictFor: builtinCollectorErrorVerdict,
        },
      ];
      for (const node of frame.nodes.values()) {
        for (const { id, verdictFor } of structuralBuiltins) {
          const dedupKey = `${id}\0${node.nodeId}`;
          if (evaluatedKeys.has(dedupKey)) continue;
          evaluatedKeys.add(dedupKey);
          const meta = builtinMeta(id);
          const transition = applyAlertEvaluation({
            alertKey: meta.alertKey,
            alertId: meta.alertId,
            alertKind: "builtin",
            scope: meta.scope,
            title: meta.title,
            description: meta.description,
            subjectNodeId: node.nodeId,
            revisionId: 0,
            debounce: 1,
            result: { status: "evaluated", verdict: verdictFor(node) },
            now,
            observedAt,
            replay,
            recordCatchupOrigin,
          });
          if (transition !== undefined) transitions.push(transition);
        }
      }

      reconcileRuleFailedBuiltin(
        frame,
        now,
        observedAt,
        replay,
        transitions,
        recordCatchupOrigin,
      );
    }

    const validity = query.validUntilNow();
    if (Number.isFinite(validity)) {
      passNextExpiryAt = Math.min(passNextExpiryAt, validity);
    }

    if (!suppressNotifications && transitions.length > 0) {
      liveListener?.(transitions);
    }
    return passNextExpiryAt;
  }

  function createAcceptBatch(
    envelopes: readonly ObservationEnvelope[],
    now: number,
    replay: boolean,
    corrections: readonly NeighborCorrection[],
    reachesLiveFrontier = true,
  ) {
    const rawChanges: readonly (ObservationEnvelope | NeighborCorrection)[] =
      corrections.length === 0 ? envelopes : [...envelopes, ...corrections];
    const changes =
      rawChanges.length <= 1
        ? rawChanges
        : [...rawChanges].sort(
            (left, right) => left.observedAt - right.observedAt,
          );
    let nextIndex = 0;
    const touchedLiveSignals = new Map<string, AlertSignal>();
    let sawLiveOrFrontierTrigger = false;
    let maxBatchObservedAt: number | undefined;
    const probeDepPaths = () =>
      new Set(
        database
          .readRules(now, "alert")
          .filter((rule) => rule.binding.dependencies?.probes === true)
          .map((rule) => rule.path),
      );

    function collectSignals(
      envelope: ObservationEnvelope | NeighborCorrection,
      frame: ObservationFrame,
    ): AlertSignal[] {
      return "signals" in envelope
        ? envelope.signals
        : envelopeSignals(database, envelope, frame);
    }

    function runSliceRange(limit: number): number {
      const canFlushOnly =
        nextIndex >= changes.length &&
        reachesLiveFrontier &&
        pendingFrontierOrigin.size > 0;
      if (nextIndex >= changes.length && !canFlushOnly) return 0;

      const frames = new Map<number, ObservationFrame>();
      const frame = (time: number) => {
        let existing = frames.get(time);
        if (existing === undefined) {
          existing = observationFrame(database, time);
          frames.set(time, existing);
        }
        return existing;
      };
      const endIndex = Math.min(changes.length, nextIndex + Math.max(1, limit));
      const sliceStart = nextIndex;
      const historicalTimes = new Set<number>();
      const captureOrigins =
        replay || !reachesLiveFrontier || pendingFrontierOrigin.size > 0;

      while (nextIndex < endIndex) {
        const entry = changes[nextIndex]!;
        nextIndex++;
        const at = entry.observedAt;
        if (at <= now) {
          maxBatchObservedAt =
            maxBatchObservedAt === undefined
              ? at
              : Math.max(maxBatchObservedAt, at);
        }
        const f = frame(at);
        const sigs = collectSignals(entry, f);
        for (const sig of sigs) {
          touchedLiveSignals.set(
            JSON.stringify([sig.nodeId, sig.kind, sig.key]),
            sig,
          );
        }
        if (!reachesLiveFrontier || (at < now && replay)) {
          historicalTimes.add(at);
        } else if (at <= now) {
          sawLiveOrFrontierTrigger = true;
        }
      }

      const matchingPaths = database.alertsForSignals([
        ...touchedLiveSignals.values(),
      ]);
      for (const path of matchingPaths) pendingCatchupPaths.add(path);

      // During historical replay chunks (including intermediate `!reachesLiveFrontier` chunks),
      // advance historical runtimes & transition rows chronologically while keeping notifications suppressed.
      for (const histAt of [...historicalTimes].sort((a, b) => a - b)) {
        const f = frame(histAt);
        const ruleFilter = (rule: AlertRevision) =>
          matchingPaths.has(rule.path) ||
          pendingCatchupPaths.has(rule.path) ||
          rule.binding.dependencies?.probes === true;
        evaluatePass(f, histAt, {
          observedAt: histAt,
          replay: true,
          suppressNotifications: true,
          recordCatchupOrigin: captureOrigins,
          cleanRetired: false,
          includeBuiltins: false,
          ruleFilter,
        });
      }

      if (nextIndex === changes.length && reachesLiveFrontier) {
        const current = frame(now);
        const probeRules = probeDepPaths();
        const ruleFilter =
          sawLiveOrFrontierTrigger ||
          (matchingPaths.size === 0 &&
            pendingCatchupPaths.size === 0 &&
            probeRules.size === 0)
            ? undefined
            : (rule: AlertRevision) =>
                matchingPaths.has(rule.path) ||
                pendingCatchupPaths.has(rule.path) ||
                rule.binding.dependencies?.probes === true;
        const passExpiry = evaluatePass(current, now, {
          observedAt: sawLiveOrFrontierTrigger ? now : maxBatchObservedAt,
          replay: captureOrigins ? !sawLiveOrFrontierTrigger : false,
          suppressNotifications: captureOrigins,
          recordCatchupOrigin: captureOrigins,
          ...(ruleFilter === undefined ? {} : { ruleFilter }),
        });
        recordLiveExpiry(now, passExpiry);

        if (captureOrigins) {
          const convergedTransitions: AlertTransitionEvent[] = [];
          for (const [instanceKey, origin] of pendingFrontierOrigin) {
            const event = pendingFrontierLatestEvent.get(instanceKey);
            if (event === undefined) continue;
            const separator = instanceKey.indexOf("\0");
            const alertKey = instanceKey.slice(0, separator);
            const subjectKey = instanceKey.slice(separator + 1);
            const currentRuntime = database.readAlertRuntime(
              alertKey,
              subjectKey,
            );
            const originState: AlertState = origin?.state ?? "unknown";
            const currentState: AlertState =
              currentRuntime?.confirmed?.verdict.state ?? "unknown";
            const currentActive =
              currentState === "warning" || currentState === "critical";
            const sameState = originState === currentState;
            const reopenedIncident =
              currentActive &&
              origin?.activeSince !== currentRuntime?.activeSince;
            if (sameState && !reopenedIncident) continue;
            if (!currentActive && origin?.activeSince === undefined) continue;
            convergedTransitions.push({
              ...event,
              fromState: originState,
              ...(origin === undefined || origin === null
                ? {}
                : { previousRevisionId: origin.revisionId }),
            });
          }
          pendingFrontierOrigin.clear();
          pendingFrontierLatestEvent.clear();
          pendingCatchupPaths.clear();
          if (convergedTransitions.length > 0) {
            liveListener?.(convergedTransitions);
          }
        }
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
        if (
          changes.length === 0 &&
          !(reachesLiveFrontier && pendingFrontierOrigin.size > 0)
        ) {
          return;
        }
        runSliceRange(Math.max(1, changes.length));
      },
      runNextSlice: (limit: number): number => runSliceRange(limit),
    };
  }

  function buildAlertBundle(
    at: number,
    now: number,
    query = createQueryContext(database, at, now, undefined, snapshots),
  ): SnapshotAlertBundle {
    const frame = query.frame();
    const rulesAt = new Map(
      database.readRules(at, "alert").map((rule) => [rule.path, rule]),
    );
    const hasProbes = database.readRules(at, "probe").length > 0;
    const hostProbes = hasProbes
      ? (probes?.readProbesAt(at, now, query) ?? [])
      : [];
    const engineProbes = toEngineProbeSnapshots(hostProbes);
    const upProbeOwners = new Set<string>();
    for (const probe of hostProbes) {
      if (probe.status === "evaluated" && probe.verdict?.state === "up") {
        upProbeOwners.add(probe.ownerNodeId);
      }
    }

    const isLiveView = at >= now;
    const mergedByKey = new Map<string, ActiveAlert>();
    let evalNextExpiryAt = Number.POSITIVE_INFINITY;

    function verifyCustomAlertAt(
      rule: AlertRevision,
      subjectNodeId: string | undefined,
      fallbackSeverity: AlertSeverity,
      fallbackReading: ProgrammaticReading | undefined,
    ): { severity: AlertSeverity; reading?: ProgrammaticReading } | undefined {
      const evaluation = evaluateAlert(
        database,
        frame,
        rule,
        subjectNodeId,
        engineProbes,
        now,
        () => {},
        { getRunner: () => alertRunnerFor(rule), query },
      );
      if (
        isLiveView &&
        Number.isFinite(evaluation.nextExpiryAt) &&
        evaluation.nextExpiryAt > at
      ) {
        evalNextExpiryAt = Math.min(evalNextExpiryAt, evaluation.nextExpiryAt);
      }
      if (evaluation.result.status !== "evaluated") return undefined;
      const verdict = evaluation.result.verdict;
      if (verdict.state === "unknown" || verdict.state === "not_applicable") {
        return undefined;
      }
      const debounce = rule.binding.header.debounce ?? 1;
      if (verdict.state === "ok") {
        if (debounce <= 1) return undefined;
        return {
          severity: fallbackSeverity,
          ...(fallbackReading === undefined
            ? {}
            : { reading: fallbackReading }),
        };
      }
      const reading = verdict.reading ?? fallbackReading;
      return {
        severity: debounce <= 1 ? verdict.state : fallbackSeverity,
        ...(reading === undefined ? {} : { reading }),
      };
    }

    if (isLiveView) {
      // Verify debounced custom alerts against frame(at) so expired inputs omit immediately
      // and escalated readings reflect live state before the next periodic sweep.
      for (const alert of database.readActiveAlerts()) {
        if (
          alert.subjectNodeId !== undefined &&
          frame.retired.has(alert.subjectNodeId)
        ) {
          continue;
        }
        if (
          alert.scope === "node" &&
          alert.subjectNodeId !== undefined &&
          !frame.nodes.has(alert.subjectNodeId)
        ) {
          continue;
        }
        if (
          alert.alertId === "builtin:node-offline" ||
          alert.alertId === "builtin:topology-conflict" ||
          alert.alertId === "builtin:collector-error"
        ) {
          const node =
            alert.subjectNodeId === undefined
              ? undefined
              : frame.nodes.get(alert.subjectNodeId);
          if (node === undefined) continue;
          const liveBuiltin = builtinSeverityReading(alert.alertId, node);
          if (liveBuiltin === undefined) continue;
          mergedByKey.set(`${alert.alertKey}\0${alert.subjectNodeId ?? ""}`, {
            ...alert,
            severity: liveBuiltin.severity,
            ...(liveBuiltin.reading === undefined
              ? {}
              : { reading: liveBuiltin.reading }),
            ...(node.title === undefined ? {} : { subjectTitle: node.title }),
            lastEvaluatedAt: at,
          });
          continue;
        }
        const subjectTitle =
          alert.subjectNodeId === undefined
            ? undefined
            : frame.nodes.get(alert.subjectNodeId)?.title;
        if (alert.kind === "custom") {
          const rule = rulesAt.get(alert.alertKey);
          if (rule === undefined) continue;
          const verified = verifyCustomAlertAt(
            rule,
            alert.subjectNodeId,
            alert.severity,
            alert.reading,
          );
          if (verified === undefined) continue;
          mergedByKey.set(`${alert.alertKey}\0${alert.subjectNodeId ?? ""}`, {
            ...alert,
            severity: verified.severity,
            ...(verified.reading === undefined
              ? {}
              : { reading: verified.reading }),
            ...(subjectTitle === undefined ? {} : { subjectTitle }),
            lastEvaluatedAt: at,
          });
          continue;
        }
        if (
          alert.alertId === "builtin:rule-failed" &&
          alert.subjectNodeId !== undefined
        ) {
          const node = frame.nodes.get(alert.subjectNodeId);
          const hasExternal = [...externalFailures.values()].some((subjects) =>
            subjects.has(alert.subjectNodeId!),
          );
          if (node?.onlineState !== "up" && !hasExternal) continue;
        }
        mergedByKey.set(`${alert.alertKey}\0${alert.subjectNodeId ?? ""}`, {
          ...alert,
          ...(subjectTitle === undefined ? {} : { subjectTitle }),
        });
      }

      // Include any freshly tripped structural builtin for nodes in frame(at) before next sweep.
      for (const node of frame.nodes.values()) {
        for (const builtinId of [
          "builtin:node-offline",
          "builtin:topology-conflict",
          "builtin:collector-error",
        ] as const) {
          const key = `${builtinId}\0${node.nodeId}`;
          if (mergedByKey.has(key)) continue;
          const liveBuiltin = builtinSeverityReading(builtinId, node);
          if (liveBuiltin === undefined) continue;
          const meta = builtinMeta(builtinId);
          const stored = database.readAlertRuntime(builtinId, node.nodeId);
          const storedState = stored?.confirmed?.verdict.state;
          const liveActiveSince =
            storedState === "warning" || storedState === "critical"
              ? (stored?.activeSince ?? at)
              : at;
          mergedByKey.set(key, {
            alertKey: meta.alertKey,
            alertId: meta.alertId,
            kind: "builtin",
            scope: meta.scope,
            title: meta.title,
            description: meta.description,
            revisionId: 0,
            severity: liveBuiltin.severity,
            subjectNodeId: node.nodeId,
            subjectTitle: node.title,
            ...(liveBuiltin.reading === undefined
              ? {}
              : { reading: liveBuiltin.reading }),
            activeSince: liveActiveSince,
            lastEvaluatedAt: at,
          });
        }
      }
    } else {
      // Historical replay: reconstruct confirmed alerts at `at` and verify custom rules against frame(at).
      const latestPerInstance = new Map<string, AlertTransitionEvent>();
      let cursor = undefined;
      for (;;) {
        const page = database.readTransitionTimelineEntries(0, at, 200, {
          cursor,
        });
        const hasMore = page.length > 200;
        const slice = hasMore ? page.slice(0, 200) : page;
        for (const entry of slice) {
          if (!("alertKey" in entry)) continue;
          const key = `${entry.alertKey}\0${entry.subjectNodeId ?? ""}`;
          if (!latestPerInstance.has(key)) {
            latestPerInstance.set(key, entry);
          }
        }
        if (!hasMore) break;
        const last = slice.at(-1)!;
        cursor = { observedAt: last.observedAt, eventRef: last.eventRef };
      }

      for (const [key, event] of latestPerInstance) {
        if (event.toState !== "warning" && event.toState !== "critical") {
          continue;
        }
        if (
          event.subjectNodeId !== undefined &&
          frame.retired.has(event.subjectNodeId)
        ) {
          continue;
        }
        if (
          event.alertId === "builtin:node-offline" ||
          event.alertId === "builtin:topology-conflict" ||
          event.alertId === "builtin:collector-error"
        ) {
          continue;
        }
        const subjectTitle =
          event.subjectNodeId === undefined
            ? undefined
            : frame.nodes.get(event.subjectNodeId)?.title;
        if (event.alertKind === "custom") {
          const rule = rulesAt.get(event.alertKey);
          if (rule === undefined) continue;
          if (
            rule.binding.header.scope === "node" &&
            (event.subjectNodeId === undefined ||
              !frame.nodes.has(event.subjectNodeId))
          ) {
            continue;
          }
          const verified = verifyCustomAlertAt(
            rule,
            event.subjectNodeId,
            event.toState,
            event.reading,
          );
          if (verified === undefined) continue;
          mergedByKey.set(key, {
            alertKey: event.alertKey,
            alertId: event.alertId,
            kind: event.alertKind,
            scope: event.scope,
            title: rule.binding.header.title,
            ...(rule.binding.header.description === undefined
              ? {}
              : { description: rule.binding.header.description }),
            revisionId: event.revisionId,
            activatedAt: rule.activatedAt,
            severity: verified.severity,
            ...(event.subjectNodeId === undefined
              ? {}
              : { subjectNodeId: event.subjectNodeId }),
            ...(subjectTitle === undefined ? {} : { subjectTitle }),
            ...(verified.reading === undefined
              ? {}
              : { reading: verified.reading }),
            activeSince: event.activeSince ?? event.observedAt,
            lastEvaluatedAt: at,
          });
          continue;
        }
        mergedByKey.set(key, {
          alertKey: event.alertKey,
          alertId: event.alertId,
          kind: event.alertKind,
          scope: event.scope,
          title: event.title,
          revisionId: event.revisionId,
          severity: event.toState,
          ...(event.subjectNodeId === undefined
            ? {}
            : { subjectNodeId: event.subjectNodeId }),
          ...(subjectTitle === undefined ? {} : { subjectTitle }),
          ...(event.reading === undefined ? {} : { reading: event.reading }),
          activeSince: event.activeSince ?? event.observedAt,
          lastEvaluatedAt: event.observedAt,
        });
      }

      // Historical structural builtins follow the frame at `at` deterministically.
      for (const node of frame.nodes.values()) {
        for (const builtinId of [
          "builtin:node-offline",
          "builtin:topology-conflict",
          "builtin:collector-error",
        ] as const) {
          const liveBuiltin = builtinSeverityReading(builtinId, node);
          if (liveBuiltin === undefined) continue;
          const meta = builtinMeta(builtinId);
          const historicalTransition = latestPerInstance.get(
            `${builtinId}\0${node.nodeId}`,
          );
          const activeSince =
            historicalTransition !== undefined &&
            (historicalTransition.toState === "warning" ||
              historicalTransition.toState === "critical") &&
            historicalTransition.activeSince !== undefined
              ? historicalTransition.activeSince
              : at;
          mergedByKey.set(`${builtinId}\0${node.nodeId}`, {
            alertKey: meta.alertKey,
            alertId: meta.alertId,
            kind: "builtin",
            scope: meta.scope,
            title: meta.title,
            description: meta.description,
            revisionId: 0,
            severity: liveBuiltin.severity,
            subjectNodeId: node.nodeId,
            subjectTitle: node.title,
            ...(liveBuiltin.reading === undefined
              ? {}
              : { reading: liveBuiltin.reading }),
            activeSince,
            lastEvaluatedAt: at,
          });
        }
      }
    }

    const alerts = [...mergedByKey.values()].sort(compareActiveAlerts);
    const byNode = new Map<string, ActiveAlert[]>();
    for (const alert of alerts) {
      if (alert.subjectNodeId === undefined) continue;
      const list = byNode.get(alert.subjectNodeId) ?? [];
      list.push(alert);
      byNode.set(alert.subjectNodeId, list);
    }

    const indicatorsByNode = new Map<string, NodeIndicator>();
    for (const node of frame.topology.nodes) {
      const nodeAlerts = byNode.get(node.nodeId) ?? [];
      indicatorsByNode.set(
        node.nodeId,
        deriveNodeIndicator({
          onlineState: node.onlineState,
          activeAlerts: nodeAlerts,
          hasUpProbe: upProbeOwners.has(node.nodeId),
        }),
      );
    }

    const validUntilNow = isLiveView
      ? Math.min(
          frame.nextLeaseExpiryAt,
          evalNextExpiryAt,
          query.validUntilNow(),
        )
      : query.validUntilNow();

    return {
      at,
      alerts,
      byNode,
      indicatorsByNode,
      validUntilNow,
    };
  }

  function readBundle(
    at: number,
    now: number,
    query?: QueryContext,
  ): SnapshotAlertBundle {
    if (snapshots === undefined) return buildAlertBundle(at, now, query);
    return snapshots.getOrBuildAlerts(database, at, now, () =>
      buildAlertBundle(at, now, query),
    );
  }

  function projectTopology(
    topology: TopologySurface,
    at: number,
    now: number,
    query?: QueryContext,
  ): TopologySurface {
    const bundle = readBundle(at, now, query);
    return {
      ...topology,
      nodes: topology.nodes.map((node) => {
        if (node.lifecycle === "retired") return node;
        const activeAlerts = bundle.byNode.get(node.nodeId) ?? [];
        const precomputed = bundle.indicatorsByNode.get(node.nodeId);
        if (precomputed !== undefined) {
          return {
            ...node,
            activeAlerts: [...activeAlerts],
            ...(activeAlerts.length === 0
              ? {}
              : {
                  highestAlertSeverity: activeAlerts.some(
                    (a) => a.severity === "critical",
                  )
                    ? ("critical" as const)
                    : ("warning" as const),
                }),
            nodeIndicator: precomputed,
          };
        }
        return withAlertIndicators(node, activeAlerts, false);
      }),
    };
  }

  return {
    accept(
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
    },
    prepareCatchup(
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
    },
    activate(
      path: string,
      revision: AlertRevision | undefined,
      now: number,
    ): void {
      if (revision === undefined) {
        const frame = observationFrame(database, now);
        const prevRows = database.listAlertRuntimes(path);
        const closingTransitions: AlertTransitionEvent[] = [];
        for (const row of prevRows) {
          const confirmed = row.runtime.confirmed;
          if (
            confirmed !== undefined &&
            (confirmed.verdict.state === "warning" ||
              confirmed.verdict.state === "critical")
          ) {
            closingTransitions.push(
              database.recordAlertTransition({
                observedAt: now,
                alertKey: path,
                alertId: row.alertId,
                alertKind: "custom",
                scope: row.scope,
                title: row.title,
                ...(row.subjectNodeId === ""
                  ? {}
                  : { subjectNodeId: row.subjectNodeId }),
                previousRevisionId: row.revisionId,
                revisionId: row.revisionId,
                fromState: confirmed.verdict.state,
                toState: "not_applicable",
                cause: "standardChange",
                ...(row.runtime.activeSince === undefined
                  ? {}
                  : { activeSince: row.runtime.activeSince }),
              }),
            );
          }
        }
        database.removeAlertRuntimesForKey(path);
        database.removeAlertDependencies(path);
        evaluatePass(frame, now, {
          observedAt: undefined,
          ruleFilter: () => false,
        });
        if (closingTransitions.length > 0) liveListener?.(closingTransitions);
        return;
      }
      const frame = observationFrame(database, now);
      if (checkIsRetired(revision, frame, database)) {
        database.removeAlertDependencies(path);
        database.removeAlertRuntimesForKey(path);
        const transitions: AlertTransitionEvent[] = [];
        reconcileRuleFailedBuiltin(frame, now, undefined, false, transitions);
        if (transitions.length > 0) liveListener?.(transitions);
        return;
      }
      const passExpiry = evaluatePass(frame, now, {
        observedAt: undefined,
        ruleFilter: (rule) => rule.path === path,
      });
      recordLiveExpiry(now, passExpiry);
    },
    reconcileProbeDependents(
      now: number,
      excludePaths?: ReadonlySet<string>,
    ): void {
      const frame = observationFrame(database, now);
      const probeDeps = database.alertsForSignals([
        { nodeId: "*", kind: "probe", key: "*" },
      ]);
      const passExpiry = evaluatePass(frame, now, {
        observedAt: undefined,
        ruleFilter: (rule) =>
          (rule.binding.dependencies?.probes === true ||
            probeDeps.has(rule.path)) &&
          !(excludePaths?.has(rule.path) ?? false),
      });
      recordLiveExpiry(now, passExpiry);
    },
    sweep(now: number): void {
      if (
        lastSweep !== undefined &&
        now - lastSweep < sweepInterval &&
        (nextExpiryAt === undefined || now < nextExpiryAt)
      ) {
        return;
      }
      nextExpiryAt = undefined;
      database.transact(() => {
        const frame = observationFrame(database, now);
        const passExpiry = evaluatePass(frame, now, { observedAt: undefined });
        recordLiveExpiry(now, passExpiry);
      });
      lastSweep = now;
    },
    /** Allows external layers (e.g., Ticket 06 NotificationPolicy) to drive `builtin:rule-failed`. */
    recordExternalRuleFailure(
      sourceKey: string,
      subjectNodeId: string | undefined,
      error: string | null,
      now: number,
    ): void {
      const subjectKey = subjectNodeId ?? "";
      let map = externalFailures.get(sourceKey);
      if (error === null) {
        map?.delete(subjectKey);
        if (map?.size === 0) externalFailures.delete(sourceKey);
      } else {
        if (map === undefined) {
          map = new Map();
          externalFailures.set(sourceKey, map);
        }
        map.set(subjectKey, error);
      }
      database.transact(() => {
        const frame = observationFrame(database, now);
        const transitions: AlertTransitionEvent[] = [];
        reconcileRuleFailedBuiltin(frame, now, undefined, false, transitions);
        if (transitions.length > 0) liveListener?.(transitions);
      });
    },
    setConfirmedLiveTransitionListener(
      listener: AlertTransitionListener | undefined,
    ): void {
      liveListener = listener;
    },
    readBundle,
    readActiveAlertsAt(
      at: number,
      now: number,
      filters?: { severity?: AlertSeverity; nodeId?: string },
      query?: QueryContext,
    ): ActiveAlert[] {
      const effectiveQuery =
        query ?? createQueryContext(database, at, now, undefined, snapshots);
      let targetNodeId: string | undefined;
      if (filters?.nodeId !== undefined) {
        const resolved = resolveNodeAt(database, filters.nodeId, at, () =>
          effectiveQuery.frame(),
        );
        if (resolved === undefined || resolved.kind === "retired") return [];
        targetNodeId = resolved.nodeId;
      }
      const bundle = readBundle(at, now, effectiveQuery);
      return bundle.alerts.filter((alert) => {
        if (
          filters?.severity !== undefined &&
          alert.severity !== filters.severity
        ) {
          return false;
        }
        if (targetNodeId !== undefined) {
          return alert.subjectNodeId === targetNodeId;
        }
        return true;
      });
    },
    projectTopology,
    readLensInputs(
      at: number,
      now: number,
      query?: QueryContext,
    ): {
      probes: readonly AlertProbeSnapshot[];
      alerts: readonly LensAlertSnapshot[];
      alertsByNode: ReadonlyMap<string, readonly LensAlertSnapshot[]>;
      indicatorsByNode: ReadonlyMap<string, NodeIndicator>;
    } {
      const effectiveQuery =
        query ?? createQueryContext(database, at, now, undefined, snapshots);
      const bundle = readBundle(at, now, effectiveQuery);
      const hasProbes = database.readRules(at, "probe").length > 0;
      const hostProbes = hasProbes
        ? (probes?.readProbesAt(at, now, effectiveQuery) ?? [])
        : [];
      const alertsByNode = new Map<string, readonly LensAlertSnapshot[]>();
      for (const [nodeId, nodeAlerts] of bundle.byNode) {
        alertsByNode.set(nodeId, nodeAlerts.map(toLensAlertSnapshot));
      }
      return {
        probes: toEngineProbeSnapshots(hostProbes),
        alerts: bundle.alerts.map(toLensAlertSnapshot),
        alertsByNode,
        indicatorsByNode: bundle.indicatorsByNode,
      };
    },
    projectNodeStatus(
      nodeId: string,
      surface: NodeSurface,
      at: number,
      now: number,
      query?: QueryContext,
    ): {
      activeAlerts: ActiveAlert[];
      highestAlertSeverity?: AlertSeverity;
      nodeIndicator: NodeIndicator;
    } {
      if (surface.lifecycle === "retired") {
        return {
          activeAlerts: [],
          nodeIndicator: surface.nodeIndicator,
        };
      }
      const projected = projectTopology(
        {
          at,
          nodes: [surface],
          links: [],
          checkLinks: [],
          lanScopes: [],
        },
        at,
        now,
        query,
      ).nodes[0]!;
      return {
        activeAlerts: projected.activeAlerts,
        ...(projected.highestAlertSeverity === undefined
          ? {}
          : { highestAlertSeverity: projected.highestAlertSeverity }),
        nodeIndicator: projected.nodeIndicator,
      };
    },
  };
}

export type AlertService = ReturnType<typeof createAlertService>;
export type AlertCatchupSession = ReturnType<AlertService["prepareCatchup"]>;

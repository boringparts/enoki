import type {
  ActiveAlert,
  AlertKind,
  AlertRuntime,
  AlertScope,
  AlertSeverity,
  AlertState,
  AlertTransitionEvent,
  AlertTransitionPlan,
  AlertVerdict,
  BuiltinAlertId,
  NodeIndicator,
  NodeSurface,
  ObservationEnvelope,
  ProgrammaticReading,
  TopologySurface,
} from "@enoki/core";
import {
  advanceAlertRuntime,
  alertIdFromKey,
  BUILTIN_ALERTS_BY_ID,
  deriveNodeIndicator,
  withAlertIndicators,
} from "@enoki/core";
import type {
  AlertRevision,
  AlertSignal,
  CenterDatabase,
  StoredAlertRuntimeRecord,
} from "@enoki/db";
import type { AlertProbeSnapshot, LensAlertSnapshot } from "@enoki/engine";

import type { Observability } from "./observability.ts";
import type { HostProbeSnapshot, ProbeService } from "./probe-service.ts";
import {
  createQueryContext,
  envelopeSignals,
  probeEnvelopeTrigger,
  evaluateAlert,
  observationFrame,
  resolveNodeAt,
  ruleTargetsRetired,
  signalKey,
  type ObservationFrame,
  type QueryContext,
} from "./rule-data.ts";
import { alertRunnerFor } from "./rule-runners.ts";
import type { SnapshotAlertBundle, SnapshotCache } from "./snapshot-cache.ts";

const sweepInterval = 30_000;
const stalledCatchupTimeoutMs = 60_000;

function probeIdFromPath(path: string): string {
  return path.startsWith("probes/") && path.endsWith(".ts")
    ? path.slice("probes/".length, -".ts".length)
    : path;
}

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
  readonly leaseExpiryGraceUntil?: () => number;
  readonly wallNow?: () => number;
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
  leaseExpiryGraceUntil = () => Number.NEGATIVE_INFINITY,
  wallNow,
  onConfirmedLiveTransitions: initialListener,
}: AlertServiceOptions) {
  type RewindTailWindow = {
    minAt: number;
    tailAt: number;
  };
  type ObserverCatchupState = {
    readonly observerId: string;
    readonly frontierOrigin: Map<string, StoredAlertRuntimeRecord | null>;
    readonly replayRuntimes: Map<string, StoredAlertRuntimeRecord | null>;
    readonly frontierLatestEvent: Map<string, AlertTransitionEvent>;
    readonly catchupPaths: Set<string>;
    readonly ownedNodeIds: Set<string>;
    readonly rewoundTailAt: Map<string, RewindTailWindow>;
    activeSessions: number;
    lastUpdatedAt: number;
  };
  type CachedInstanceDeps = {
    readonly revisionId: number;
    readonly signals: readonly AlertSignal[];
    readonly probeIds: readonly string[];
    readonly allProbes: boolean;
  };
  type DeferredAlert = {
    runtime: AlertRuntime;
    transition?: { plan: AlertTransitionPlan; observedAt: number };
    recovery?: { state: "ok" | "not_applicable"; count: number };
    recoveredAt?: number;
  };
  // Keep one live runtime per blocked instance. Each batch advances it in its
  // own observation frame while catchup keeps the published runtime isolated.
  const deferredAlerts = new Map<string, DeferredAlert>();

  type BatchScopeContext = {
    readonly hostMaxAt: ReadonlyMap<string, number>;
    readonly signalMaxAt: ReadonlyMap<string, number>;
    readonly probeMaxAt: ReadonlyMap<string, number | undefined>;
    readonly hasTopologyChange: boolean;
    readonly hasLiveTrigger: boolean;
    readonly isHistoricalPass: boolean;
    readonly historicalHostNodes?: ReadonlySet<string> | undefined;
    readonly historicalSignalNodes?: ReadonlySet<string> | undefined;
    readonly historicalSignals?: ReadonlySet<string> | undefined;
    readonly historicalProbePaths?: ReadonlySet<string> | undefined;
    readonly historicalTopologyChange?: boolean | undefined;
    readonly catchupStates: readonly ObserverCatchupState[];
  };

  let liveListener: AlertTransitionListener | undefined = initialListener;
  let lastSweep: number | undefined;
  let nextExpiryAt: number | undefined;
  const externalFailures = new Map<string, Map<string, string>>();
  // Isolate pre-catchup origins per backfilling observer so live heartbeats from other nodes never converge them.
  const pendingCatchupsByObserver = new Map<string, ObserverCatchupState>();
  const instanceDepsCache = new Map<string, CachedInstanceDeps>();
  const liveExpirySchedules = new Map<
    string,
    Pick<CachedInstanceDeps, "revisionId" | "probeIds" | "allProbes"> & {
      nextExpiryAt: number;
    }
  >();

  function ensureObserverCatchupState(
    observerId: string,
    now: number,
  ): ObserverCatchupState {
    let state = pendingCatchupsByObserver.get(observerId);
    if (state === undefined) {
      const ownedNodeIds = new Set<string>();
      const observerNodeId = database.nodeIdForObserver(observerId);
      if (observerNodeId !== undefined) {
        ownedNodeIds.add(observerNodeId);
      }
      state = {
        observerId,
        frontierOrigin: new Map(),
        replayRuntimes: new Map(),
        frontierLatestEvent: new Map(),
        catchupPaths: new Set(),
        ownedNodeIds,
        rewoundTailAt: new Map(),
        activeSessions: 0,
        lastUpdatedAt: now,
      };
      pendingCatchupsByObserver.set(observerId, state);
    } else {
      state.lastUpdatedAt = now;
      const observerNodeId = database.nodeIdForObserver(observerId);
      if (observerNodeId !== undefined) {
        state.ownedNodeIds.add(observerNodeId);
      }
    }
    return state;
  }

  function isStalledCatchup(state: ObserverCatchupState, now: number): boolean {
    return (
      state.activeSessions === 0 &&
      now - state.lastUpdatedAt > stalledCatchupTimeoutMs
    );
  }

  function hasStalledCatchup(now: number): boolean {
    for (const state of pendingCatchupsByObserver.values()) {
      if (isStalledCatchup(state, now)) return true;
    }
    return false;
  }

  function evictStalledCatchups(
    now: number,
    excludeObserverIds?: ReadonlySet<string>,
  ): void {
    const stalled: ObserverCatchupState[] = [];
    for (const [obsId, state] of pendingCatchupsByObserver) {
      if (excludeObserverIds?.has(obsId)) continue;
      if (isStalledCatchup(state, now)) {
        pendingCatchupsByObserver.delete(obsId);
        stalled.push(state);
      }
    }
    if (stalled.length === 0 || deferredAlerts.size === 0) return;
    const pending = collectOtherPendingScope();
    for (const state of stalled) {
      const releasedKeys = new Set<string>();
      const releasedPaths = new Set<string>();
      for (const [key, replay] of state.replayRuntimes) {
        if (
          replay !== null &&
          state.frontierLatestEvent.has(key) &&
          deferredAlerts.has(key) &&
          !pending.instanceKeys.has(key) &&
          !pending.nodeIds.has(replay.subjectNodeId)
        ) {
          releasedKeys.add(key);
          releasedPaths.add(replay.alertKey);
        }
      }
      if (releasedKeys.size === 0) continue;
      // A timeout releases only the instances with held live input. The saved
      // replay frontier still goes through the current-frame convergence check.
      database.transact(() => {
        const catchupStates = [state];
        const unavailableFrontierKeys = new Set<string>();
        loadReplayRuntimes(catchupStates, releasedKeys);
        const frame = observationFrame(database, now);
        const expiry = evaluatePass(frame, now, {
          replay: true,
          cleanRetired: false,
          includeBuiltins: false,
          ruleFilter: (rule) => releasedPaths.has(rule.path),
          suppressNotifications: true,
          onlyInstanceKeys: releasedKeys,
          unavailableFrontierKeys,
          catchupStates,
          batchScope: {
            hostMaxAt: new Map(),
            signalMaxAt: new Map(),
            probeMaxAt: new Map(),
            hasTopologyChange: false,
            hasLiveTrigger: false,
            isHistoricalPass: false,
            catchupStates,
          },
        });
        reconcileCatchupTransitions(
          catchupStates,
          unavailableFrontierKeys,
          false,
          releasedKeys,
        );
        recordLiveExpiry(now, expiry);
      });
    }
  }

  function readRuntimeForInstance(instanceKey: string) {
    const separator = instanceKey.indexOf("\0");
    return database.readAlertRuntimeRecord(
      instanceKey.slice(0, separator),
      instanceKey.slice(separator + 1),
    );
  }

  function writeRuntimeForInstance(
    instanceKey: string,
    origin: StoredAlertRuntimeRecord | null,
  ): void {
    if (origin !== null) {
      database.writeAlertRuntime(origin);
    } else {
      const separator = instanceKey.indexOf("\0");
      database.removeAlertRuntime(
        instanceKey.slice(0, separator),
        instanceKey.slice(separator + 1),
      );
    }
  }

  function loadReplayRuntimes(
    catchupStates: readonly ObserverCatchupState[],
    onlyInstanceKeys?: ReadonlySet<string>,
  ): void {
    for (const state of catchupStates) {
      for (const key of state.replayRuntimes.keys()) {
        if (onlyInstanceKeys !== undefined && !onlyInstanceKeys.has(key))
          continue;
        state.frontierOrigin.set(key, readRuntimeForInstance(key) ?? null);
      }
    }
    for (const state of catchupStates) {
      for (const [key, record] of state.replayRuntimes) {
        if (onlyInstanceKeys !== undefined && !onlyInstanceKeys.has(key))
          continue;
        writeRuntimeForInstance(key, record);
      }
    }
  }

  function recordFrontierOriginIfUnset(
    activeCatchupTargets: readonly ObserverCatchupState[] | undefined,
    instanceKey: string,
    previous: StoredAlertRuntimeRecord | undefined,
  ): void {
    if (
      activeCatchupTargets === undefined ||
      activeCatchupTargets.length === 0
    ) {
      return;
    }
    for (const state of activeCatchupTargets) {
      if (!state.frontierOrigin.has(instanceKey)) {
        state.frontierOrigin.set(instanceKey, previous ?? null);
      }
    }
  }

  function collectOtherPendingScope(activeObserverIds?: ReadonlySet<string>): {
    nodeIds: Set<string>;
    instanceKeys: Set<string>;
  } {
    const nodeIds = new Set<string>();
    const instanceKeys = new Set<string>();
    for (const [obsId, state] of pendingCatchupsByObserver) {
      if (activeObserverIds?.has(obsId)) continue;
      for (const nodeId of state.ownedNodeIds) nodeIds.add(nodeId);
      for (const key of state.frontierOrigin.keys()) instanceKeys.add(key);
    }
    return { nodeIds, instanceKeys };
  }

  function targetCatchupStates(
    catchupStates: readonly ObserverCatchupState[],
    subjectNodeId: string | undefined,
  ): readonly ObserverCatchupState[] {
    if (catchupStates.length <= 1 || subjectNodeId === undefined) {
      return catchupStates;
    }
    const matched = catchupStates.filter((state) =>
      state.ownedNodeIds.has(subjectNodeId),
    );
    return matched.length > 0 ? matched : catchupStates;
  }

  function liveRuntimeBeforeCatchup(
    instanceKey: string,
    catchupStates: readonly ObserverCatchupState[] | undefined,
    persisted: AlertRuntime | undefined,
  ): AlertRuntime | undefined {
    for (const state of catchupStates ?? []) {
      const origin = state.frontierOrigin.get(instanceKey);
      if (origin !== undefined) return origin?.runtime;
    }
    return persisted;
  }

  function purgeRuleInstanceCache(alertPath: string): void {
    const prefix = `${alertPath}\0`;
    for (const instances of [
      instanceDepsCache,
      deferredAlerts,
      liveExpirySchedules,
    ]) {
      for (const key of instances.keys()) {
        if (key.startsWith(prefix)) instances.delete(key);
      }
    }
  }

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
    inputProgress?: AlertRuntime["inputProgress"];
    advanceDebounce?: boolean | undefined;
    staleInput?: boolean | undefined;
    allowStaleFrontier?: boolean | undefined;
    stage?: boolean | undefined;
    deferred?: DeferredAlert | undefined;
    catchupStates?: readonly ObserverCatchupState[];
    findExistingTransition?:
      | ((
          observedAt: number,
          fromState: AlertState,
          toState: AlertState,
        ) => AlertTransitionEvent | undefined)
      | undefined;
    evaluatePriorRevision?: (
      revisionId: number,
    ) => Parameters<typeof advanceAlertRuntime>[0]["result"] | undefined;
  }): AlertTransitionEvent | undefined {
    const subjectKey = input.subjectNodeId ?? "";
    const instanceKey = `${input.alertKey}\0${subjectKey}`;
    const previousRecord = database.readAlertRuntimeRecord(
      input.alertKey,
      subjectKey,
    );
    const persisted = previousRecord?.runtime;
    const savedTransition = input.deferred?.transition;
    const supportedTransition =
      input.result.status === "evaluated" &&
      input.staleInput !== true &&
      input.result.verdict.state === savedTransition?.plan.toState
        ? savedTransition
        : undefined;
    let previous =
      input.deferred?.runtime ??
      (input.stage === true
        ? liveRuntimeBeforeCatchup(instanceKey, input.catchupStates, persisted)
        : persisted);
    if (
      input.deferred !== undefined &&
      input.stage !== true &&
      supportedTransition === undefined &&
      (savedTransition !== undefined || input.catchupStates !== undefined)
    ) {
      // Keep the staged streak and input progress, with the frontier's
      // confirmed incident when the current frame can't publish the staged one.
      previous = { ...input.deferred.runtime };
      delete previous.confirmed;
      delete previous.activeSince;
      if (persisted?.confirmed !== undefined)
        previous.confirmed = persisted.confirmed;
      if (persisted?.activeSince !== undefined)
        previous.activeSince = persisted.activeSince;
      if (previous.pendingState === previous.confirmed?.verdict.state) {
        delete previous.pendingState;
        previous.pendingCount = 0;
      }
    }
    if (
      !input.allowStaleFrontier &&
      input.replay &&
      input.observedAt !== undefined &&
      previous?.lastObservationAt !== undefined &&
      input.observedAt < previous.lastObservationAt
    ) {
      return undefined;
    }
    const activeCatchupTargets =
      input.catchupStates !== undefined && input.catchupStates.length > 0
        ? targetCatchupStates(input.catchupStates, input.subjectNodeId)
        : undefined;
    const { runtime, transition: planned } = advanceAlertRuntime({
      previous,
      revisionId: input.revisionId,
      debounce: input.debounce,
      result: input.result,
      now: input.now,
      observedAt: input.observedAt,
      replay: input.replay,
      advanceDebounce: input.advanceDebounce,
      staleInput: input.staleInput,
      ...(input.evaluatePriorRevision === undefined
        ? {}
        : { evaluatePriorRevision: input.evaluatePriorRevision }),
    });
    if (input.inputProgress !== undefined) {
      runtime.inputProgress = input.inputProgress;
      if (input.staleInput === true) runtime.inputsStale = true;
    }
    let eventObservedAt = input.observedAt ?? input.now;
    if (input.stage === true) {
      const transition =
        planned === undefined
          ? savedTransition
          : { plan: planned, observedAt: eventObservedAt };
      let recovery = input.deferred?.recovery;
      let recoveredAt = input.deferred?.recoveredAt;
      if (input.result.status === "failed" || input.staleInput === true) {
        recovery = undefined;
      } else if (input.advanceDebounce === true) {
        const { state } = input.result.verdict;
        if (state === "ok" || state === "not_applicable") {
          // The live runtime may already be healthy while the replay still
          // holds an incident. Count its recovery samples against that incident.
          const previousCount = recovery?.state === state ? recovery.count : 0;
          const count = Math.min(input.debounce, previousCount + 1);
          recovery = { state, count };
          if (count === input.debounce) recoveredAt = eventObservedAt;
        } else {
          recovery = undefined;
        }
      }
      deferredAlerts.set(instanceKey, {
        runtime,
        ...(transition === undefined ? {} : { transition }),
        ...(recovery === undefined ? {} : { recovery }),
        ...(recoveredAt === undefined ? {} : { recoveredAt }),
      });
      return undefined;
    }
    recordFrontierOriginIfUnset(
      activeCatchupTargets,
      instanceKey,
      previousRecord,
    );
    let transition = planned;
    if (transition === undefined && supportedTransition !== undefined) {
      const { plan, observedAt } = supportedTransition;
      const fromState = persisted?.confirmed?.verdict.state ?? "unknown";
      const active = plan.toState === "warning" || plan.toState === "critical";
      if (
        active &&
        persisted?.activeSince !== undefined &&
        (input.deferred?.recoveredAt ?? -Infinity) < persisted.activeSince &&
        activeCatchupTargets !== undefined
      ) {
        const liveSince = liveRuntimeBeforeCatchup(
          instanceKey,
          activeCatchupTargets,
          persisted,
        )?.activeSince;
        // Converging history may already have opened this incident. Preserve its
        // identity unless the staged live batches closed and reopened it.
        if (liveSince === undefined || runtime.activeSince === liveSince) {
          runtime.activeSince = Math.max(
            persisted.activeSince,
            liveSince ?? -Infinity,
          );
        }
      }
      const activeSince = active ? runtime.activeSince : persisted?.activeSince;
      if (!active && runtime.activeSince !== undefined) {
        // An explicit unknown can retain an incident, but only a published one.
        if (activeSince === undefined) delete runtime.activeSince;
        else runtime.activeSince = activeSince;
      }
      if (
        (active || activeSince !== undefined) &&
        (fromState !== plan.toState ||
          persisted?.activeSince !== runtime.activeSince)
      ) {
        eventObservedAt = observedAt;
        transition = {
          ...plan,
          fromState,
          previousRevisionId:
            persisted?.confirmed?.revisionId ?? plan.previousRevisionId,
          ...(activeSince === undefined ? {} : { activeSince }),
        };
      }
    }
    const existingEvent =
      transition === undefined || input.findExistingTransition === undefined
        ? undefined
        : input.findExistingTransition(
            eventObservedAt,
            transition.fromState,
            transition.toState,
          );
    if (
      existingEvent !== undefined &&
      existingEvent.activeSince !== undefined &&
      (runtime.confirmed?.verdict.state === "warning" ||
        runtime.confirmed?.verdict.state === "critical")
    ) {
      runtime.activeSince = existingEvent.activeSince;
    }
    const unchanged =
      persisted !== undefined &&
      transition === undefined &&
      JSON.stringify(persisted.confirmed) ===
        JSON.stringify(runtime.confirmed) &&
      JSON.stringify(persisted.latest) === JSON.stringify(runtime.latest) &&
      persisted.pendingState === runtime.pendingState &&
      persisted.pendingCount === runtime.pendingCount &&
      persisted.activeSince === runtime.activeSince &&
      persisted.lastObservationAt === runtime.lastObservationAt &&
      persisted.inputsStale === runtime.inputsStale &&
      JSON.stringify(persisted.inputProgress) ===
        JSON.stringify(runtime.inputProgress);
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
    if (existingEvent !== undefined) {
      if (activeCatchupTargets !== undefined) {
        for (const state of activeCatchupTargets) {
          state.frontierLatestEvent.set(instanceKey, existingEvent);
        }
      }
      return undefined;
    }
    const event = database.recordAlertTransition({
      observedAt: eventObservedAt,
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
    if (activeCatchupTargets !== undefined) {
      for (const state of activeCatchupTargets) {
        state.frontierLatestEvent.set(instanceKey, event);
      }
    }
    return event;
  }

  function reconcileRuleFailedBuiltin(
    frame: ObservationFrame,
    now: number,
    observedAt: number | undefined,
    replay: boolean,
    transitionsOut: AlertTransitionEvent[],
    options: {
      catchupStates?: readonly ObserverCatchupState[];
      skipNodeIds?: ReadonlySet<string>;
      skipInstanceKeys?: ReadonlySet<string>;
      batchScope?: BatchScopeContext;
      evaluatedSubjects?: ReadonlySet<string>;
    } = {},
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
      for (const [subjectKey] of subjects) {
        if (subjectKey !== "" && frame.retired.has(subjectKey)) continue;
        const set = combined.get(subjectKey) ?? new Set<string>();
        set.add(sourceKey);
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
      if (
        (subjectNodeId !== undefined &&
          options.skipNodeIds?.has(subjectNodeId)) ||
        options.skipInstanceKeys?.has(`${meta.alertKey}\0${subjectKey}`)
      ) {
        continue;
      }
      if (subjectNodeId !== undefined && frame.retired.has(subjectNodeId)) {
        database.removeAlertRuntime("builtin:rule-failed", subjectKey);
        continue;
      }
      let subjectObservedAt = observedAt;
      if (options.batchScope !== undefined) {
        if (subjectNodeId === undefined) {
          subjectObservedAt = undefined;
        } else {
          const directHit = options.batchScope.hostMaxAt.has(subjectNodeId);
          const evaluatedHit =
            options.evaluatedSubjects?.has(subjectNodeId) ?? false;
          if (!directHit && !evaluatedHit) {
            continue;
          }
          subjectObservedAt = options.batchScope.hostMaxAt.get(subjectNodeId);
        }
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
        observedAt: subjectObservedAt,
        replay,
        ...(options.catchupStates === undefined
          ? {}
          : { catchupStates: options.catchupStates }),
      });
      if (ev !== undefined) transitionsOut.push(ev);
    }
  }

  function resolveRuleInstanceDeps(
    rule: AlertRevision,
    subjectNodeId: string | undefined,
  ): Omit<CachedInstanceDeps, "revisionId"> | undefined {
    const subjectKey = subjectNodeId ?? "";
    const cached = instanceDepsCache.get(`${rule.path}\0${subjectKey}`);
    if (cached !== undefined && cached.revisionId === rule.revisionId) {
      return cached;
    }
    const stored = database.alertDependencies(rule.path);
    if (stored.length === 0) return undefined;
    const signals: AlertSignal[] = [];
    const probeIds: string[] = [];
    let allProbes = false;
    for (const sig of stored) {
      if (sig.kind === "probe") {
        if (sig.key === "*") allProbes = true;
        else probeIds.push(sig.key);
        continue;
      }
      if (sig.kind === "health" && sig.nodeId === "*" && sig.key === "*") {
        continue;
      }
      signals.push({
        ...sig,
        nodeId:
          sig.nodeId === "*" && subjectNodeId !== undefined
            ? subjectNodeId
            : sig.nodeId === "*"
              ? "*"
              : database.resolveNodeId(sig.nodeId),
      });
    }
    return { signals, probeIds, allProbes };
  }

  function matchBatchDependencies(
    deps: Omit<CachedInstanceDeps, "revisionId">,
    signalMap: ReadonlyMap<string, number>,
    probeMap: ReadonlyMap<string, number | undefined>,
  ): { matched: boolean; maxAt: number | undefined } {
    let matched = false;
    let maxAt: number | undefined;
    for (const sig of deps.signals) {
      const hitAt = signalMap.get(signalKey(sig));
      if (hitAt !== undefined) {
        matched = true;
        maxAt = maxAt === undefined ? hitAt : Math.max(maxAt, hitAt);
      }
    }
    for (const id of deps.probeIds) {
      const path = `probes/${id}.ts`;
      if (probeMap.has(path)) {
        matched = true;
        const hitAt = probeMap.get(path);
        if (hitAt !== undefined) {
          maxAt = maxAt === undefined ? hitAt : Math.max(maxAt, hitAt);
        }
      }
    }
    if (deps.allProbes && probeMap.size > 0) {
      matched = true;
      for (const hitAt of probeMap.values()) {
        if (hitAt !== undefined) {
          maxAt = maxAt === undefined ? hitAt : Math.max(maxAt, hitAt);
        }
      }
    }
    return { matched, maxAt };
  }

  function resolveCustomTarget(
    rule: AlertRevision,
    subjectNodeId: string | undefined,
    batchScope: BatchScopeContext | undefined,
    previous: AlertRuntime | undefined,
    defaultObservedAt: number | undefined,
  ): { run: boolean; observedAt: number | undefined } {
    if (batchScope === undefined) {
      return { run: true, observedAt: defaultObservedAt };
    }
    const isNodeScope = rule.binding.header.scope === "node";
    const deps = resolveRuleInstanceDeps(rule, subjectNodeId);

    if (batchScope.isHistoricalPass) {
      const histProbeMap = new Map<string, number | undefined>();
      for (const path of batchScope.historicalProbePaths ?? []) {
        histProbeMap.set(path, defaultObservedAt);
      }
      const histSigMap = new Map<string, number>();
      if (defaultObservedAt !== undefined) {
        for (const sigKey of batchScope.historicalSignals ?? []) {
          histSigMap.set(sigKey, defaultObservedAt);
        }
      }
      if (isNodeScope && subjectNodeId !== undefined) {
        if (batchScope.historicalHostNodes?.has(subjectNodeId)) {
          return { run: true, observedAt: defaultObservedAt };
        }
        if (
          deps !== undefined &&
          matchBatchDependencies(deps, histSigMap, histProbeMap).matched
        ) {
          return { run: true, observedAt: defaultObservedAt };
        }
        return { run: false, observedAt: undefined };
      }
      if (
        deps !== undefined &&
        matchBatchDependencies(deps, histSigMap, histProbeMap).matched
      ) {
        return { run: true, observedAt: defaultObservedAt };
      }
      if (
        (deps === undefined ||
          (deps.signals.length === 0 &&
            deps.probeIds.length === 0 &&
            !deps.allProbes)) &&
        (previous === undefined ||
          previous.confirmed?.verdict.state === "unknown")
      ) {
        return { run: true, observedAt: defaultObservedAt };
      }
      return { run: false, observedAt: undefined };
    }

    if (isNodeScope && subjectNodeId !== undefined) {
      if (batchScope.hostMaxAt.has(subjectNodeId)) {
        return {
          run: true,
          observedAt: batchScope.hostMaxAt.get(subjectNodeId),
        };
      }
      const touchedCrossNode =
        deps !== undefined &&
        matchBatchDependencies(
          deps,
          batchScope.signalMaxAt,
          batchScope.probeMaxAt,
        ).matched;
      const inCatchupOrigin = batchScope.catchupStates.some(
        (s) =>
          s.frontierOrigin.has(`${rule.path}\0${subjectNodeId}`) ||
          (s.catchupPaths.has(rule.path) && s.ownedNodeIds.has(subjectNodeId)),
      );
      if (previous === undefined || touchedCrossNode || inCatchupOrigin) {
        return { run: true, observedAt: undefined };
      }
      return { run: false, observedAt: undefined };
    }

    const match =
      deps === undefined
        ? { matched: false, maxAt: undefined }
        : matchBatchDependencies(
            deps,
            batchScope.signalMaxAt,
            batchScope.probeMaxAt,
          );
    const inCatchup = batchScope.catchupStates.some(
      (s) =>
        s.frontierOrigin.has(`${rule.path}\0${subjectNodeId ?? ""}`) ||
        s.catchupPaths.has(rule.path),
    );
    if (match.matched || inCatchup || previous === undefined) {
      return { run: true, observedAt: match.maxAt };
    }
    if (
      deps === undefined ||
      (deps.signals.length === 0 &&
        deps.probeIds.length === 0 &&
        !deps.allProbes)
    ) {
      return { run: batchScope.hasLiveTrigger, observedAt: undefined };
    }
    return { run: false, observedAt: undefined };
  }

  function verdictFromAlertState(
    state: AlertState,
    reading?: ProgrammaticReading,
  ): AlertVerdict {
    if (state === "warning" || state === "critical") {
      return reading === undefined ? { state } : { state, reading };
    }
    return { state };
  }

  function mergeAlertDependencies(
    path: string,
    signals: Iterable<AlertSignal>,
    merge: boolean,
  ): void {
    const merged = new Map<string, AlertSignal>();
    if (merge) {
      for (const sig of database.alertDependencies(path)) {
        merged.set(JSON.stringify([sig.nodeId, sig.kind, sig.key]), sig);
      }
    }
    for (const sig of signals) {
      merged.set(JSON.stringify([sig.nodeId, sig.kind, sig.key]), sig);
    }
    database.setAlertDependencies(path, [...merged.values()]);
  }

  function evaluateCustomAlertInstance(params: {
    frame: ObservationFrame;
    rule: AlertRevision;
    subjectNodeId: string | undefined;
    readHostProbes: (id?: string) => readonly HostProbeSnapshot[];
    query: QueryContext;
    at: number;
    now: number;
    observedAt: number | undefined;
    replay: boolean;
    batchScope?: BatchScopeContext | undefined;
    lifecycle?: boolean;
    historicalRewind?: boolean;
    stage?: boolean | undefined;
    deferred?: DeferredAlert | undefined;
    probeEvents?: ReadonlyMap<string, number> | undefined;
    allowStaleFrontier?: boolean | undefined;
    catchupStates?: readonly ObserverCatchupState[] | undefined;
    findExistingTransition?:
      | ((
          observedAt: number,
          fromState: AlertState,
          toState: AlertState,
        ) => AlertTransitionEvent | undefined)
      | undefined;
    addSignal?: (alertPath: string, signal: AlertSignal) => void;
  }): {
    transition: AlertTransitionEvent | undefined;
    nextExpiryAt: number;
    frontierUnavailable?: true;
  } {
    const { rule, subjectNodeId, frame, readHostProbes, query, at, now } =
      params;
    const readSnapshots = new Map<string, HostProbeSnapshot>();
    const readProbes = (id?: string) => {
      const snapshots = readHostProbes(id);
      for (const probe of snapshots) readSnapshots.set(probe.probeId, probe);
      return toEngineProbeSnapshots(snapshots);
    };
    const dedupKey = `${rule.path}\0${subjectNodeId ?? ""}`;
    const evaluation = evaluateAlert(
      database,
      frame,
      rule,
      subjectNodeId,
      [],
      now,
      reportEvaluation,
      { getRunner: () => alertRunnerFor(rule), query, readProbes },
    );
    instanceDepsCache.set(dedupKey, {
      revisionId: rule.revisionId,
      signals: evaluation.concreteSignals,
      probeIds: evaluation.readProbeIds,
      allProbes: evaluation.readAllProbes,
    });
    if (params.addSignal !== undefined) {
      for (const signal of evaluation.signals) {
        params.addSignal(rule.path, signal);
      }
    }
    const previous = database.readAlertRuntime(rule.path, subjectNodeId ?? "");
    const live = liveRuntimeBeforeCatchup(
      dedupKey,
      params.catchupStates,
      previous,
    );
    const progress = { ...(params.stage ? live : previous)?.inputProgress };
    const deferredRuntime = params.deferred?.runtime;
    const deferredProgress = deferredRuntime?.inputProgress;
    for (const [key, inputAt] of Object.entries(deferredProgress ?? {})) {
      progress[key] = Math.max(progress[key] ?? -Infinity, inputAt);
    }
    // A staged batch may still support the current verdict at convergence.
    // Check its provenance without advancing the already counted input.
    const useDeferredEvidence =
      !params.stage &&
      deferredRuntime?.inputsStale !== true &&
      evaluation.result.status === "evaluated" &&
      evaluation.result.verdict.state === deferredRuntime?.latest.state;
    const hasDeferredEvidence = (key: string, inputAt: number | undefined) =>
      useDeferredEvidence &&
      inputAt !== undefined &&
      deferredProgress?.[key] === inputAt &&
      inputAt > (live?.inputProgress?.[key] ?? -Infinity);
    const { batchScope } = params;
    let advanceDebounce = false;
    let hasFreshInputEvent = false;
    const consider = (
      key: string,
      inputAt: number,
      eventAt: number | undefined,
    ) => {
      if (eventAt !== inputAt || (progress[key] ?? -Infinity) >= inputAt)
        return;
      progress[key] = inputAt;
      advanceDebounce = true;
    };
    for (const [key, inputAt] of evaluation.inputTimes) {
      const eventAt = params.historicalRewind
        ? at
        : batchScope?.isHistoricalPass
          ? batchScope.historicalSignals?.has(key)
            ? at
            : undefined
          : batchScope?.signalMaxAt.get(key);
      hasFreshInputEvent ||=
        eventAt === inputAt || hasDeferredEvidence(key, inputAt);
      consider(key, inputAt, eventAt);
    }
    let staleProbeInput = false;
    for (const [probeId, probe] of readSnapshots) {
      if (
        !evaluation.readAllProbes &&
        !evaluation.readProbeIds.includes(probeId)
      )
        continue;
      const staleProbe =
        probe.staleInput === true &&
        (probe.verdict?.state === "unknown" ||
          (params.replay && batchScope?.isHistoricalPass === false));
      staleProbeInput ||= staleProbe;
      const path = probe.path;
      const key = signalKey({ nodeId: "*", kind: "probe", key: probeId });
      if (
        !hasFreshInputEvent &&
        !staleProbe &&
        useDeferredEvidence &&
        deferredProgress?.[key] !== undefined
      ) {
        hasFreshInputEvent = hasDeferredEvidence(
          key,
          database.readLatestProbeEvaluation(path, at)?.observedAt,
        );
      }
      const inputAt = params.historicalRewind
        ? database.readLatestProbeEvaluation(path, at)?.observedAt
        : batchScope?.isHistoricalPass
          ? batchScope.historicalProbePaths?.has(path)
            ? at
            : undefined
          : Math.max(
              batchScope?.probeMaxAt.get(path) ?? -Infinity,
              params.probeEvents?.get(path) ?? -Infinity,
            );
      if (inputAt !== undefined && Number.isFinite(inputAt)) {
        hasFreshInputEvent ||= !staleProbe;
        consider(key, inputAt, params.historicalRewind ? at : inputAt);
      }
    }
    // A freshness check can report an expired auxiliary input while the rule
    // makes an explicit decision from newly arrived input.
    const convergingReplay = params.replay && batchScope !== undefined;
    const hasExpiredInput =
      evaluation.staleInput ||
      staleProbeInput ||
      (evaluation.staleFreshnessCheck &&
        !hasFreshInputEvent &&
        (convergingReplay ||
          (evaluation.result.status === "evaluated" &&
            evaluation.result.verdict.state === "unknown")));
    if (
      !params.historicalRewind &&
      batchScope?.isHistoricalPass !== true &&
      hasExpiredInput
    ) {
      const graceUntil = leaseExpiryGraceUntil();
      // An expired input can drive a rule's fallback without confirming an
      // incident or carrying a replayed debounce vote into the live runtime.
      if (now < graceUntil || (convergingReplay && !hasFreshInputEvent)) {
        return {
          transition: undefined,
          nextExpiryAt: now < graceUntil ? graceUntil : evaluation.nextExpiryAt,
          frontierUnavailable: true,
        };
      }
    }
    const { header } = rule.binding;
    const staleInput =
      evaluation.result.status === "evaluated" &&
      evaluation.result.verdict.state === "unknown" &&
      hasExpiredInput;
    const nextExpiry =
      Number.isFinite(evaluation.nextExpiryAt) && evaluation.nextExpiryAt > at
        ? evaluation.nextExpiryAt
        : Number.POSITIVE_INFINITY;
    if (params.stage && params.deferred === undefined && !advanceDebounce) {
      return { transition: undefined, nextExpiryAt: nextExpiry };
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
      inputProgress: progress,
      advanceDebounce:
        advanceDebounce ||
        (params.lifecycle === true && (header.debounce ?? 1) === 1),
      staleInput,
      now,
      observedAt: params.observedAt,
      replay: params.replay,
      allowStaleFrontier: params.allowStaleFrontier,
      stage: params.stage,
      deferred: params.deferred,
      ...(params.catchupStates === undefined ||
      params.catchupStates.length === 0
        ? {}
        : { catchupStates: params.catchupStates }),
      ...(params.findExistingTransition === undefined
        ? {}
        : { findExistingTransition: params.findExistingTransition }),
      evaluatePriorRevision: (priorRevisionId) => {
        const old = database.readRuleRevision(priorRevisionId, "alert");
        if (old === undefined) return undefined;
        return evaluateAlert(
          database,
          frame,
          old,
          subjectNodeId,
          [],
          now,
          reportEvaluation,
          { query, readProbes },
        ).result;
      },
    });
    return { transition, nextExpiryAt: nextExpiry };
  }

  function evaluatePass(
    frame: ObservationFrame,
    now: number,
    {
      observedAt,
      replay = false,
      lifecycle = false,
      suppressNotifications = false,
      ruleFilter,
      cleanRetired = true,
      includeBuiltins = true,
      includeRuleFailed = true,
      recheckPendingOffline = false,
      unavailableFrontierKeys,
      skipNodeIds = new Set<string>(),
      skipInstanceKeys = new Set<string>(),
      onlyInstanceKeys,
      catchupStates = [],
      batchScope,
      probeEvents,
      expiredProbePaths,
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
      lifecycle?: boolean;
      suppressNotifications?: boolean;
      ruleFilter?: (rule: AlertRevision) => boolean;
      cleanRetired?: boolean;
      includeBuiltins?: boolean;
      includeRuleFailed?: boolean;
      recheckPendingOffline?: boolean;
      unavailableFrontierKeys?: Set<string> | undefined;
      skipNodeIds?: ReadonlySet<string>;
      skipInstanceKeys?: ReadonlySet<string>;
      onlyInstanceKeys?: ReadonlySet<string>;
      catchupStates?: readonly ObserverCatchupState[];
      batchScope?: BatchScopeContext | undefined;
      probeEvents?: ReadonlyMap<string, number> | undefined;
      expiredProbePaths?: ReadonlySet<string> | undefined;
      query?: QueryContext;
    } = {},
  ): number {
    const at = frame.topology.at;
    const transitions: AlertTransitionEvent[] = [];
    const activeNodeIds = new Set(frame.nodes.keys());
    const evaluatedSubjects = new Set<string>();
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
    const readHostProbes =
      probes?.createHostProbeReader(at, now, query) ?? (() => []);

    const activePaths = new Set(activeRules.map((rule) => rule.path));
    if (cleanRetired) {
      for (const instances of [deferredAlerts, liveExpirySchedules]) {
        for (const key of instances.keys()) {
          const separator = key.indexOf("\0");
          if (
            !activePaths.has(key.slice(0, separator)) ||
            frame.retired.has(key.slice(separator + 1))
          ) {
            instances.delete(key);
          }
        }
      }
      for (const record of database.listAlertRuntimes()) {
        if (
          record.alertKind === "custom" &&
          !activePaths.has(record.alertKey)
        ) {
          purgeRuleInstanceCache(record.alertKey);
          database.removeAlertRuntimesForKey(record.alertKey);
          database.removeAlertDependencies(record.alertKey);
        }
      }
    }

    const evaluatedKeys = new Set<string>();
    const allowStaleFrontier =
      batchScope !== undefined && !batchScope.isHistoricalPass;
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

      if (cleanRetired) {
        if (header.scope === "global") {
          const expectedSubject = targets[0] ?? "";
          for (const row of database.listAlertRuntimes(rule.path)) {
            if (row.subjectNodeId !== expectedSubject) {
              const key = `${rule.path}\0${row.subjectNodeId}`;
              deferredAlerts.delete(key);
              liveExpirySchedules.delete(key);
              database.removeAlertRuntime(rule.path, row.subjectNodeId);
            }
          }
        } else {
          for (const row of database.listAlertRuntimes(rule.path)) {
            if (
              row.subjectNodeId === "" ||
              !activeNodeIds.has(row.subjectNodeId)
            ) {
              const key = `${rule.path}\0${row.subjectNodeId}`;
              deferredAlerts.delete(key);
              liveExpirySchedules.delete(key);
              database.removeAlertRuntime(rule.path, row.subjectNodeId);
            }
          }
        }
      }

      if (dependencies?.probes && dependencies.alerts !== undefined) {
        // Keep alert dependencies clean; probe reads below add exact probe keys.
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
        const subjectKey = subjectNodeId ?? "";
        const dedupKey = `${rule.path}\0${subjectKey}`;
        if (onlyInstanceKeys !== undefined && !onlyInstanceKeys.has(dedupKey))
          continue;
        const blocked =
          (subjectNodeId !== undefined && skipNodeIds.has(subjectNodeId)) ||
          skipInstanceKeys.has(dedupKey);
        const deferred = batchScope?.isHistoricalPass
          ? undefined
          : deferredAlerts.get(dedupKey);
        if (
          blocked &&
          batchScope?.hasLiveTrigger !== true &&
          (batchScope !== undefined || lifecycle || deferred === undefined)
        ) {
          continue;
        }
        if (
          expiredProbePaths !== undefined &&
          (blocked || deferred === undefined)
        ) {
          const expiry = liveExpirySchedules.get(dedupKey);
          if (
            expiry?.revisionId === rule.revisionId &&
            now < expiry.nextExpiryAt &&
            !(expiry.allProbes && expiredProbePaths.size > 0) &&
            !expiry.probeIds.some((id) =>
              expiredProbePaths.has(`probes/${id}.ts`),
            )
          ) {
            passNextExpiryAt = Math.min(passNextExpiryAt, expiry.nextExpiryAt);
            continue;
          }
        }
        const previous =
          deferred?.runtime ?? database.readAlertRuntime(rule.path, subjectKey);
        const target = resolveCustomTarget(
          rule,
          subjectNodeId,
          batchScope,
          previous,
          observedAt,
        );
        if (!target.run && (blocked || deferred === undefined)) continue;
        if (evaluatedKeys.has(dedupKey)) continue;
        evaluatedKeys.add(dedupKey);
        if (!blocked && subjectNodeId !== undefined) {
          evaluatedSubjects.add(subjectNodeId);
        }

        const evaluated = evaluateCustomAlertInstance({
          frame,
          rule,
          subjectNodeId,
          readHostProbes,
          query,
          at,
          now,
          observedAt: target.observedAt,
          replay,
          batchScope,
          lifecycle,
          stage: blocked,
          deferred,
          probeEvents,
          allowStaleFrontier,
          catchupStates,
          addSignal,
        });
        if (
          !blocked &&
          deferred !== undefined &&
          evaluated.frontierUnavailable !== true
        ) {
          deferredAlerts.delete(dedupKey);
        }
        if (evaluated.frontierUnavailable === true)
          unavailableFrontierKeys?.add(dedupKey);
        if (batchScope?.isHistoricalPass !== true) {
          const { revisionId, probeIds, allProbes } =
            instanceDepsCache.get(dedupKey)!;
          liveExpirySchedules.set(dedupKey, {
            revisionId,
            probeIds,
            allProbes,
            nextExpiryAt: evaluated.nextExpiryAt,
          });
        }
        passNextExpiryAt = Math.min(passNextExpiryAt, evaluated.nextExpiryAt);
        if (evaluated.transition !== undefined) {
          transitions.push(evaluated.transition);
        }
      }

      const signalMap = signalsByPath.get(rule.path);
      if (signalMap !== undefined) {
        mergeAlertDependencies(
          rule.path,
          signalMap.values(),
          batchScope !== undefined,
        );
      }
    }

    if (includeBuiltins) {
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
          const checkOffline =
            recheckPendingOffline && id === "builtin:node-offline";
          if (
            (!checkOffline &&
              (skipNodeIds.has(node.nodeId) ||
                skipInstanceKeys.has(dedupKey))) ||
            evaluatedKeys.has(dedupKey)
          ) {
            continue;
          }
          const meta = builtinMeta(id);
          let builtinObservedAt = observedAt;
          if (batchScope !== undefined) {
            if (batchScope.isHistoricalPass) {
              const directHost =
                batchScope.historicalHostNodes?.has(node.nodeId) ?? false;
              const signalNode =
                batchScope.historicalSignalNodes?.has(node.nodeId) ?? false;
              if (id === "builtin:node-offline") {
                // Evaluate lease expiry once at live convergence; collector timestamps can skew across collectors.
                continue;
              } else if (id === "builtin:collector-error") {
                if (!directHost) continue;
              } else {
                const topologyChange =
                  batchScope.historicalTopologyChange === true;
                if (!signalNode) {
                  if (!topologyChange) continue;
                  const prev = database.readAlertRuntime(
                    meta.alertKey,
                    node.nodeId,
                  );
                  if (
                    node.topologyConflicts.length === 0 &&
                    prev?.confirmed?.verdict.state !== "critical"
                  ) {
                    continue;
                  }
                }
              }
            } else {
              const directHost = batchScope.hostMaxAt.has(node.nodeId);
              const signalTouched = batchScope.catchupStates.some(
                (s) =>
                  s.frontierOrigin.has(dedupKey) ||
                  s.ownedNodeIds.has(node.nodeId),
              );
              if (
                id === "builtin:node-offline" ||
                id === "builtin:collector-error"
              ) {
                if (!directHost && !signalTouched) continue;
              } else if (
                !directHost &&
                !signalTouched &&
                !batchScope.hasTopologyChange
              ) {
                continue;
              }
            }
          }
          const verdict = verdictFor(node);
          if (
            id === "builtin:node-offline" &&
            verdict.state === "critical" &&
            now < leaseExpiryGraceUntil()
          )
            continue;
          if (batchScope !== undefined && !batchScope.isHistoricalPass) {
            builtinObservedAt =
              id === "builtin:node-offline" && verdict.state === "critical"
                ? undefined
                : batchScope.hostMaxAt.get(node.nodeId);
          }
          evaluatedKeys.add(dedupKey);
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
            result: { status: "evaluated", verdict },
            now,
            observedAt: builtinObservedAt,
            replay,
            allowStaleFrontier,
            ...(catchupStates.length === 0 ? {} : { catchupStates }),
          });
          if (transition !== undefined) transitions.push(transition);
        }
      }

      if (includeRuleFailed && !(batchScope?.isHistoricalPass ?? false)) {
        reconcileRuleFailedBuiltin(
          frame,
          now,
          observedAt,
          replay,
          transitions,
          {
            catchupStates,
            skipNodeIds,
            skipInstanceKeys,
            ...(batchScope === undefined ? {} : { batchScope }),
            evaluatedSubjects,
          },
        );
      }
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

  function reconcileCatchupTransitions(
    catchupStates: readonly ObserverCatchupState[],
    unavailableFrontierKeys: ReadonlySet<string>,
    sawLiveTrigger: boolean,
    onlyInstanceKeys?: ReadonlySet<string>,
  ): void {
    const convergedTransitions: AlertTransitionEvent[] = [];
    const convergedKeys = new Set<string>();
    for (const state of catchupStates) {
      for (const [instanceKey, originRecord] of state.frontierOrigin) {
        if (
          onlyInstanceKeys !== undefined &&
          !onlyInstanceKeys.has(instanceKey)
        )
          continue;
        if (convergedKeys.has(instanceKey)) continue;
        convergedKeys.add(instanceKey);
        if (unavailableFrontierKeys.has(instanceKey)) {
          writeRuntimeForInstance(instanceKey, originRecord);
          continue;
        }
        const event = state.frontierLatestEvent.get(instanceKey);
        if (event === undefined) continue;
        const currentRuntime = readRuntimeForInstance(instanceKey)?.runtime;
        const origin = originRecord?.runtime;
        const originState = origin?.confirmed?.verdict.state ?? "unknown";
        const currentState =
          currentRuntime?.confirmed?.verdict.state ?? "unknown";
        const originActiveSince = origin?.activeSince;
        const currentActiveSince = currentRuntime?.activeSince;
        if (
          !sawLiveTrigger &&
          (currentRuntime?.latest.state !== currentState ||
            (originActiveSince !== undefined &&
              (currentActiveSince ?? event.observedAt) < originActiveSince))
        ) {
          // The current frame must support the replayed verdict. A newer live
          // incident can already own the notification thread.
          writeRuntimeForInstance(instanceKey, originRecord);
          continue;
        }
        const currentActive =
          currentState === "warning" || currentState === "critical";
        const sameState = originState === currentState;
        const reopenedIncident =
          currentActive && originActiveSince !== currentActiveSince;
        if (sameState && !reopenedIncident) continue;
        if (!currentActive && originActiveSince === undefined) continue;
        convergedTransitions.push({
          ...event,
          fromState: originState,
          ...(origin?.confirmed === undefined
            ? {}
            : { previousRevisionId: origin.confirmed.revisionId }),
          ...(!currentActive && originActiveSince !== undefined
            ? { activeSince: originActiveSince }
            : {}),
        });
      }
    }
    if (convergedTransitions.length > 0) liveListener?.(convergedTransitions);
  }

  function createAcceptBatch(
    envelopes: readonly ObservationEnvelope[],
    now: number,
    replay: boolean,
    reachesLiveFrontier = true,
    explicitObserverId?: string,
    trackSession = false,
  ) {
    const changes =
      envelopes.length <= 1
        ? envelopes
        : [...envelopes].sort(
            (left, right) => left.observedAt - right.observedAt,
          );
    const batchObserverIds = new Set<string>();
    if (explicitObserverId !== undefined) {
      batchObserverIds.add(explicitObserverId);
    } else if (envelopes.length > 0) {
      for (const env of envelopes) batchObserverIds.add(env.observerId);
    }
    evictStalledCatchups(now, batchObserverIds);
    let nextIndex = 0;
    let convergedFlush = false;
    let released = false;
    const batchHostMaxAt = new Map<string, number>();
    const batchSignalMaxAt = new Map<string, number>();
    const batchProbeMaxAt = new Map<string, number | undefined>();
    const batchTouchedSignals = new Map<string, AlertSignal>();
    const batchTailMap = new Map<string, RewindTailWindow>();
    const acquiredStates = new Set<ObserverCatchupState>();
    let batchHasTopologyChange = false;
    let sawLiveTrigger = false;
    let maxBatchObservedAt: number | undefined;

    function hasActiveObserverCatchup(): boolean {
      for (const obsId of batchObserverIds) {
        if (pendingCatchupsByObserver.has(obsId)) return true;
      }
      return false;
    }

    function canFlushPendingCatchup(): boolean {
      return (
        nextIndex >= changes.length &&
        reachesLiveFrontier &&
        !convergedFlush &&
        hasActiveObserverCatchup()
      );
    }

    function acquireCatchupStates(): ObserverCatchupState[] {
      const hadPending = hasActiveObserverCatchup();
      const shouldCapture = replay || !reachesLiveFrontier || hadPending;
      if (!shouldCapture) return [];
      const states: ObserverCatchupState[] = [];
      for (const obsId of batchObserverIds) {
        const state = ensureObserverCatchupState(obsId, now);
        if (!acquiredStates.has(state)) {
          acquiredStates.add(state);
          if (trackSession && !released) state.activeSessions += 1;
        }
        state.lastUpdatedAt = now;
        states.push(state);
      }
      return states;
    }

    function releaseSession(): void {
      if (released) return;
      released = true;
      for (const state of acquiredStates) {
        if (trackSession && state.activeSessions > 0) {
          state.activeSessions -= 1;
        }
        state.lastUpdatedAt = now;
      }
    }

    if (trackSession && (changes.length > 0 || canFlushPendingCatchup())) {
      acquireCatchupStates();
    }

    function collectEntrySignals(
      entry: ObservationEnvelope,
      frame: ObservationFrame,
    ): {
      hostNodes: string[];
      signalNodes: string[];
      alertSignals: AlertSignal[];
      hasTopologyChange: boolean;
    } {
      const obsNodeId = database.nodeIdForObserver(entry.observerId);
      const hostNodes = obsNodeId === undefined ? [] : [obsNodeId];
      const signalNodesSet = new Set<string>(hostNodes);
      const alertSignals = envelopeSignals(database, entry);
      for (const neighbor of entry.output.topology?.neighbors ?? []) {
        const neighborNodeId = frame.nodeIdForNeighbor(neighbor.anchors);
        if (neighborNodeId === undefined) continue;
        signalNodesSet.add(neighborNodeId);
      }
      return {
        hostNodes,
        signalNodes: [...signalNodesSet],
        alertSignals,
        hasTopologyChange: entry.output.topology !== undefined,
      };
    }

    function runSliceRange(limit: number): number {
      const flushOnly = canFlushPendingCatchup();
      if (nextIndex >= changes.length && !flushOnly) return 0;

      evictStalledCatchups(now, batchObserverIds);
      const frames = new Map<number, ObservationFrame>();
      const frame = (time: number) => {
        let existing = frames.get(time);
        if (existing === undefined) {
          existing = observationFrame(database, time);
          frames.set(time, existing);
        }
        return existing;
      };
      const queriesByTime = new Map<number, QueryContext>();
      const hostProbeReaders = new Map<
        number,
        (id?: string) => readonly HostProbeSnapshot[]
      >();
      const queryAt = (time: number): QueryContext => {
        let existing = queriesByTime.get(time);
        if (existing === undefined) {
          existing = createQueryContext(database, time, time, frame(time));
          queriesByTime.set(time, existing);
        }
        return existing;
      };
      const hostProbeReaderAt = (time: number) => {
        let read = hostProbeReaders.get(time);
        if (read === undefined) {
          read =
            probes?.createHostProbeReader(time, time, queryAt(time)) ??
            (() => []);
          hostProbeReaders.set(time, read);
        }
        return read;
      };
      const endIndex = Math.min(changes.length, nextIndex + Math.max(1, limit));
      const sliceStart = nextIndex;
      const historicalTimes = new Set<number>();
      const histHostNodesByAt = new Map<number, Set<string>>();
      const histSignalNodesByAt = new Map<number, Set<string>>();
      const histSignalsByAt = new Map<number, Set<string>>();
      const histSignalListByAt = new Map<number, AlertSignal[]>();
      const histProbePathsByAt = new Map<number, Set<string>>();
      const histTopologyByAt = new Set<number>();
      const hadPendingCatchup = hasActiveObserverCatchup();
      const captureOrigins =
        replay || !reachesLiveFrontier || hadPendingCatchup;
      const catchupStates: ObserverCatchupState[] = acquireCatchupStates();
      const { nodeIds: skipNodeIds, instanceKeys: skipInstanceKeys } =
        collectOtherPendingScope(batchObserverIds);

      function replayTimesForInstance(params: {
        alertKey: string;
        subjectNodeId: string | undefined;
        replayTimes: readonly number[];
        existingTransitions: readonly AlertTransitionEvent[];
        consumedTransitionIds: Set<string>;
      }): void {
        const findExistingTransition = (
          eventAt: number,
          fromState: AlertState,
          toState: AlertState,
        ): AlertTransitionEvent | undefined => {
          const match = params.existingTransitions.find(
            (ev) =>
              !params.consumedTransitionIds.has(ev.eventId) &&
              ev.observedAt === eventAt &&
              ev.fromState === fromState &&
              ev.toState === toState,
          );
          if (match !== undefined) {
            params.consumedTransitionIds.add(match.eventId);
          }
          return match;
        };
        const collectedSignals = new Map<string, AlertSignal>();
        for (const t of params.replayTimes) {
          const ruleAtT = database.readRuleAt(params.alertKey, t, "alert");
          if (ruleAtT === undefined) continue;
          const f = frame(t);
          if (
            params.subjectNodeId !== undefined &&
            f.retired.has(params.subjectNodeId)
          ) {
            continue;
          }
          if (ruleTargetsRetired(ruleAtT, f, database)) continue;
          const { dependencies } = ruleAtT.binding;
          if (dependencies?.alerts || dependencies?.nodeIndicator) {
            const wildcard: AlertSignal = {
              nodeId: "*",
              kind: "health",
              key: "*",
            };
            collectedSignals.set(signalKey(wildcard), wildcard);
          }
          evaluateCustomAlertInstance({
            frame: f,
            rule: ruleAtT,
            subjectNodeId: params.subjectNodeId,
            readHostProbes: hostProbeReaderAt(t),
            query: queryAt(t),
            at: t,
            now: t,
            observedAt: t,
            replay: true,
            historicalRewind: true,
            allowStaleFrontier: false,
            catchupStates,
            findExistingTransition,
            addSignal: (_path, signal) => {
              collectedSignals.set(signalKey(signal), signal);
            },
          });
        }
        if (collectedSignals.size > 0) {
          mergeAlertDependencies(
            params.alertKey,
            collectedSignals.values(),
            true,
          );
        }
      }

      function resetRuntimeBeforeHistorical(
        record: ReturnType<CenterDatabase["listAlertRuntimes"]>[number],
        minHistAt: number,
        baseline: AlertTransitionEvent | undefined,
        firstExisting: AlertTransitionEvent | undefined,
      ): void {
        if (baseline !== undefined) {
          const verdict = verdictFromAlertState(
            baseline.toState,
            baseline.reading,
          );
          const active =
            baseline.toState === "warning" || baseline.toState === "critical";
          const runtime: AlertRuntime = {
            confirmed: {
              revisionId: baseline.revisionId,
              verdict,
              confirmedAt: baseline.observedAt,
            },
            latest: verdict,
            pendingCount: 0,
            ...(active
              ? { activeSince: baseline.activeSince ?? baseline.observedAt }
              : {}),
            lastObservationAt: baseline.observedAt,
            lastEvaluatedAt: baseline.observedAt,
          };
          database.writeAlertRuntime({
            alertKey: record.alertKey,
            subjectNodeId: record.subjectNodeId,
            alertId: record.alertId,
            alertKind: record.alertKind,
            scope: record.scope,
            title: record.title,
            ...(record.description === undefined
              ? {}
              : { description: record.description }),
            revisionId: baseline.revisionId,
            runtime,
            updatedAt: baseline.observedAt,
          });
          return;
        }
        const fallbackState =
          firstExisting !== undefined
            ? firstExisting.fromState
            : record.runtime.confirmed?.verdict.state;
        if (fallbackState === "ok" || fallbackState === "not_applicable") {
          const revisionId =
            firstExisting?.previousRevisionId ??
            record.runtime.confirmed?.revisionId ??
            record.revisionId;
          const confirmedAt =
            firstExisting !== undefined
              ? minHistAt - 1
              : Math.min(
                  record.runtime.confirmed?.confirmedAt ?? minHistAt - 1,
                  minHistAt - 1,
                );
          const verdict = verdictFromAlertState(fallbackState);
          const runtime: AlertRuntime = {
            confirmed: {
              revisionId,
              verdict,
              confirmedAt,
            },
            latest: verdict,
            pendingCount: 0,
            lastEvaluatedAt: minHistAt - 1,
          };
          database.writeAlertRuntime({
            alertKey: record.alertKey,
            subjectNodeId: record.subjectNodeId,
            alertId: record.alertId,
            alertKind: record.alertKind,
            scope: record.scope,
            title: record.title,
            ...(record.description === undefined
              ? {}
              : { description: record.description }),
            revisionId,
            runtime,
            updatedAt: minHistAt - 1,
          });
          return;
        }
        database.removeAlertRuntime(record.alertKey, record.subjectNodeId);
      }

      const getTailWindow = (
        instanceKey: string,
      ): RewindTailWindow | undefined => {
        const local = batchTailMap.get(instanceKey);
        if (local !== undefined) return local;
        for (const state of catchupStates) {
          const candidate = state.rewoundTailAt.get(instanceKey);
          if (candidate !== undefined) return candidate;
        }
        return undefined;
      };
      const setTailWindow = (
        instanceKey: string,
        window: RewindTailWindow,
        targets: readonly ObserverCatchupState[],
      ): void => {
        batchTailMap.set(instanceKey, window);
        for (const state of targets) {
          state.rewoundTailAt.set(instanceKey, window);
        }
      };
      const deleteTailWindow = (instanceKey: string): void => {
        batchTailMap.delete(instanceKey);
        for (const state of catchupStates) {
          state.rewoundTailAt.delete(instanceKey);
        }
      };

      let sliceCompleted = false;
      try {
        loadReplayRuntimes(catchupStates);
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
          const collected = collectEntrySignals(entry, f);
          const probeRecords = database.readProbeEvaluationsForTrigger(
            probeEnvelopeTrigger(entry),
          );
          if (collected.hasTopologyChange) batchHasTopologyChange = true;
          if (at <= now) {
            for (const hostNode of collected.hostNodes) {
              const prev = batchHostMaxAt.get(hostNode);
              batchHostMaxAt.set(
                hostNode,
                prev === undefined ? at : Math.max(prev, at),
              );
            }
            for (const sig of collected.alertSignals) {
              const key = signalKey(sig);
              batchTouchedSignals.set(key, sig);
              const prev = batchSignalMaxAt.get(key);
              batchSignalMaxAt.set(
                key,
                prev === undefined ? at : Math.max(prev, at),
              );
            }
            for (const { path, observedAt } of probeRecords) {
              const prev = batchProbeMaxAt.get(path);
              batchProbeMaxAt.set(
                path,
                prev === undefined ? observedAt : Math.max(prev, observedAt),
              );
              const probeSig: AlertSignal = {
                nodeId: "*",
                kind: "probe",
                key: probeIdFromPath(path),
              };
              batchTouchedSignals.set(signalKey(probeSig), probeSig);
            }
          }
          // A queued observation belongs on the historical timeline even
          // when its timestamp was the current time at admission.
          if (!reachesLiveFrontier || (at <= now && replay)) {
            historicalTimes.add(at);
            const hNodes = histHostNodesByAt.get(at) ?? new Set<string>();
            for (const hostNode of collected.hostNodes) hNodes.add(hostNode);
            histHostNodesByAt.set(at, hNodes);

            const sNodes = histSignalNodesByAt.get(at) ?? new Set<string>();
            for (const sigNode of collected.signalNodes) sNodes.add(sigNode);
            histSignalNodesByAt.set(at, sNodes);

            const hSigs = histSignalsByAt.get(at) ?? new Set<string>();
            const hSigList = histSignalListByAt.get(at) ?? [];
            for (const sig of collected.alertSignals) {
              const sk = signalKey(sig);
              if (!hSigs.has(sk)) {
                hSigs.add(sk);
                hSigList.push(sig);
              }
            }
            histSignalsByAt.set(at, hSigs);
            histSignalListByAt.set(at, hSigList);

            const hProbes = histProbePathsByAt.get(at) ?? new Set<string>();
            for (const { path, observedAt } of probeRecords) {
              if (observedAt === at) hProbes.add(path);
            }
            histProbePathsByAt.set(at, hProbes);
            if (collected.hasTopologyChange) histTopologyByAt.add(at);
          } else if (at <= now) {
            sawLiveTrigger = true;
          }
        }

        const matchingPaths = database.alertsForSignals([
          ...batchTouchedSignals.values(),
        ]);
        for (const state of catchupStates) {
          for (const path of matchingPaths) state.catchupPaths.add(path);
          for (const hostNode of batchHostMaxAt.keys()) {
            state.ownedNodeIds.add(hostNode);
          }
        }

        // Rewind cross-source shared instances when another live node already advanced `lastObservationAt`.
        const sortedHistTimes = [...historicalTimes].sort((a, b) => a - b);
        const rewoundInstanceKeys = new Set<string>();
        if (sortedHistTimes.length > 0) {
          const currentFrame = frame(now);
          const allSliceHostNodes = new Set<string>();
          for (const t of sortedHistTimes) {
            for (const h of histHostNodesByAt.get(t) ?? []) {
              allSliceHostNodes.add(h);
            }
          }
          const probeOwnerByPath = new Map<string, string>();
          for (const pRule of database.readRules(now, "probe")) {
            probeOwnerByPath.set(
              pRule.path,
              database.resolveNodeId(pRule.binding.sourceId),
            );
          }

          for (const record of database.listAlertRuntimes()) {
            if (record.alertKind !== "custom") continue;
            const subjectNodeId =
              record.subjectNodeId === "" ? undefined : record.subjectNodeId;
            if (
              subjectNodeId !== undefined &&
              currentFrame.retired.has(subjectNodeId)
            ) {
              continue;
            }
            const instanceKey = `${record.alertKey}\0${record.subjectNodeId}`;
            if (
              (subjectNodeId !== undefined && skipNodeIds.has(subjectNodeId)) ||
              skipInstanceKeys.has(instanceKey)
            ) {
              continue;
            }

            const matchingTimes: number[] = [];
            let touchedCrossSource = record.scope === "global";
            for (const t of sortedHistTimes) {
              const ruleAtT = database.readRuleAt(record.alertKey, t, "alert");
              if (ruleAtT === undefined) continue;
              const deps = resolveRuleInstanceDeps(ruleAtT, subjectNodeId);
              const histProbeMapAt = new Map<string, number | undefined>();
              for (const p of histProbePathsByAt.get(t) ?? []) {
                histProbeMapAt.set(p, t);
              }
              const histSigMapAt = new Map<string, number>();
              for (const s of histSignalsByAt.get(t) ?? []) {
                histSigMapAt.set(s, t);
              }
              const histSigObjectsAt = histSignalListByAt.get(t) ?? [];
              let matchedAtT = false;
              if (record.scope === "global") {
                matchedAtT =
                  deps === undefined ||
                  (deps.signals.length === 0 &&
                    deps.probeIds.length === 0 &&
                    !deps.allProbes) ||
                  matchBatchDependencies(deps, histSigMapAt, histProbeMapAt)
                    .matched ||
                  deps.signals.some((depSig) =>
                    histSigObjectsAt.some(
                      (hs) => hs.kind === depSig.kind && hs.key === depSig.key,
                    ),
                  ) ||
                  catchupStates.some((s) =>
                    s.catchupPaths.has(record.alertKey),
                  );
              } else if (subjectNodeId !== undefined && deps !== undefined) {
                const match = matchBatchDependencies(
                  deps,
                  histSigMapAt,
                  histProbeMapAt,
                );
                if (match.matched) {
                  matchedAtT = true;
                  const hasNonSelfSignal = deps.signals.some(
                    (depSig) =>
                      depSig.nodeId !== subjectNodeId &&
                      histSigMapAt.has(signalKey(depSig)),
                  );
                  const hasCrossProbe =
                    deps.probeIds.some((id) => {
                      const pPath = `probes/${id}.ts`;
                      return (
                        histProbeMapAt.has(pPath) &&
                        probeOwnerByPath.get(pPath) !== subjectNodeId
                      );
                    }) ||
                    (deps.allProbes &&
                      [...histProbeMapAt.keys()].some(
                        (pPath) =>
                          probeOwnerByPath.get(pPath) !== subjectNodeId,
                      ));
                  if (
                    !allSliceHostNodes.has(subjectNodeId) ||
                    hasNonSelfSignal ||
                    hasCrossProbe
                  ) {
                    touchedCrossSource = true;
                  }
                }
              }
              if (matchedAtT) matchingTimes.push(t);
            }

            if (matchingTimes.length === 0 || !touchedCrossSource) continue;

            const minHistAt = matchingTimes[0]!;
            const prevLastObs = record.runtime.lastObservationAt;
            const existingTail = getTailWindow(instanceKey);
            const targets = targetCatchupStates(catchupStates, subjectNodeId);
            const sliceMaxAt = sortedHistTimes[sortedHistTimes.length - 1]!;
            const finishAtConvergence =
              nextIndex === changes.length && reachesLiveFrontier;

            if (prevLastObs !== undefined && minHistAt < prevLastObs) {
              const tailCeiling =
                existingTail !== undefined
                  ? Math.max(existingTail.tailAt, prevLastObs)
                  : prevLastObs;
              const minRangeAt =
                existingTail !== undefined
                  ? Math.min(existingTail.minAt, minHistAt)
                  : minHistAt;
              recordFrontierOriginIfUnset(targets, instanceKey, record);
              const existingTransitions =
                database.readAlertTransitionsForInstance(
                  record.alertKey,
                  record.subjectNodeId,
                  minHistAt,
                  Math.max(tailCeiling, now),
                );
              const baseline = database.readLatestAlertTransitionBefore(
                record.alertKey,
                record.subjectNodeId,
                minHistAt,
              );
              resetRuntimeBeforeHistorical(
                record,
                minHistAt,
                baseline,
                existingTransitions[0],
              );
              const replaySet = new Set<number>(matchingTimes);
              for (const ev of existingTransitions) {
                if (finishAtConvergence || ev.observedAt <= sliceMaxAt) {
                  replaySet.add(ev.observedAt);
                }
              }
              if (finishAtConvergence) {
                replaySet.add(tailCeiling);
                deleteTailWindow(instanceKey);
              } else {
                setTailWindow(
                  instanceKey,
                  { minAt: minRangeAt, tailAt: tailCeiling },
                  targets,
                );
              }
              rewoundInstanceKeys.add(instanceKey);
              replayTimesForInstance({
                alertKey: record.alertKey,
                subjectNodeId,
                replayTimes: [...replaySet].sort((a, b) => a - b),
                existingTransitions,
                consumedTransitionIds: new Set<string>(),
              });
            } else if (existingTail !== undefined) {
              const lowerBound = (prevLastObs ?? existingTail.minAt) + 1;
              const upperBound = finishAtConvergence
                ? Math.max(existingTail.tailAt, now)
                : sliceMaxAt;
              const existingTransitions =
                lowerBound <= upperBound
                  ? database.readAlertTransitionsForInstance(
                      record.alertKey,
                      record.subjectNodeId,
                      lowerBound,
                      upperBound,
                    )
                  : [];
              const replaySet = new Set<number>(matchingTimes);
              for (const ev of existingTransitions) {
                replaySet.add(ev.observedAt);
              }
              if (finishAtConvergence) {
                if (existingTail.tailAt >= lowerBound) {
                  replaySet.add(existingTail.tailAt);
                }
                deleteTailWindow(instanceKey);
              }
              rewoundInstanceKeys.add(instanceKey);
              replayTimesForInstance({
                alertKey: record.alertKey,
                subjectNodeId,
                replayTimes: [...replaySet].sort((a, b) => a - b),
                existingTransitions,
                consumedTransitionIds: new Set<string>(),
              });
            }
          }
        }

        const histSkipInstanceKeys =
          rewoundInstanceKeys.size === 0
            ? skipInstanceKeys
            : new Set([...skipInstanceKeys, ...rewoundInstanceKeys]);

        // During historical replay chunks (including intermediate `!reachesLiveFrontier` chunks),
        // advance historical custom alerts & structural builtins chronologically for affected nodes.
        for (const histAt of sortedHistTimes) {
          const f = frame(histAt);
          const batchScope: BatchScopeContext = {
            hostMaxAt: batchHostMaxAt,
            signalMaxAt: batchSignalMaxAt,
            probeMaxAt: batchProbeMaxAt,
            hasTopologyChange: batchHasTopologyChange,
            hasLiveTrigger: false,
            isHistoricalPass: true,
            historicalHostNodes: histHostNodesByAt.get(histAt),
            historicalSignalNodes: histSignalNodesByAt.get(histAt),
            historicalSignals: histSignalsByAt.get(histAt),
            historicalProbePaths: histProbePathsByAt.get(histAt),
            historicalTopologyChange: histTopologyByAt.has(histAt),
            catchupStates,
          };
          evaluatePass(f, histAt, {
            observedAt: histAt,
            replay: true,
            suppressNotifications: true,
            cleanRetired: false,
            includeBuiltins: true,
            includeRuleFailed: false,
            skipNodeIds,
            skipInstanceKeys: histSkipInstanceKeys,
            catchupStates,
            batchScope,
          });
        }

        if (nextIndex === changes.length && reachesLiveFrontier) {
          convergedFlush = true;
          const remainingTails = new Map<string, RewindTailWindow>(
            batchTailMap,
          );
          for (const state of catchupStates) {
            for (const [key, win] of state.rewoundTailAt) {
              const cur = remainingTails.get(key);
              remainingTails.set(key, {
                minAt:
                  cur === undefined
                    ? win.minAt
                    : Math.min(cur.minAt, win.minAt),
                tailAt:
                  cur === undefined
                    ? win.tailAt
                    : Math.max(cur.tailAt, win.tailAt),
              });
            }
          }
          for (const [instanceKey, tailWindow] of remainingTails) {
            deleteTailWindow(instanceKey);
            const sep = instanceKey.indexOf("\0");
            const alertKey = instanceKey.slice(0, sep);
            const subjectKey = instanceKey.slice(sep + 1);
            const subjectNodeId = subjectKey === "" ? undefined : subjectKey;
            if (
              (subjectNodeId !== undefined && skipNodeIds.has(subjectNodeId)) ||
              skipInstanceKeys.has(instanceKey)
            ) {
              continue;
            }
            const runtimeRec = database.readAlertRuntime(alertKey, subjectKey);
            const lowerBound =
              (runtimeRec?.lastObservationAt ?? tailWindow.minAt) + 1;
            const upperBound = Math.max(tailWindow.tailAt, now);
            const existingTransitions =
              lowerBound <= upperBound
                ? database.readAlertTransitionsForInstance(
                    alertKey,
                    subjectKey,
                    lowerBound,
                    upperBound,
                  )
                : [];
            const replaySet = new Set<number>();
            for (const ev of existingTransitions) replaySet.add(ev.observedAt);
            if (tailWindow.tailAt >= lowerBound) {
              replaySet.add(tailWindow.tailAt);
            }
            if (replaySet.size > 0) {
              replayTimesForInstance({
                alertKey,
                subjectNodeId,
                replayTimes: [...replaySet].sort((a, b) => a - b),
                existingTransitions,
                consumedTransitionIds: new Set<string>(),
              });
            }
          }

          const frontierAt = trackSession
            ? Math.max(now, wallNow?.() ?? now)
            : now;
          const current = frame(frontierAt);
          const batchScope: BatchScopeContext = {
            hostMaxAt: batchHostMaxAt,
            signalMaxAt: batchSignalMaxAt,
            probeMaxAt: batchProbeMaxAt,
            hasTopologyChange: batchHasTopologyChange,
            hasLiveTrigger: sawLiveTrigger,
            isHistoricalPass: false,
            catchupStates,
          };
          const unavailableFrontierKeys = new Set<string>();
          const passExpiry = evaluatePass(current, frontierAt, {
            unavailableFrontierKeys,
            observedAt: sawLiveTrigger ? now : maxBatchObservedAt,
            replay: captureOrigins && !sawLiveTrigger,
            suppressNotifications: captureOrigins,
            skipNodeIds,
            skipInstanceKeys,
            catchupStates,
            batchScope,
          });
          recordLiveExpiry(frontierAt, passExpiry);

          if (captureOrigins) {
            for (const state of catchupStates) {
              pendingCatchupsByObserver.delete(state.observerId);
            }
            reconcileCatchupTransitions(
              catchupStates,
              unavailableFrontierKeys,
              sawLiveTrigger,
            );
          }
        } else {
          // Persist the live baseline between slices. A stalled session or
          // process restart can discard replay state without changing it.
          for (const state of catchupStates) {
            for (const [key, origin] of state.frontierOrigin) {
              state.replayRuntimes.set(
                key,
                readRuntimeForInstance(key) ?? null,
              );
              writeRuntimeForInstance(key, origin);
            }
          }
        }

        sliceCompleted = true;
        const count = endIndex - sliceStart;
        return count > 0 ? count : flushOnly ? 1 : 0;
      } finally {
        if (
          !sliceCompleted ||
          (nextIndex >= changes.length && !canFlushPendingCatchup())
        ) {
          releaseSession();
        }
      }
    }

    return {
      totalItems: changes.length,
      reachesLiveFrontier,
      remainingItems: (): number =>
        changes.length - nextIndex + Number(canFlushPendingCatchup()),
      oldestRemainingAt: (): number | undefined =>
        changes[nextIndex]?.observedAt,
      isDone: (): boolean =>
        nextIndex >= changes.length && !canFlushPendingCatchup(),
      runAllSync: (): void => {
        if (changes.length === 0 && !canFlushPendingCatchup()) {
          return;
        }
        runSliceRange(Math.max(1, changes.length));
      },
      runNextSlice: (limit: number): number => runSliceRange(limit),
      release: releaseSession,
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
          if (
            builtinId === "builtin:node-offline" &&
            now < leaseExpiryGraceUntil()
          )
            continue;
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
          now < leaseExpiryGraceUntil() ? leaseExpiryGraceUntil() : Infinity,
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
      reachesLiveFrontier = true,
      observerId?: string,
    ): void {
      createAcceptBatch(
        envelopes,
        now,
        replay,
        reachesLiveFrontier,
        observerId,
      ).runAllSync();
    },
    hasPendingCatchup(observerId: string): boolean {
      return pendingCatchupsByObserver.has(observerId);
    },
    prepareCatchup(
      envelopes: readonly ObservationEnvelope[],
      acceptedAt: number,
      reachesLiveFrontier = true,
      observerId?: string,
    ) {
      const {
        totalItems,
        reachesLiveFrontier: convergesFrontier,
        remainingItems,
        oldestRemainingAt,
        isDone,
        runNextSlice,
        release,
      } = createAcceptBatch(
        envelopes,
        acceptedAt,
        true,
        reachesLiveFrontier,
        observerId,
        true,
      );
      return {
        totalItems,
        reachesLiveFrontier: convergesFrontier,
        remainingItems,
        oldestRemainingAt,
        isDone,
        runNextSlice,
        release,
      };
    },
    activate(
      path: string,
      revision: AlertRevision | undefined,
      now: number,
    ): void {
      evictStalledCatchups(now);
      const pendingScope = collectOtherPendingScope();
      purgeRuleInstanceCache(path);
      if (revision === undefined) {
        const prefix = `${path}\0`;
        for (const state of pendingCatchupsByObserver.values()) {
          state.catchupPaths.delete(path);
          for (const key of state.frontierOrigin.keys()) {
            if (key.startsWith(prefix)) {
              state.frontierOrigin.delete(key);
              state.replayRuntimes.delete(key);
            }
          }
          for (const key of state.frontierLatestEvent.keys()) {
            if (key.startsWith(prefix)) state.frontierLatestEvent.delete(key);
          }
        }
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
          skipNodeIds: pendingScope.nodeIds,
          skipInstanceKeys: pendingScope.instanceKeys,
        });
        if (closingTransitions.length > 0) liveListener?.(closingTransitions);
        return;
      }
      const frame = observationFrame(database, now);
      if (ruleTargetsRetired(revision, frame, database)) {
        database.removeAlertDependencies(path);
        database.removeAlertRuntimesForKey(path);
        const transitions: AlertTransitionEvent[] = [];
        reconcileRuleFailedBuiltin(frame, now, undefined, false, transitions, {
          skipNodeIds: pendingScope.nodeIds,
          skipInstanceKeys: pendingScope.instanceKeys,
        });
        if (transitions.length > 0) liveListener?.(transitions);
        return;
      }
      const passExpiry = evaluatePass(frame, now, {
        observedAt: undefined,
        lifecycle: true,
        ruleFilter: (rule) => rule.path === path,
        skipNodeIds: pendingScope.nodeIds,
        skipInstanceKeys: pendingScope.instanceKeys,
      });
      recordLiveExpiry(now, passExpiry);
    },
    reconcileProbeDependents(
      now: number,
      excludePaths?: ReadonlySet<string>,
    ): void {
      const frame = observationFrame(database, now);
      evictStalledCatchups(now);
      const pendingScope = collectOtherPendingScope();
      const probeDeps = database.alertsForSignals([
        { nodeId: "*", kind: "probe", key: "*" },
      ]);
      const probeEvents = new Map<string, number>();
      for (const path of excludePaths ?? []) {
        if (!path.startsWith("probes/")) continue;
        const rule = database.readRuleAt(path, now, "probe");
        if (
          rule !== undefined &&
          database.hasProbeEvaluation(path, `revision:${rule.revisionId}`)
        ) {
          probeEvents.set(path, now);
        }
      }
      const passExpiry = evaluatePass(frame, now, {
        observedAt: undefined,
        lifecycle: true,
        probeEvents,
        ruleFilter: (rule) =>
          (rule.binding.dependencies?.probes === true ||
            probeDeps.has(rule.path)) &&
          !(excludePaths?.has(rule.path) ?? false),
        skipNodeIds: pendingScope.nodeIds,
        skipInstanceKeys: pendingScope.instanceKeys,
      });
      recordLiveExpiry(now, passExpiry);
    },
    sweep(
      now: number,
      graceEnded = false,
      expiredProbePaths: ReadonlySet<string> = new Set(),
    ): void {
      if (
        !graceEnded &&
        expiredProbePaths.size === 0 &&
        lastSweep !== undefined &&
        now - lastSweep < sweepInterval &&
        (nextExpiryAt === undefined || now < nextExpiryAt) &&
        !hasStalledCatchup(now)
      ) {
        return;
      }
      nextExpiryAt = undefined;
      evictStalledCatchups(now);
      const pendingScope = collectOtherPendingScope();
      database.transact(() => {
        const frame = observationFrame(database, now);
        const passExpiry = evaluatePass(frame, now, {
          observedAt: undefined,
          recheckPendingOffline: graceEnded,
          skipNodeIds: pendingScope.nodeIds,
          skipInstanceKeys: pendingScope.instanceKeys,
          expiredProbePaths,
        });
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
      evictStalledCatchups(now);
      const pendingScope = collectOtherPendingScope();
      database.transact(() => {
        const frame = observationFrame(database, now);
        const transitions: AlertTransitionEvent[] = [];
        reconcileRuleFailedBuiltin(frame, now, undefined, false, transitions, {
          skipNodeIds: pendingScope.nodeIds,
          skipInstanceKeys: pendingScope.instanceKeys,
        });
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

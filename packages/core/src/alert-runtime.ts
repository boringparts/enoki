import type {
  AlertState,
  AlertTransitionCause,
  AlertVerdict,
} from "./alerts.ts";
import type { ProgrammaticReading } from "./probes.ts";

/** Persisted alert debounce & attribution state for one `(alertKey, subjectNodeId)` instance. */
export type AlertRuntime = {
  confirmed?: {
    revisionId: number;
    verdict: AlertVerdict;
    confirmedAt: number;
  };
  latest: AlertVerdict | { state: "failed"; errorCode: string; error: string };
  pendingState?: AlertState;
  pendingCount: number;
  activeSince?: number;
  lastObservationAt?: number;
  inputProgress?: Record<string, number>;
  inputsStale?: boolean;
  lastEvaluatedAt: number;
};

/** Single evaluation attempt returned by the custom sandbox runner or builtin evaluator. */
export type AlertEvaluationResult =
  | { status: "evaluated"; verdict: AlertVerdict }
  | { status: "failed"; errorCode: string; error: string };

/** Confirmed alert state transition planned by the pure runtime state machine. */
export type AlertTransitionPlan = {
  fromState: AlertState;
  toState: AlertState;
  before: AlertVerdict;
  after: AlertVerdict;
  previousRevisionId: number;
  revisionId: number;
  cause: AlertTransitionCause;
  reading?: ProgrammaticReading;
  /** First confirmation timestamp of the active incident; retained on recovery to close threads cleanly. */
  activeSince?: number;
};

export type AdvanceAlertRuntimeInput = {
  previous: AlertRuntime | undefined;
  revisionId: number;
  /** Consecutive evaluations required before confirming a state change; must be >= 1. */
  debounce: number;
  result: AlertEvaluationResult;
  now: number;
  observedAt?: number | undefined;
  replay?: boolean | undefined;
  /** Custom alerts explicitly qualify the input before advancing their streak. */
  advanceDebounce?: boolean | undefined;
  staleInput?: boolean | undefined;
  /** Evaluates the prior confirmed revision against the same input frame for cause attribution. */
  evaluatePriorRevision?: (
    revisionId: number,
  ) => AlertEvaluationResult | undefined;
};

function verdictReading(
  verdict: AlertVerdict,
): ProgrammaticReading | undefined {
  return verdict.state === "warning" || verdict.state === "critical"
    ? verdict.reading
    : undefined;
}

function isActiveAlertState(
  state: AlertState,
): state is "warning" | "critical" {
  return state === "warning" || state === "critical";
}

function isRecoveryState(state: AlertState): state is "ok" | "not_applicable" {
  return state === "ok" || state === "not_applicable";
}

function resolveTransitionCause(
  previousRevisionId: number,
  previousState: AlertState,
  revisionId: number,
  nextState: AlertState,
  evaluatePriorRevision?: (
    revisionId: number,
  ) => AlertEvaluationResult | undefined,
): AlertTransitionCause {
  if (previousRevisionId === revisionId) return "realityChange";
  const priorResult = evaluatePriorRevision?.(previousRevisionId);
  if (priorResult === undefined) return "realityChange";
  if (priorResult.status === "failed") return "both";
  if (priorResult.verdict.state === nextState) return "realityChange";
  return priorResult.verdict.state === previousState
    ? "standardChange"
    : "both";
}

/**
 * Pure debounce, `activeSince` lifecycle, and cause attribution state machine for custom and builtin alerts.
 *
 * Execution failures interrupt pending confirmation streaks and mark `latest` as `failed`, while preserving
 * any previously confirmed verdict and `activeSince` timestamp so transient script faults never drop incidents.
 */
export function advanceAlertRuntime({
  previous,
  revisionId,
  debounce,
  result,
  now,
  observedAt,
  replay = false,
  advanceDebounce,
  staleInput = false,
  evaluatePriorRevision,
}: AdvanceAlertRuntimeInput): {
  runtime: AlertRuntime;
  transition?: AlertTransitionPlan;
} {
  const effectiveDebounce =
    Number.isInteger(debounce) && debounce > 0 ? debounce : 1;
  const lastObservationAt =
    observedAt === undefined
      ? previous?.lastObservationAt
      : Math.max(previous?.lastObservationAt ?? observedAt, observedAt);

  if (result.status === "failed") {
    const runtime: AlertRuntime = {
      ...(previous?.confirmed === undefined
        ? {}
        : { confirmed: previous.confirmed }),
      latest: {
        state: "failed",
        errorCode: result.errorCode,
        error: result.error,
      },
      pendingCount: 0,
      ...(previous?.activeSince === undefined
        ? {}
        : { activeSince: previous.activeSince }),
      ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
      lastEvaluatedAt: now,
    };
    return { runtime };
  }

  const { verdict } = result;
  const nextConfirmed = { revisionId, verdict, confirmedAt: now };

  if (previous === undefined || previous.confirmed === undefined) {
    if (isActiveAlertState(verdict.state)) {
      if (effectiveDebounce <= 1 && advanceDebounce !== false) {
        const baseline: AlertVerdict = { state: "unknown" };
        const reading = verdictReading(verdict);
        const runtime: AlertRuntime = {
          confirmed: nextConfirmed,
          latest: verdict,
          pendingCount: 0,
          activeSince: now,
          ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
          lastEvaluatedAt: now,
        };
        return {
          runtime,
          transition: {
            fromState: "unknown",
            toState: verdict.state,
            before: baseline,
            after: verdict,
            previousRevisionId: revisionId,
            revisionId,
            cause: "realityChange",
            ...(reading === undefined ? {} : { reading }),
            activeSince: now,
          },
        };
      }
      const runtime: AlertRuntime = {
        confirmed: {
          revisionId,
          verdict: { state: "unknown" },
          confirmedAt: now,
        },
        latest: verdict,
        ...(advanceDebounce === false ? {} : { pendingState: verdict.state }),
        pendingCount: advanceDebounce === false ? 0 : 1,
        ...(previous?.activeSince === undefined
          ? {}
          : { activeSince: previous.activeSince }),
        ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
        lastEvaluatedAt: now,
      };
      return { runtime };
    }

    const runtime: AlertRuntime = {
      confirmed: nextConfirmed,
      latest: verdict,
      pendingCount: 0,
      ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
      lastEvaluatedAt: now,
    };
    return { runtime };
  }

  const prior = previous.confirmed;
  const late =
    observedAt !== undefined &&
    previous.lastObservationAt !== undefined &&
    observedAt < previous.lastObservationAt;
  const runtime: AlertRuntime = {
    confirmed: prior,
    latest: verdict,
    ...(previous.pendingState === undefined
      ? {}
      : { pendingState: previous.pendingState }),
    pendingCount: previous.pendingCount,
    ...(previous.activeSince === undefined
      ? {}
      : { activeSince: previous.activeSince }),
    ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
    lastEvaluatedAt: now,
  };

  const strictlyNewerObservation =
    observedAt !== undefined &&
    (previous.lastObservationAt === undefined ||
      observedAt > previous.lastObservationAt);
  const allowAdvance = !late && (!replay || strictlyNewerObservation);

  if (verdict.state === "unknown" && staleInput) {
    delete runtime.pendingState;
    runtime.pendingCount = 0;
    return { runtime };
  }

  if (
    advanceDebounce ??
    (allowAdvance || verdict.state !== previous.latest.state)
  ) {
    if (prior.verdict.state === verdict.state) {
      runtime.confirmed = nextConfirmed;
      delete runtime.pendingState;
      runtime.pendingCount = 0;
      return { runtime };
    }

    const nextPendingCount =
      previous.pendingState === verdict.state ? previous.pendingCount + 1 : 1;
    if (nextPendingCount < effectiveDebounce) {
      runtime.pendingState = verdict.state;
      runtime.pendingCount = nextPendingCount;
      return { runtime };
    }

    const prevActiveSince = previous.activeSince;
    const enteringActive = isActiveAlertState(verdict.state);
    const recovering = isRecoveryState(verdict.state);
    const nextActiveSince = enteringActive
      ? (prevActiveSince ?? now)
      : recovering
        ? undefined
        : prevActiveSince;
    const eventActiveSince = enteringActive ? nextActiveSince : prevActiveSince;
    const emitTransition = enteringActive || prevActiveSince !== undefined;
    const reading = verdictReading(verdict);

    runtime.confirmed = nextConfirmed;
    delete runtime.pendingState;
    runtime.pendingCount = 0;
    if (nextActiveSince === undefined) {
      delete runtime.activeSince;
    } else {
      runtime.activeSince = nextActiveSince;
    }

    if (!emitTransition) {
      return { runtime };
    }

    const cause = resolveTransitionCause(
      prior.revisionId,
      prior.verdict.state,
      revisionId,
      verdict.state,
      evaluatePriorRevision,
    );

    return {
      runtime,
      transition: {
        fromState: prior.verdict.state,
        toState: verdict.state,
        before: prior.verdict,
        after: verdict,
        previousRevisionId: prior.revisionId,
        revisionId,
        cause,
        ...(reading === undefined ? {} : { reading }),
        ...(eventActiveSince === undefined
          ? {}
          : { activeSince: eventActiveSince }),
      },
    };
  }

  return { runtime };
}

/** Returns the confirmed alert state at or before `at`, if established. */
export function confirmedAlertVerdict(
  runtime: AlertRuntime | undefined,
  at: number,
):
  | {
      verdict: AlertVerdict;
      revisionId: number;
      confirmedAt: number;
      activeSince?: number;
    }
  | undefined {
  const confirmed = runtime?.confirmed;
  if (confirmed === undefined || confirmed.confirmedAt > at) return undefined;
  return {
    verdict: confirmed.verdict,
    revisionId: confirmed.revisionId,
    confirmedAt: confirmed.confirmedAt,
    ...(runtime?.activeSince === undefined
      ? {}
      : { activeSince: runtime.activeSince }),
  };
}

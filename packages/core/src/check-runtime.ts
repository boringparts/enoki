import type { CheckVerdict, TransitionEvent } from "./checks.ts";

/** Persisted check state after one background evaluation attempt. */
export type CheckRuntime = {
  stable?: { revisionId: number; verdict: CheckVerdict; confirmedAt?: number };
  latest: CheckVerdict | { state: "failed"; detail: string };
  needsRefresh?: true;
  pendingCount: number;
  lastObservationAt?: number;
  targetId?: string;
  incidentOpen: boolean;
};

/** One background check attempt before it is written to the evaluation log. */
export type CheckEvaluationResult =
  | { status: "evaluated"; verdict: CheckVerdict }
  | { status: "failed"; error: string };

/** A confirmed state change as planned by the pure runtime. */
export type CheckTransitionPlan = {
  before: CheckVerdict;
  after: CheckVerdict;
  previousRevisionId: number;
  revisionId: number;
  transitionCause: TransitionEvent["transitionCause"];
  notification?: "alert" | "recovery";
};

export type AdvanceCheckRuntimeInput = {
  previous: CheckRuntime | undefined;
  revisionId: number;
  /** Consecutive evaluations required before a pending state becomes stable. */
  debounce: number;
  result: CheckEvaluationResult;
  /** Time of this evaluation attempt; becomes the confirmation stamp of a new stable verdict. */
  now: number;
  /** Observation time of the triggering data, when the attempt has one. */
  observedAt?: number;
  /** A buffered observation updates history without advancing live debounce. */
  replay?: boolean;
  targetId?: string;
  /**
   * Evaluates the previously stable revision against the same observation frame.
   * Called only when a confirmed transition must distinguish changed data from a changed standard.
   */
  evaluatePriorRevision?: (
    revisionId: number,
  ) => CheckEvaluationResult | undefined;
};

/**
 * Advances check debounce and transition attribution without I/O.
 *
 * A failed attempt interrupts a pending series and records the failure as `latest`,
 * but never changes `stable`, advances `pendingCount`, or closes an incident.
 */
export function advanceCheckRuntime({
  previous,
  revisionId,
  debounce,
  result,
  now,
  observedAt,
  replay = false,
  targetId,
  evaluatePriorRevision,
}: AdvanceCheckRuntimeInput): {
  runtime: CheckRuntime;
  transition?: CheckTransitionPlan;
} {
  const lastObservationAt =
    observedAt === undefined
      ? (previous?.lastObservationAt ??
        (previous === undefined ? now : undefined))
      : Math.max(previous?.lastObservationAt ?? observedAt, observedAt);

  if (result.status === "failed") {
    // Keep the last confirmed verdict and any open incident; only the latest view becomes failed.
    const runtime: CheckRuntime = {
      ...(previous ?? { incidentOpen: false }),
      latest: { state: "failed", detail: result.error },
      pendingCount: 0,
      ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
      ...(targetId === undefined ? {} : { targetId }),
    };
    delete runtime.needsRefresh;
    if (targetId === undefined) delete runtime.targetId;
    return { runtime };
  }

  const { verdict } = result;
  const stable = { revisionId, verdict, confirmedAt: now };
  if (previous === undefined || previous.stable === undefined) {
    const runtime: CheckRuntime = {
      stable,
      latest: verdict,
      pendingCount: 0,
      ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
      ...(targetId === undefined ? {} : { targetId }),
      incidentOpen: previous?.incidentOpen ?? false,
    };
    return { runtime };
  }

  const runtime: CheckRuntime = { ...previous, latest: verdict };
  delete runtime.needsRefresh;
  if (targetId === undefined) delete runtime.targetId;
  else runtime.targetId = targetId;
  const late =
    observedAt !== undefined &&
    previous.lastObservationAt !== undefined &&
    observedAt < previous.lastObservationAt;
  if (lastObservationAt !== undefined)
    runtime.lastObservationAt = lastObservationAt;

  if ((!late && !replay) || verdict.state !== previous.latest.state) {
    if (previous.stable.verdict.state === verdict.state) {
      runtime.stable = stable;
      runtime.pendingCount = 0;
      return { runtime };
    }

    runtime.pendingCount =
      verdict.state === previous.latest.state ? previous.pendingCount + 1 : 1;
    if (runtime.pendingCount < debounce) return { runtime };

    const prior = previous.stable;
    let transitionCause: TransitionEvent["transitionCause"] = "realityChange";
    if (prior.revisionId !== revisionId) {
      const priorResult = evaluatePriorRevision?.(prior.revisionId);
      if (priorResult?.status === "failed") {
        transitionCause = "both";
      } else if (
        priorResult?.status === "evaluated" &&
        priorResult.verdict.state !== verdict.state
      ) {
        transitionCause =
          priorResult.verdict.state === prior.verdict.state
            ? "standardChange"
            : "both";
      }
    }
    const failed = verdict.state === "down" || verdict.state === "degraded";
    const notification = failed
      ? "alert"
      : verdict.state === "up" && previous.incidentOpen
        ? "recovery"
        : undefined;
    const transition: CheckTransitionPlan = {
      before: prior.verdict,
      after: verdict,
      previousRevisionId: prior.revisionId,
      revisionId,
      transitionCause,
      ...(notification === undefined ? {} : { notification }),
    };
    runtime.stable = stable;
    runtime.pendingCount = 0;
    if (notification !== undefined)
      runtime.incidentOpen = notification === "alert";
    return { runtime, transition };
  }

  return { runtime };
}

/** Returns the verdict confirmed by `stable` at or before `at`, if any. */
export function confirmedRuntimeVerdict(
  runtime: CheckRuntime | undefined,
  at: number,
):
  | { verdict: CheckVerdict; revisionId: number; confirmedAt: number }
  | undefined {
  const stable = runtime?.stable;
  if (stable === undefined) return undefined;
  const confirmedAt = stable.confirmedAt ?? runtime?.lastObservationAt;
  if (confirmedAt === undefined || confirmedAt > at) return undefined;
  return {
    verdict: stable.verdict,
    revisionId: stable.revisionId,
    confirmedAt,
  };
}

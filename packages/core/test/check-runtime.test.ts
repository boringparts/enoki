import assert from "node:assert/strict";
import { it } from "node:test";

import {
  advanceCheckRuntime,
  confirmedRuntimeVerdict,
  type CheckEvaluationResult,
  type CheckRuntime,
  type CheckVerdict,
} from "@enoki/core";

const defaultSeed = 0x0c0ffee2;
const revisionIds = [11, 22, 33] as const;
const states = ["up", "degraded", "down", "unknown"] as const;

function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<T>(random: () => number, values: readonly T[]): T {
  return values[Math.floor(random() * values.length)]!;
}

function verdictFor(
  revisionId: number,
  reality: number,
  detail: string,
): CheckVerdict {
  const revisionIndex = revisionIds.indexOf(
    revisionId as (typeof revisionIds)[number],
  );
  const state =
    states[(revisionIndex + Math.floor(reality * 4)) % states.length]!;
  return { state, detail: `${detail}:${state}` };
}

type Step = {
  now: number;
  revisionId: number;
  debounce: number;
  result: CheckEvaluationResult;
  observedAt?: number;
  replay: boolean;
  targetId?: string;
  refresh: boolean;
  evaluateRevision: (revisionId: number) => CheckEvaluationResult | undefined;
};

type OraclePending = { state: CheckVerdict["state"]; count: number };
type OracleRuntime = {
  stable?: { revisionId: number; verdict: CheckVerdict; confirmedAt?: number };
  latest: CheckVerdict | { state: "failed"; detail: string };
  pending?: OraclePending;
  lastObservationAt?: number;
  targetId?: string;
  incidentOpen: boolean;
};

type ModelTransition = {
  before: CheckVerdict;
  after: CheckVerdict;
  previousRevisionId: number;
  revisionId: number;
  transitionCause: "realityChange" | "standardChange" | "both";
  notification?: "alert" | "recovery";
};

function generateSteps(seed: number): Step[] {
  const random = createRandom(seed);
  const debounceByRevision = new Map(
    revisionIds.map((revisionId) => [revisionId, 1 + Math.floor(random() * 4)]),
  );
  const stepCount = 12 + Math.floor(random() * 36);
  const missingRevisionId = pick(random, revisionIds);
  const failingRevisionId = pick(random, revisionIds);
  let now = 1_000;
  let revisionId = pick(random, revisionIds);
  const steps: Step[] = [];
  for (let index = 0; index < stepCount; index++) {
    now += 1 + Math.floor(random() * 100);
    if (random() < 0.2) revisionId = pick(random, revisionIds);
    const reality = random();
    const detail = `step${index}`;
    const result: CheckEvaluationResult =
      random() < 0.12
        ? { status: "failed", error: `boom-${index}` }
        : {
            status: "evaluated",
            verdict: verdictFor(revisionId, reality, detail),
          };
    const observedBack = Math.floor(random() * 500);
    const observedAt = random() < 0.7 ? now - observedBack : undefined;
    steps.push({
      now,
      revisionId,
      debounce: debounceByRevision.get(revisionId)!,
      result,
      ...(observedAt === undefined ? {} : { observedAt }),
      replay: random() < 0.12,
      ...(random() < 0.5
        ? {}
        : { targetId: `n${1 + Math.floor(random() * 3)}` }),
      refresh: random() < 0.2,
      evaluateRevision: (priorRevisionId) => {
        if (priorRevisionId === missingRevisionId) return undefined;
        if (priorRevisionId === failingRevisionId)
          return { status: "failed", error: "prior revision failed" };
        return {
          status: "evaluated",
          verdict: verdictFor(priorRevisionId, reality, detail),
        };
      },
    });
  }
  return steps;
}

function transitionCause(
  previous: NonNullable<OracleRuntime["stable"]>,
  step: Step,
  next: CheckVerdict,
): ModelTransition["transitionCause"] {
  if (previous.revisionId === step.revisionId) return "realityChange";
  const prior = step.evaluateRevision(previous.revisionId);
  if (prior === undefined) return "realityChange";
  if (prior.status === "failed") return "both";
  if (prior.verdict.state === next.state) return "realityChange";
  return prior.verdict.state === previous.verdict.state
    ? "standardChange"
    : "both";
}

function oracleAdvance(
  previous: OracleRuntime | undefined,
  step: Step,
): { runtime: OracleRuntime; transition?: ModelTransition; advanced: boolean } {
  const lastObservationAt =
    step.observedAt === undefined
      ? (previous?.lastObservationAt ??
        (previous === undefined ? step.now : undefined))
      : Math.max(
          previous?.lastObservationAt ?? step.observedAt,
          step.observedAt,
        );
  const incidentOpen = previous?.incidentOpen ?? false;

  if (step.result.status === "failed") {
    return {
      runtime: {
        ...(previous?.stable === undefined ? {} : { stable: previous.stable }),
        latest: { state: "failed", detail: step.result.error },
        ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
        ...(step.targetId === undefined ? {} : { targetId: step.targetId }),
        incidentOpen,
      },
      advanced: false,
    };
  }

  const verdict = step.result.verdict;
  if (previous === undefined || previous.stable === undefined) {
    return {
      runtime: {
        stable: {
          revisionId: step.revisionId,
          verdict,
          confirmedAt: step.now,
        },
        latest: verdict,
        ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
        ...(step.targetId === undefined ? {} : { targetId: step.targetId }),
        incidentOpen,
      },
      advanced: true,
    };
  }

  const late =
    step.observedAt !== undefined &&
    previous.lastObservationAt !== undefined &&
    step.observedAt < previous.lastObservationAt;
  const advanced =
    (!late && !step.replay) || verdict.state !== previous.latest.state;
  let stable = previous.stable;
  let pending = previous.pending;
  let transition: ModelTransition | undefined;
  if (advanced) {
    if (stable.verdict.state === verdict.state) {
      stable = {
        revisionId: step.revisionId,
        verdict,
        confirmedAt: step.now,
      };
      pending = undefined;
    } else {
      const count = pending?.state === verdict.state ? pending.count + 1 : 1;
      if (count >= step.debounce) {
        const notification =
          verdict.state === "down" || verdict.state === "degraded"
            ? "alert"
            : verdict.state === "up" && previous.incidentOpen
              ? "recovery"
              : undefined;
        transition = {
          before: stable.verdict,
          after: verdict,
          previousRevisionId: stable.revisionId,
          revisionId: step.revisionId,
          transitionCause: transitionCause(stable, step, verdict),
          ...(notification === undefined ? {} : { notification }),
        };
        stable = {
          revisionId: step.revisionId,
          verdict,
          confirmedAt: step.now,
        };
        pending = undefined;
        if (notification !== undefined)
          return {
            runtime: {
              stable,
              latest: verdict,
              ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
              ...(step.targetId === undefined
                ? {}
                : { targetId: step.targetId }),
              incidentOpen: notification === "alert",
            },
            transition,
            advanced,
          };
      } else {
        pending = { state: verdict.state, count };
      }
    }
  }
  return {
    runtime: {
      stable,
      latest: verdict,
      ...(pending === undefined ? {} : { pending }),
      ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
      ...(step.targetId === undefined ? {} : { targetId: step.targetId }),
      incidentOpen,
    },
    ...(transition === undefined ? {} : { transition }),
    advanced,
  };
}

function assertRuntime(
  actual: CheckRuntime,
  expected: OracleRuntime,
  message: string,
): void {
  assert.deepEqual(actual.stable, expected.stable, message);
  assert.deepEqual(actual.latest, expected.latest, message);
  assert.equal(actual.pendingCount, expected.pending?.count ?? 0, message);
  assert.equal(actual.lastObservationAt, expected.lastObservationAt, message);
  assert.equal(actual.targetId, expected.targetId, message);
  assert.equal(actual.incidentOpen, expected.incidentOpen, message);
  assert.equal(actual.needsRefresh, undefined, message);
}

void it("satisfies the debounce, failure-isolation, incident, and attribution contract across randomized evaluations", () => {
  for (let caseIndex = 0; caseIndex < 80; caseIndex++) {
    const seed = defaultSeed + caseIndex;
    try {
      const steps = generateSteps(seed);
      let actual: CheckRuntime | undefined;
      let model: OracleRuntime | undefined;
      for (const [index, step] of steps.entries()) {
        const previousForCall =
          actual !== undefined && step.refresh
            ? { ...actual, needsRefresh: true as const }
            : actual;
        let priorRevisionCalls = 0;
        const actualResult = advanceCheckRuntime({
          previous: previousForCall,
          revisionId: step.revisionId,
          debounce: step.debounce,
          result: step.result,
          now: step.now,
          ...(step.observedAt === undefined
            ? {}
            : { observedAt: step.observedAt }),
          ...(step.replay ? { replay: true } : {}),
          ...(step.targetId === undefined ? {} : { targetId: step.targetId }),
          evaluatePriorRevision: (revisionId) => {
            priorRevisionCalls++;
            return step.evaluateRevision(revisionId);
          },
        });
        const expected = oracleAdvance(model, step);
        const message = `seed=${seed} step=${index}`;
        assertRuntime(actualResult.runtime, expected.runtime, message);
        assert.deepEqual(actualResult.transition, expected.transition, message);
        assert.equal(
          priorRevisionCalls,
          actualResult.transition !== undefined &&
            actualResult.transition.previousRevisionId !== step.revisionId
            ? 1
            : 0,
          `${message}: prior revision runs only for attribution`,
        );

        if (step.result.status === "failed") {
          assert.deepEqual(
            actualResult.runtime.stable,
            actual?.stable,
            message,
          );
          assert.equal(actualResult.runtime.pendingCount, 0, message);
          assert.equal(actualResult.runtime.latest.state, "failed", message);
          assert.equal(
            actualResult.runtime.incidentOpen,
            actual?.incidentOpen ?? false,
            message,
          );
          assert.equal(actualResult.transition, undefined, message);
        }

        if (actualResult.transition !== undefined) {
          assert.notEqual(
            actualResult.transition.before.state,
            actualResult.transition.after.state,
            message,
          );
          assert.deepEqual(
            actualResult.transition.before,
            actual?.stable?.verdict,
            message,
          );
          if (step.result.status === "evaluated")
            assert.deepEqual(
              actualResult.transition.after,
              step.result.verdict,
              message,
            );
          assert.equal(
            actualResult.runtime.stable?.revisionId,
            step.revisionId,
            message,
          );
          assert.equal(actualResult.runtime.pendingCount, 0, message);
          if (actual?.stable !== undefined)
            assert.equal(
              actualResult.transition.transitionCause,
              transitionCause(
                actual.stable,
                step,
                actualResult.transition.after,
              ),
              message,
            );
          if (actualResult.transition.notification === "alert")
            assert.equal(actualResult.runtime.incidentOpen, true, message);
          if (actualResult.transition.notification === "recovery")
            assert.equal(actualResult.runtime.incidentOpen, false, message);
        } else if (
          step.result.status === "evaluated" &&
          actual?.stable !== undefined
        ) {
          if (expected.advanced) {
            if (step.result.verdict.state === actual.stable.verdict.state) {
              assert.equal(actualResult.runtime.pendingCount, 0, message);
            } else {
              assert.ok(
                actualResult.runtime.pendingCount > 0 &&
                  actualResult.runtime.pendingCount < step.debounce,
                `${message}: pending run must be below the current debounce`,
              );
            }
          } else {
            assert.equal(
              actualResult.runtime.pendingCount,
              actual.pendingCount,
              message,
            );
          }
        }
        actual = actualResult.runtime;
        model = expected.runtime;
      }
    } catch (error) {
      throw new Error(
        `check runtime property failed (seed=0x${seed.toString(16)})`,
        { cause: error },
      );
    }
  }
});

void it("interrupts pending debounce on failure without advancing the valid confirmation", () => {
  const up: CheckVerdict = { state: "up", detail: "ok" };
  const down: CheckVerdict = { state: "down", detail: "down" };
  const run = (
    previous: CheckRuntime | undefined,
    result: CheckEvaluationResult,
    now: number,
  ) =>
    advanceCheckRuntime({
      previous,
      revisionId: 1,
      debounce: 2,
      result,
      now,
    });

  const initial = run(undefined, { status: "evaluated", verdict: up }, 10);
  assert.equal(initial.runtime.stable?.confirmedAt, 10);

  const pending = run(
    initial.runtime,
    { status: "evaluated", verdict: down },
    20,
  );
  assert.equal(pending.transition, undefined);
  assert.equal(pending.runtime.pendingCount, 1);

  const failed = run(pending.runtime, { status: "failed", error: "boom" }, 30);
  assert.equal(failed.transition, undefined);
  assert.deepEqual(failed.runtime.stable, initial.runtime.stable);
  assert.equal(failed.runtime.pendingCount, 0);
  assert.deepEqual(failed.runtime.latest, {
    state: "failed",
    detail: "boom",
  });

  const restarted = run(
    failed.runtime,
    { status: "evaluated", verdict: down },
    40,
  );
  assert.equal(restarted.transition, undefined);
  assert.equal(restarted.runtime.pendingCount, 1);

  const confirmed = run(
    restarted.runtime,
    { status: "evaluated", verdict: down },
    50,
  );
  assert.equal(confirmed.transition?.after.state, "down");
  assert.equal(confirmed.runtime.stable?.confirmedAt, 50);
  assert.equal(confirmed.transition?.notification, "alert");
});

void it("clears needsRefresh on evaluated and failed attempts", () => {
  const up: CheckVerdict = { state: "up", detail: "ok" };
  const stale: CheckRuntime = {
    stable: { revisionId: 1, verdict: up, confirmedAt: 10 },
    latest: up,
    pendingCount: 1,
    needsRefresh: true,
    lastObservationAt: 10,
    incidentOpen: false,
  };
  const evaluated = advanceCheckRuntime({
    previous: stale,
    revisionId: 1,
    debounce: 3,
    result: { status: "evaluated", verdict: up },
    now: 20,
  });
  assert.equal(evaluated.runtime.needsRefresh, undefined);
  assert.equal(evaluated.runtime.pendingCount, 0);

  const failed = advanceCheckRuntime({
    previous: stale,
    revisionId: 1,
    debounce: 3,
    result: { status: "failed", error: "boom" },
    now: 20,
  });
  assert.equal(failed.runtime.needsRefresh, undefined);
  assert.equal(failed.runtime.pendingCount, 0);
  assert.deepEqual(failed.runtime.stable, stale.stable);
});

void it("honors debounce changes when revisions switch mid-pending", () => {
  const up: CheckVerdict = { state: "up", detail: "ok" };
  const down: CheckVerdict = { state: "down", detail: "down" };
  const run = (
    previous: CheckRuntime,
    revisionId: number,
    debounce: number,
    verdict: CheckVerdict,
    now: number,
  ) =>
    advanceCheckRuntime({
      previous,
      revisionId,
      debounce,
      result: { status: "evaluated", verdict },
      now,
    });
  const initial = advanceCheckRuntime({
    previous: undefined,
    revisionId: 1,
    debounce: 3,
    result: { status: "evaluated", verdict: up },
    now: 10,
  }).runtime;

  // Revision 1 presses down once; revision 2 increases debounce to 4 mid-pending.
  const first = run(initial, 1, 3, down, 20);
  assert.equal(first.runtime.pendingCount, 1);
  const second = run(first.runtime, 2, 4, down, 30);
  assert.equal(second.transition, undefined);
  assert.equal(second.runtime.pendingCount, 2);
  const third = run(second.runtime, 2, 4, down, 40);
  assert.equal(third.transition, undefined);
  assert.equal(third.runtime.pendingCount, 3);
  const fourth = run(third.runtime, 2, 4, down, 50);
  assert.equal(fourth.transition?.after.state, "down");
  assert.equal(fourth.runtime.pendingCount, 0);

  // Revision 3 lowers debounce to 1 mid-pending, so the next confirmation is immediate.
  const pendingUp = run(fourth.runtime, 2, 4, up, 60);
  assert.equal(pendingUp.transition, undefined);
  assert.equal(pendingUp.runtime.pendingCount, 1);
  const lowered = run(pendingUp.runtime, 3, 1, up, 70);
  assert.equal(lowered.transition?.after.state, "up");
  assert.equal(lowered.runtime.pendingCount, 0);
});

void it("attributes standard changes, data changes, and both from the previous revision's verdict", () => {
  const up: CheckVerdict = { state: "up", detail: "ok" };
  const down: CheckVerdict = { state: "down", detail: "down" };
  const degraded: CheckVerdict = { state: "degraded", detail: "degraded" };
  const initial = advanceCheckRuntime({
    previous: undefined,
    revisionId: 1,
    debounce: 1,
    result: { status: "evaluated", verdict: up },
    now: 10,
  }).runtime;

  const transition = (
    evaluatePriorRevision: (
      revisionId: number,
    ) => CheckEvaluationResult | undefined,
  ) =>
    advanceCheckRuntime({
      previous: initial,
      revisionId: 2,
      debounce: 1,
      result: { status: "evaluated", verdict: down },
      now: 20,
      evaluatePriorRevision,
    }).transition;

  assert.equal(
    transition(() => ({
      status: "evaluated",
      verdict: { state: "up", detail: "still up" },
    }))?.transitionCause,
    "standardChange",
  );
  assert.equal(
    transition(() => ({
      status: "evaluated",
      verdict: { state: "down", detail: "new data explains down" },
    }))?.transitionCause,
    "realityChange",
  );
  assert.equal(
    transition(() => ({
      status: "evaluated",
      verdict: degraded,
    }))?.transitionCause,
    "both",
  );
  assert.equal(
    transition(() => ({ status: "failed", error: "old revision broke" }))
      ?.transitionCause,
    "both",
  );
  assert.equal(transition(() => undefined)?.transitionCause, "realityChange");
});

void it("reports the confirmed verdict at or before a query time", () => {
  assert.equal(confirmedRuntimeVerdict(undefined, 100), undefined);
  const runtime: CheckRuntime = {
    stable: {
      revisionId: 7,
      verdict: { state: "up", detail: "ok" },
      confirmedAt: 50,
    },
    latest: { state: "failed", detail: "boom" },
    pendingCount: 0,
    incidentOpen: false,
  };
  assert.deepEqual(confirmedRuntimeVerdict(runtime, 49), undefined);
  assert.deepEqual(confirmedRuntimeVerdict(runtime, 50), {
    verdict: { state: "up", detail: "ok" },
    revisionId: 7,
    confirmedAt: 50,
  });
  assert.equal(
    confirmedRuntimeVerdict(
      {
        stable: { revisionId: 3, verdict: { state: "down", detail: "x" } },
        latest: { state: "down", detail: "x" },
        pendingCount: 0,
        lastObservationAt: 20,
        incidentOpen: true,
      },
      19,
    ),
    undefined,
  );
  assert.deepEqual(
    confirmedRuntimeVerdict(
      {
        stable: { revisionId: 3, verdict: { state: "down", detail: "x" } },
        latest: { state: "down", detail: "x" },
        pendingCount: 0,
        lastObservationAt: 20,
        incidentOpen: true,
      },
      20,
    ),
    {
      verdict: { state: "down", detail: "x" },
      revisionId: 3,
      confirmedAt: 20,
    },
  );
});

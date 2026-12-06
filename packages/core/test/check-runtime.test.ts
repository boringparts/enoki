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
  result: CheckEvaluationResult;
  observedAt?: number;
  replay: boolean;
  targetId?: string;
  evaluateRevision: (revisionId: number) => CheckEvaluationResult | undefined;
};

type ModelRuntime = {
  stable?: { revisionId: number; verdict: CheckVerdict; confirmedAt?: number };
  latest: CheckVerdict | { state: "failed"; detail: string };
  pendingCount: number;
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

function generateSteps(seed: number): { steps: Step[]; debounce: number } {
  const random = createRandom(seed);
  const debounce = 1 + Math.floor(random() * 4);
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
      result,
      ...(observedAt === undefined ? {} : { observedAt }),
      replay: random() < 0.12,
      ...(random() < 0.5
        ? {}
        : { targetId: `n${1 + Math.floor(random() * 3)}` }),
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
  return { steps, debounce };
}

function naiveAdvance(
  previous: ModelRuntime | undefined,
  step: Step,
  debounce: number,
): { runtime: ModelRuntime; transition?: ModelTransition } {
  const lastObservationAt =
    step.observedAt === undefined
      ? (previous?.lastObservationAt ??
        (previous === undefined ? step.now : undefined))
      : Math.max(
          previous?.lastObservationAt ?? step.observedAt,
          step.observedAt,
        );

  if (step.result.status === "failed") {
    const runtime: ModelRuntime = {
      ...(previous ?? { incidentOpen: false }),
      latest: { state: "failed", detail: step.result.error },
      pendingCount: 0,
      ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
      ...(step.targetId === undefined ? {} : { targetId: step.targetId }),
    };
    if (step.targetId === undefined) delete runtime.targetId;
    return { runtime };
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
        pendingCount: 0,
        ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
        ...(step.targetId === undefined ? {} : { targetId: step.targetId }),
        incidentOpen: previous?.incidentOpen ?? false,
      },
    };
  }

  const runtime: ModelRuntime = {
    ...previous,
    latest: verdict,
    ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
    ...(step.targetId === undefined ? {} : { targetId: step.targetId }),
  };
  if (step.targetId === undefined) delete runtime.targetId;

  const late =
    step.observedAt !== undefined &&
    previous.lastObservationAt !== undefined &&
    step.observedAt < previous.lastObservationAt;
  if (!((!late && !step.replay) || verdict.state !== previous.latest.state)) {
    return { runtime };
  }
  if (previous.stable.verdict.state === verdict.state) {
    runtime.stable = {
      revisionId: step.revisionId,
      verdict,
      confirmedAt: step.now,
    };
    runtime.pendingCount = 0;
    return { runtime };
  }

  runtime.pendingCount =
    verdict.state === previous.latest.state ? previous.pendingCount + 1 : 1;
  if (runtime.pendingCount < debounce) return { runtime };

  const prior = previous.stable;
  let transitionCause: ModelTransition["transitionCause"] = "realityChange";
  if (prior.revisionId !== step.revisionId) {
    const priorResult = step.evaluateRevision(prior.revisionId);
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
  runtime.stable = {
    revisionId: step.revisionId,
    verdict,
    confirmedAt: step.now,
  };
  runtime.pendingCount = 0;
  if (notification !== undefined)
    runtime.incidentOpen = notification === "alert";
  return {
    runtime,
    transition: {
      before: prior.verdict,
      after: verdict,
      previousRevisionId: prior.revisionId,
      revisionId: step.revisionId,
      transitionCause,
      ...(notification === undefined ? {} : { notification }),
    },
  };
}

void it("matches the naive debounce and attribution model across randomized evaluations and revision switches", () => {
  for (let caseIndex = 0; caseIndex < 80; caseIndex++) {
    const seed = defaultSeed + caseIndex;
    try {
      const { steps, debounce } = generateSteps(seed);
      let actual: CheckRuntime | undefined;
      let model: ModelRuntime | undefined;
      for (const [index, step] of steps.entries()) {
        let priorRevisionCalls = 0;
        const actualResult = advanceCheckRuntime({
          previous: actual,
          revisionId: step.revisionId,
          debounce,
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
        const expected = naiveAdvance(model, step, debounce);
        const message = `seed=${seed} step=${index}`;
        assert.deepEqual(actualResult, expected, message);
        assert.equal(
          priorRevisionCalls,
          actualResult.transition !== undefined &&
            actualResult.transition.previousRevisionId !== step.revisionId
            ? 1
            : 0,
          `${message}: prior revision runs only for attribution`,
        );

        if (step.result.status === "failed") {
          assert.deepEqual(actualResult.runtime.stable, model?.stable, message);
          assert.equal(actualResult.runtime.pendingCount, 0, message);
          assert.equal(actualResult.runtime.latest.state, "failed", message);
          assert.equal(actualResult.transition, undefined, message);
        }
        if (actualResult.transition !== undefined) {
          assert.equal(
            actualResult.transition.before.state,
            model?.stable?.verdict.state,
            message,
          );
          assert.equal(
            actualResult.transition.previousRevisionId,
            model?.stable?.revisionId,
            message,
          );
          assert.equal(
            actualResult.runtime.stable?.revisionId,
            step.revisionId,
            message,
          );
          assert.equal(actualResult.runtime.pendingCount, 0, message);
        }
        assert.ok(
          actualResult.runtime.pendingCount < debounce,
          `${message}: pendingCount must stay below debounce without a transition`,
        );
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

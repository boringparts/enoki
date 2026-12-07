import assert from "node:assert/strict";
import { it } from "node:test";

import {
  advanceAlertRuntime,
  confirmedAlertVerdict,
  type AlertEvaluationResult,
  type AlertRuntime,
  type AlertState,
  type AlertTransitionCause,
  type AlertTransitionPlan,
  type AlertVerdict,
} from "@enoki/core";

const defaultSeed = 0x51a7e005;
const revisionIds = [11, 22, 33] as const;
const states: readonly AlertState[] = [
  "not_applicable",
  "ok",
  "warning",
  "critical",
  "unknown",
];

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
  marker: number,
): AlertVerdict {
  const revisionIndex = revisionIds.indexOf(
    revisionId as (typeof revisionIds)[number],
  );
  const state =
    states[
      (revisionIndex + Math.floor(reality * states.length)) % states.length
    ]!;
  if (state === "warning" || state === "critical") {
    return { state, reading: { value: marker } };
  }
  return { state };
}

type Step = {
  now: number;
  revisionId: number;
  debounce: number;
  result: AlertEvaluationResult;
  observedAt?: number;
  replay: boolean;
  evaluateRevision: (revisionId: number) => AlertEvaluationResult | undefined;
};

type OracleRuntime = {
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
  lastEvaluatedAt: number;
};

function generateSteps(seed: number): Step[] {
  const random = createRandom(seed);
  const debounceByRevision = new Map(
    revisionIds.map((revisionId) => [revisionId, 1 + Math.floor(random() * 4)]),
  );
  const stepCount = 20 + Math.floor(random() * 45);
  const missingRevisionId = pick(random, revisionIds);
  const failingRevisionId = pick(random, revisionIds);
  let now = 1_000;
  let revisionId = pick(random, revisionIds);
  const steps: Step[] = [];
  for (let index = 0; index < stepCount; index++) {
    now += 1 + Math.floor(random() * 100);
    if (random() < 0.2) revisionId = pick(random, revisionIds);
    const reality = random();
    const result: AlertEvaluationResult =
      random() < 0.14
        ? { status: "failed", errorCode: "rule_failed", error: `boom-${index}` }
        : {
            status: "evaluated",
            verdict: verdictFor(revisionId, reality, index),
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
      evaluateRevision: (priorRevisionId) => {
        if (priorRevisionId === missingRevisionId) return undefined;
        if (priorRevisionId === failingRevisionId) {
          return {
            status: "failed",
            errorCode: "rule_failed",
            error: "prior failed",
          };
        }
        return {
          status: "evaluated",
          verdict: verdictFor(priorRevisionId, reality, index),
        };
      },
    });
  }
  return steps;
}

function oracleCause(
  priorRevisionId: number,
  priorState: AlertState,
  step: Step,
  nextState: AlertState,
): AlertTransitionCause {
  if (priorRevisionId === step.revisionId) return "realityChange";
  const prior = step.evaluateRevision(priorRevisionId);
  if (prior === undefined) return "realityChange";
  if (prior.status === "failed") return "both";
  if (prior.verdict.state === nextState) return "realityChange";
  return prior.verdict.state === priorState ? "standardChange" : "both";
}

function oracleAdvance(
  previous: OracleRuntime | undefined,
  step: Step,
): {
  runtime: OracleRuntime;
  transition?: AlertTransitionPlan;
} {
  const lastObservationAt =
    step.observedAt === undefined
      ? previous?.lastObservationAt
      : Math.max(
          previous?.lastObservationAt ?? step.observedAt,
          step.observedAt,
        );

  if (step.result.status === "failed") {
    return {
      runtime: {
        ...(previous?.confirmed === undefined
          ? {}
          : { confirmed: previous.confirmed }),
        latest: {
          state: "failed",
          errorCode: step.result.errorCode,
          error: step.result.error,
        },
        pendingCount: 0,
        ...(previous?.activeSince === undefined
          ? {}
          : { activeSince: previous.activeSince }),
        ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
        lastEvaluatedAt: step.now,
      },
    };
  }

  const verdict = step.result.verdict;
  const confirmedNow = {
    revisionId: step.revisionId,
    verdict,
    confirmedAt: step.now,
  };
  const reading =
    verdict.state === "warning" || verdict.state === "critical"
      ? verdict.reading
      : undefined;

  if (previous === undefined || previous.confirmed === undefined) {
    if (verdict.state === "warning" || verdict.state === "critical") {
      if (step.debounce <= 1) {
        return {
          runtime: {
            confirmed: confirmedNow,
            latest: verdict,
            pendingCount: 0,
            activeSince: step.now,
            ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
            lastEvaluatedAt: step.now,
          },
          transition: {
            fromState: "unknown",
            toState: verdict.state,
            before: { state: "unknown" },
            after: verdict,
            previousRevisionId: step.revisionId,
            revisionId: step.revisionId,
            cause: "realityChange",
            ...(reading === undefined ? {} : { reading }),
            activeSince: step.now,
          },
        };
      }
      return {
        runtime: {
          confirmed: {
            revisionId: step.revisionId,
            verdict: { state: "unknown" },
            confirmedAt: step.now,
          },
          latest: verdict,
          pendingState: verdict.state,
          pendingCount: 1,
          ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
          lastEvaluatedAt: step.now,
        },
      };
    }
    return {
      runtime: {
        confirmed: confirmedNow,
        latest: verdict,
        pendingCount: 0,
        ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
        lastEvaluatedAt: step.now,
      },
    };
  }

  const late =
    step.observedAt !== undefined &&
    previous.lastObservationAt !== undefined &&
    step.observedAt < previous.lastObservationAt;
  const runtime: OracleRuntime = {
    confirmed: previous.confirmed,
    latest: verdict,
    ...(previous.pendingState === undefined
      ? {}
      : { pendingState: previous.pendingState }),
    pendingCount: previous.pendingCount,
    ...(previous.activeSince === undefined
      ? {}
      : { activeSince: previous.activeSince }),
    ...(lastObservationAt === undefined ? {} : { lastObservationAt }),
    lastEvaluatedAt: step.now,
  };

  const strictlyNewerObs =
    step.observedAt !== undefined &&
    (previous.lastObservationAt === undefined ||
      step.observedAt > previous.lastObservationAt);
  const allowAdvance = !late && (!step.replay || strictlyNewerObs);

  if (allowAdvance || verdict.state !== previous.latest.state) {
    if (previous.confirmed.verdict.state === verdict.state) {
      runtime.confirmed = confirmedNow;
      delete runtime.pendingState;
      runtime.pendingCount = 0;
      return { runtime };
    }

    const count =
      previous.pendingState === verdict.state ? previous.pendingCount + 1 : 1;
    if (count < step.debounce) {
      runtime.pendingState = verdict.state;
      runtime.pendingCount = count;
      return { runtime };
    }

    const active = verdict.state === "warning" || verdict.state === "critical";
    const recover =
      verdict.state === "ok" || verdict.state === "not_applicable";
    const nextActiveSince = active
      ? (previous.activeSince ?? step.now)
      : recover
        ? undefined
        : previous.activeSince;
    const eventActiveSince = active ? nextActiveSince : previous.activeSince;
    const emitTransition = active || previous.activeSince !== undefined;

    runtime.confirmed = confirmedNow;
    delete runtime.pendingState;
    runtime.pendingCount = 0;
    if (nextActiveSince === undefined) delete runtime.activeSince;
    else runtime.activeSince = nextActiveSince;

    if (!emitTransition) {
      return { runtime };
    }

    const cause = oracleCause(
      previous.confirmed.revisionId,
      previous.confirmed.verdict.state,
      step,
      verdict.state,
    );

    return {
      runtime,
      transition: {
        fromState: previous.confirmed.verdict.state,
        toState: verdict.state,
        before: previous.confirmed.verdict,
        after: verdict,
        previousRevisionId: previous.confirmed.revisionId,
        revisionId: step.revisionId,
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

void it("satisfies debounce, failure isolation, activeSince lifecycle, and attribution across seeded runs", () => {
  const configured = process.env["SEED"];
  const seeds = configured
    ? [Number(configured)]
    : Array.from(
        { length: 50 },
        (_, index) => (defaultSeed + index * 97) >>> 0,
      );

  for (const seed of seeds) {
    let actual: AlertRuntime | undefined;
    let expected: OracleRuntime | undefined;
    let everConfirmedActive = false;
    let transitionCount = 0;
    for (const [index, step] of generateSteps(seed).entries()) {
      const priorActiveSince = actual?.activeSince;
      const actualOut = advanceAlertRuntime({
        previous: actual,
        revisionId: step.revisionId,
        debounce: step.debounce,
        result: step.result,
        now: step.now,
        ...(step.observedAt === undefined
          ? {}
          : { observedAt: step.observedAt }),
        replay: step.replay,
        evaluatePriorRevision: step.evaluateRevision,
      });
      const expectedOut = oracleAdvance(expected, step);
      assert.deepEqual(
        actualOut,
        expectedOut,
        `seed=0x${seed.toString(16)} step=${index}`,
      );
      actual = actualOut.runtime;
      expected = expectedOut.runtime;

      const confirmedState = actual.confirmed?.verdict.state;
      if (confirmedState === "warning" || confirmedState === "critical") {
        everConfirmedActive = true;
      }
      if (actualOut.transition !== undefined) {
        transitionCount++;
        const to = actualOut.transition.toState;
        if (to !== "warning" && to !== "critical") {
          assert.equal(
            typeof priorActiveSince,
            "number",
            `seed=0x${seed.toString(16)} step=${index} non-active transition ${actualOut.transition.fromState}->${to} requires prior activeSince`,
          );
          assert.equal(
            actualOut.transition.activeSince,
            priorActiveSince,
            `seed=0x${seed.toString(16)} step=${index} non-active transition must carry prior activeSince`,
          );
        }
      }
      if (!everConfirmedActive) {
        assert.equal(
          transitionCount,
          0,
          `seed=0x${seed.toString(16)} step=${index} sequence without confirmed active state must emit 0 transitions`,
        );
      }

      if (confirmedState === "ok" || confirmedState === "not_applicable") {
        assert.equal(
          actual.activeSince,
          undefined,
          `seed=0x${seed.toString(16)} step=${index} recovered state must clear activeSince`,
        );
      }
      if (confirmedState === "warning" || confirmedState === "critical") {
        assert.equal(
          typeof actual.activeSince,
          "number",
          `seed=0x${seed.toString(16)} step=${index} active state must track activeSince`,
        );
      }
    }
  }
});

void it("suppresses transitions between non-active states, preserves lastObservationAt across sweeps, and advances debounce on chronological replay", () => {
  // Never-active sequence oscillating ok <-> unknown <-> not_applicable emits 0 transitions across randomized seeds.
  for (let i = 0; i < 20; i++) {
    const seed = (0xfeed0000 + i * 31) >>> 0;
    const rng = createRandom(seed);
    let rt: AlertRuntime | undefined;
    const nonActive: AlertVerdict[] = [
      { state: "ok" },
      { state: "unknown" },
      { state: "not_applicable" },
    ];
    for (let step = 0; step < 30; step++) {
      const verdict = pick(rng, nonActive);
      const out = advanceAlertRuntime({
        previous: rt,
        revisionId: 1,
        debounce: step % 2 === 0 ? 1 : 2,
        result: { status: "evaluated", verdict },
        now: 1_000 + step * 100,
        observedAt: 1_000 + step * 100,
      });
      assert.equal(
        out.transition,
        undefined,
        `seed=0x${seed.toString(16)} step=${step} non-active transition must be suppressed`,
      );
      rt = out.runtime;
    }
  }

  // debounce: 2 single unconfirmed warning blip followed by recovery emits 0 transitions (from undefined AND from ok).
  const blip1 = advanceAlertRuntime({
    previous: undefined,
    revisionId: 1,
    debounce: 2,
    result: { status: "evaluated", verdict: { state: "warning" } },
    now: 1_000,
    observedAt: 1_000,
  });
  assert.equal(blip1.transition, undefined);
  const recoverFromUnconfirmed1 = advanceAlertRuntime({
    previous: blip1.runtime,
    revisionId: 1,
    debounce: 2,
    result: { status: "evaluated", verdict: { state: "ok" } },
    now: 2_000,
    observedAt: 2_000,
  });
  assert.equal(recoverFromUnconfirmed1.transition, undefined);
  const recoverFromUnconfirmed = advanceAlertRuntime({
    previous: recoverFromUnconfirmed1.runtime,
    revisionId: 1,
    debounce: 2,
    result: { status: "evaluated", verdict: { state: "ok" } },
    now: 2_500,
    observedAt: 2_500,
  });
  assert.equal(recoverFromUnconfirmed.runtime.confirmed?.verdict.state, "ok");
  assert.equal(recoverFromUnconfirmed.transition, undefined);

  const blipFromOk = advanceAlertRuntime({
    previous: recoverFromUnconfirmed.runtime,
    revisionId: 1,
    debounce: 2,
    result: { status: "evaluated", verdict: { state: "warning" } },
    now: 3_000,
    observedAt: 3_000,
  });
  assert.equal(blipFromOk.transition, undefined);
  const clearFromOk = advanceAlertRuntime({
    previous: blipFromOk.runtime,
    revisionId: 1,
    debounce: 2,
    result: { status: "evaluated", verdict: { state: "ok" } },
    now: 3_500,
    observedAt: 3_500,
  });
  assert.equal(clearFromOk.runtime.confirmed?.verdict.state, "ok");
  assert.equal(clearFromOk.transition, undefined);

  // sweep(now) with observedAt=undefined must not poison lastObservationAt, so later reconnect backfill is not treated as late.
  const afterSweep = advanceAlertRuntime({
    previous: undefined,
    revisionId: 0,
    debounce: 1,
    result: { status: "evaluated", verdict: { state: "critical" } },
    now: 50_000,
    observedAt: undefined,
  });
  assert.equal(afterSweep.runtime.lastObservationAt, undefined);

  // Chronological replay samples (observedAt strictly increasing) advance debounce >= 2.
  const r1 = advanceAlertRuntime({
    previous: recoverFromUnconfirmed.runtime,
    revisionId: 1,
    debounce: 2,
    result: { status: "evaluated", verdict: { state: "warning" } },
    now: 20_050,
    observedAt: 10_000,
    replay: true,
  });
  assert.equal(r1.transition, undefined);
  assert.equal(r1.runtime.pendingCount, 1);

  const r2 = advanceAlertRuntime({
    previous: r1.runtime,
    revisionId: 1,
    debounce: 2,
    result: { status: "evaluated", verdict: { state: "warning" } },
    now: 20_050,
    observedAt: 20_000,
    replay: true,
  });
  assert.equal(r2.transition?.toState, "warning");
  assert.equal(r2.runtime.activeSince, 20_050);

  // Duplicate re-evaluation at same observedAt during replay does not double-count debounce.
  const rDup = advanceAlertRuntime({
    previous: r2.runtime,
    revisionId: 1,
    debounce: 2,
    result: { status: "evaluated", verdict: { state: "critical" } },
    now: 20_050,
    observedAt: 20_000,
    replay: true,
  });
  assert.equal(rDup.runtime.pendingCount, 1);
  const rDup2 = advanceAlertRuntime({
    previous: rDup.runtime,
    revisionId: 1,
    debounce: 2,
    result: { status: "evaluated", verdict: { state: "critical" } },
    now: 20_050,
    observedAt: 20_000,
    replay: true,
  });
  assert.equal(rDup2.transition, undefined);
  assert.equal(rDup2.runtime.pendingCount, 1);
});

void it("preserves activeSince across warning/critical escalations and transient unknown, clearing only on recovery", () => {
  // Opening warning with debounce 2 stays unknown until 2nd consecutive warning.
  const s1 = advanceAlertRuntime({
    previous: undefined,
    revisionId: 1,
    debounce: 2,
    result: {
      status: "evaluated",
      verdict: { state: "warning", reading: { value: 85 } },
    },
    now: 1_000,
  });
  assert.equal(s1.transition, undefined);
  assert.equal(s1.runtime.confirmed?.verdict.state, "unknown");
  assert.equal(s1.runtime.pendingState, "warning");
  assert.equal(s1.runtime.pendingCount, 1);

  const s2 = advanceAlertRuntime({
    previous: s1.runtime,
    revisionId: 1,
    debounce: 2,
    result: {
      status: "evaluated",
      verdict: { state: "warning", reading: { value: 88 } },
    },
    now: 2_000,
  });
  assert.equal(s2.transition?.fromState, "unknown");
  assert.equal(s2.transition?.toState, "warning");
  assert.equal(s2.transition?.activeSince, 2_000);
  assert.equal(s2.runtime.activeSince, 2_000);

  // Script failure interrupts pending escalation without dropping confirmed warning or activeSince.
  const s3Pending = advanceAlertRuntime({
    previous: s2.runtime,
    revisionId: 1,
    debounce: 2,
    result: {
      status: "evaluated",
      verdict: { state: "critical", reading: { value: 98 } },
    },
    now: 2_500,
  });
  assert.equal(s3Pending.runtime.pendingCount, 1);
  const s4Fail = advanceAlertRuntime({
    previous: s3Pending.runtime,
    revisionId: 1,
    debounce: 2,
    result: { status: "failed", errorCode: "rule_failed", error: "boom" },
    now: 3_000,
  });
  assert.equal(s4Fail.transition, undefined);
  assert.equal(s4Fail.runtime.pendingCount, 0);
  assert.equal(s4Fail.runtime.pendingState, undefined);
  assert.equal(s4Fail.runtime.confirmed?.verdict.state, "warning");
  assert.equal(s4Fail.runtime.activeSince, 2_000);

  // Escalation to critical preserves original activeSince = 2_000.
  const s5 = advanceAlertRuntime({
    previous: s4Fail.runtime,
    revisionId: 1,
    debounce: 1,
    result: {
      status: "evaluated",
      verdict: { state: "critical", reading: { value: 99 } },
    },
    now: 4_000,
  });
  assert.equal(s5.transition?.fromState, "warning");
  assert.equal(s5.transition?.toState, "critical");
  assert.equal(s5.transition?.activeSince, 2_000);
  assert.equal(s5.runtime.activeSince, 2_000);

  // Brief telemetry gap -> unknown preserves activeSince rather than triggering or resetting incident.
  const s6Unknown = advanceAlertRuntime({
    previous: s5.runtime,
    revisionId: 1,
    debounce: 1,
    result: { status: "evaluated", verdict: { state: "unknown" } },
    now: 5_000,
  });
  assert.equal(s6Unknown.transition?.toState, "unknown");
  assert.equal(s6Unknown.runtime.activeSince, 2_000);

  // Recovery to ok closes the incident with closing activeSince and clears runtime.activeSince.
  const s7Recover = advanceAlertRuntime({
    previous: s6Unknown.runtime,
    revisionId: 1,
    debounce: 1,
    result: { status: "evaluated", verdict: { state: "ok" } },
    now: 6_000,
  });
  assert.equal(s7Recover.transition?.fromState, "unknown");
  assert.equal(s7Recover.transition?.toState, "ok");
  assert.equal(s7Recover.transition?.activeSince, 2_000);
  assert.equal(s7Recover.runtime.activeSince, undefined);

  assert.equal(confirmedAlertVerdict(s7Recover.runtime, 5_999), undefined);
  assert.deepEqual(confirmedAlertVerdict(s7Recover.runtime, 6_000), {
    verdict: { state: "ok" },
    revisionId: 1,
    confirmedAt: 6_000,
  });
});

void it("attributes standardChange vs realityChange vs both across revision changes", () => {
  const baseline = advanceAlertRuntime({
    previous: undefined,
    revisionId: 10,
    debounce: 1,
    result: { status: "evaluated", verdict: { state: "ok" } },
    now: 1_000,
  }).runtime;

  const standardOnly = advanceAlertRuntime({
    previous: baseline,
    revisionId: 11,
    debounce: 1,
    result: { status: "evaluated", verdict: { state: "warning" } },
    now: 2_000,
    evaluatePriorRevision: () => ({
      status: "evaluated",
      verdict: { state: "ok" },
    }),
  });
  assert.equal(standardOnly.transition?.cause, "standardChange");

  const realityOnly = advanceAlertRuntime({
    previous: baseline,
    revisionId: 11,
    debounce: 1,
    result: { status: "evaluated", verdict: { state: "warning" } },
    now: 2_000,
    evaluatePriorRevision: () => ({
      status: "evaluated",
      verdict: { state: "warning" },
    }),
  });
  assert.equal(realityOnly.transition?.cause, "realityChange");

  const both = advanceAlertRuntime({
    previous: baseline,
    revisionId: 11,
    debounce: 1,
    result: { status: "evaluated", verdict: { state: "critical" } },
    now: 2_000,
    evaluatePriorRevision: () => ({
      status: "evaluated",
      verdict: { state: "warning" },
    }),
  });
  assert.equal(both.transition?.cause, "both");
});

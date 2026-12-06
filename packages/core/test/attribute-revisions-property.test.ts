import assert from "node:assert/strict";
import { it } from "node:test";

import {
  planAttributeConfirmation,
  replayAttributeConfirmations,
  type AttributeConfirmation,
  type AttributeValue,
  type StampedAttribute,
} from "@enoki/core";

const defaultSeed = 0xa771b07e;
const values: AttributeValue[] = ["idle", "busy", "draining", 0, 1, true];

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

type Arrival = AttributeConfirmation & { order: number };

function shuffle<T>(random: () => number, input: readonly T[]): T[] {
  const output = [...input];
  for (let index = output.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [output[index], output[swap]] = [output[swap]!, output[index]!];
  }
  return output;
}

/** Independent literal model: last declaration at a timestamp wins, adjacent equal values merge. */
function referenceRevisions(
  confirmations: readonly Arrival[],
): StampedAttribute[] {
  const sorted = [...confirmations].sort(
    (left, right) =>
      left.observedAt - right.observedAt || left.order - right.order,
  );
  const revisions: StampedAttribute[] = [];
  for (const [index, confirmation] of sorted.entries()) {
    if (sorted[index + 1]?.observedAt === confirmation.observedAt) continue;
    const current = revisions.at(-1);
    if (current !== undefined && current.value === confirmation.value) {
      revisions[revisions.length - 1] = {
        ...current,
        lastConfirmedMs: confirmation.observedAt,
      };
    } else {
      revisions.push({
        value: confirmation.value,
        ...(current === undefined ? {} : { previousValue: current.value }),
        firstMs: confirmation.observedAt,
        lastConfirmedMs: confirmation.observedAt,
      });
    }
  }
  return revisions;
}

/** Mirrors a store that rebuilds from every observed confirmation after a late or same-time arrival. */
function simulateStore(arrivals: readonly Arrival[]): StampedAttribute[] {
  const seen: Arrival[] = [];
  let revisions: StampedAttribute[] = [];
  for (const arrival of arrivals) {
    seen.push(arrival);
    const plan = planAttributeConfirmation(revisions.at(-1), arrival);
    if (plan.kind === "replay") {
      revisions = replayAttributeConfirmations(
        [...seen].sort(
          (left, right) =>
            left.observedAt - right.observedAt || left.order - right.order,
        ),
      );
      continue;
    }
    if (plan.kind === "confirm")
      revisions[revisions.length - 1] = plan.revision;
    else revisions.push(plan.revision);
  }
  return revisions;
}

void it("converges out-of-order attribute confirmations to a full observedAt replay", () => {
  for (let caseIndex = 0; caseIndex < 80; caseIndex++) {
    const seed = defaultSeed + caseIndex;
    try {
      const random = createRandom(seed);
      const count = 1 + Math.floor(random() * 25);
      const confirmations: Arrival[] = Array.from(
        { length: count },
        (_value, order) => ({
          value: values[Math.floor(random() * values.length)]!,
          observedAt: Math.floor(random() * 8),
          order,
        }),
      );
      const arrivals = shuffle(random, confirmations);
      const actual = simulateStore(arrivals);
      const expected = referenceRevisions(confirmations);
      const message = `seed=${seed}`;
      assert.deepEqual(actual, expected, message);

      for (const [index, revision] of actual.entries()) {
        assert.ok(revision.lastConfirmedMs >= revision.firstMs, message);
        const previous = actual[index - 1];
        if (previous === undefined) {
          assert.equal(revision.previousValue, undefined, message);
        } else {
          assert.ok(revision.firstMs > previous.firstMs, message);
          assert.notEqual(revision.value, previous.value, message);
          assert.deepEqual(revision.previousValue, previous.value, message);
        }
      }
      assert.equal(
        actual.at(-1)?.lastConfirmedMs,
        Math.max(...confirmations.map(({ observedAt }) => observedAt)),
        message,
      );

      // Replaying every confirmation again must not extend or split any interval.
      const replayed = simulateStore([...arrivals, ...arrivals]);
      assert.deepEqual(replayed, actual, `${message} replay is not idempotent`);
    } catch (error) {
      throw new Error(
        `attribute revision property failed (seed=0x${seed.toString(16)})`,
        { cause: error },
      );
    }
  }
});

void it("absorbs late confirmations into existing intervals without creating spurious changes", () => {
  const value = (observedAt: number, attribute: AttributeValue): Arrival => ({
    observedAt,
    value: attribute,
    order: observedAt,
  });
  const confirmations = [
    value(100, "busy"),
    value(300, "busy"),
    value(200, "busy"),
    value(400, "idle"),
    value(250, "busy"),
  ];
  const revisions = simulateStore(confirmations);
  assert.deepEqual(revisions, [
    {
      value: "busy",
      firstMs: 100,
      lastConfirmedMs: 300,
    },
    {
      value: "idle",
      previousValue: "busy",
      firstMs: 400,
      lastConfirmedMs: 400,
    },
  ]);
  assert.deepEqual(
    simulateStore([...confirmations, ...confirmations]),
    revisions,
  );
  assert.deepEqual(
    replayAttributeConfirmations(
      [...confirmations]
        .sort((left, right) => left.observedAt - right.observedAt)
        .map(({ value: attribute, observedAt }) => ({
          value: attribute,
          observedAt,
        })),
    ),
    revisions,
  );
});

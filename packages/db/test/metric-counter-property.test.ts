import assert from "node:assert/strict";
import { it } from "node:test";

import type { ObservationEnvelope } from "@enoki/core";
import { openDatabase } from "@enoki/db";

const defaultSeed = 0x3c0a7e12;
const hour = 3_600_000;
const day = 24 * hour;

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

function shuffle<T>(random: () => number, input: readonly T[]): T[] {
  const output = [...input];
  for (let index = output.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [output[index], output[swap]] = [output[swap]!, output[index]!];
  }
  return output;
}

type Point = { observedAt: number; envelopeId: string; value: number };

/** SQLite BINARY collation; localeCompare would disagree on mixed-case envelope IDs. */
function compareEnvelopeIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function comparePoints(left: Point, right: Point): number {
  return (
    left.observedAt - right.observedAt ||
    compareEnvelopeIds(left.envelopeId, right.envelopeId)
  );
}

function envelope(point: Point, observedAt: number): ObservationEnvelope {
  return {
    observerId: "router",
    collectorId: "network",
    collectorVersion: "1.0.0",
    envelopeId: point.envelopeId,
    observedAt,
    leaseMs: 60_000,
    output: {
      metrics: [
        {
          key: "net.rx",
          kind: "counter",
          unit: "bytes",
          value: point.value,
        },
      ],
    },
  };
}

function generatePoints(random: () => number, start: number): Point[] {
  const count = 2 + Math.floor(random() * 29);
  const points: Point[] = [];
  let observedAt = start;
  let value = Math.floor(random() * 1_000);
  for (let index = 0; index < count; index++) {
    if (index > 0) {
      if (random() < 0.15) {
        // Same-millisecond samples exercise deterministic envelope ordering.
      } else {
        observedAt += 1 + Math.floor(random() * 120_000);
      }
      if (random() < 0.2) value = Math.floor(random() * 1_000);
      else value += Math.floor(random() * 500);
    }
    points.push({
      observedAt,
      envelopeId: `env-${index % 2 === 0 ? "B" : "a"}-${String(index).padStart(2, "0")}`,
      value,
    });
  }
  // Force a mixed-case same-millisecond tie to prove BINARY ordering against localeCompare.
  points[1]!.observedAt = points[0]!.observedAt;
  return points;
}

function sampleDeltas(points: readonly Point[]): Array<number | undefined> {
  const sorted = [...points].sort(comparePoints);
  return sorted.map((point, index) => {
    const previous = sorted[index - 1];
    if (previous === undefined) return undefined;
    return point.value < previous.value
      ? point.value
      : point.value - previous.value;
  });
}

type ReferencePoint = Point & { delta?: number };

function referenceWindow(
  points: readonly Point[],
  from: number,
  at: number,
): {
  status: "available" | "insufficient";
  delta?: number;
  points: ReferencePoint[];
} {
  const sorted = [...points].sort(comparePoints);
  const deltas = sampleDeltas(points);
  const inside: ReferencePoint[] = [];
  for (const [index, point] of sorted.entries()) {
    if (point.observedAt < from || point.observedAt > at) continue;
    const delta = deltas[index];
    inside.push({
      ...point,
      ...(delta === undefined ? {} : { delta }),
    });
  }
  const known = inside.filter((point) => point.delta !== undefined);
  if (known.length === 0) return { status: "insufficient", points: inside };
  return {
    status: "available",
    delta: known.reduce((sum, point) => sum + (point.delta ?? 0), 0),
    points: inside,
  };
}

function referenceBuckets(
  points: readonly Point[],
  {
    from,
    at,
    bucketSeconds,
    transform,
    scale,
  }: {
    from: number;
    at: number;
    bucketSeconds: number;
    transform: "delta" | "rate" | "cumulative_delta";
    scale: number;
  },
): { buckets: Array<[number, number, number | null]>; hasAnyDelta: boolean } {
  const bucketMs = bucketSeconds * 1000;
  const count = Math.max(1, Math.ceil((at - from) / bucketMs));
  const origin = at - count * bucketMs;
  const values = Array.from({ length: count }, () => 0);
  const counts = Array.from({ length: count }, () => 0);
  const sorted = [...points].sort(comparePoints);
  const deltas = sampleDeltas(points);
  for (const [index, point] of sorted.entries()) {
    if (point.observedAt <= from || point.observedAt > at) continue;
    const delta = deltas[index];
    if (delta === undefined || !Number.isFinite(delta)) continue;
    const bucket = Math.min(
      count - 1,
      Math.max(0, Math.ceil((point.observedAt - origin) / bucketMs) - 1),
    );
    values[bucket] = values[bucket]! + delta;
    counts[bucket] = counts[bucket]! + 1;
  }
  let running = 0;
  let hasAnyDelta = false;
  const buckets: Array<[number, number, number | null]> = [];
  for (let index = 0; index < count; index++) {
    const bucketFrom = Math.max(from, origin + index * bucketMs);
    const bucketTo = origin + (index + 1) * bucketMs;
    let value: number | null = null;
    if (counts[index]! > 0) {
      hasAnyDelta = true;
      if (transform === "delta") value = values[index]! * scale;
      else if (transform === "rate") {
        const durationSeconds = (bucketTo - bucketFrom) / 1000;
        if (durationSeconds > 0)
          value = (values[index]! / durationSeconds) * scale;
      } else {
        running += values[index]!;
        value = running * scale;
      }
    }
    buckets.push([
      bucketFrom,
      bucketTo,
      value !== null && Number.isFinite(value) ? value : null,
    ]);
  }
  return { buckets, hasAnyDelta };
}

void it("matches a naive per-sample counter model for net deltas and time buckets", () => {
  for (let caseIndex = 0; caseIndex < 60; caseIndex++) {
    const seed = defaultSeed + caseIndex;
    const random = createRandom(seed);
    const start = Date.UTC(2025, 0, 1);
    const now = start + 30 * day;
    const points = generatePoints(random, start);
    const arrival = shuffle(random, points);
    try {
      const db = openDatabase(":memory:");
      try {
        for (const point of arrival)
          db.appendObservation(envelope(point, point.observedAt), now);
        const duplicate = pick(random, points);
        assert.equal(
          db.appendObservation(envelope(duplicate, duplicate.observedAt), now),
          false,
          `seed=${seed} duplicate must be ignored`,
        );

        const nodeId = db.nodeIdForObserver("router");
        assert.ok(nodeId, `seed=${seed}`);
        const sorted = [...points].sort(comparePoints);
        assert.equal(
          sorted[0]!.observedAt,
          sorted[1]!.observedAt,
          `seed=${seed}: mixed-case tie fixture`,
        );
        assert.ok(
          sorted[0]!.envelopeId < sorted[1]!.envelopeId,
          `seed=${seed}: code-unit order must differ from locale order`,
        );
        const lastAt = sorted.at(-1)!.observedAt;
        const queryRanges: { from: number; at: number }[] = [
          { from: start - hour, at: lastAt + hour },
          { from: start, at: lastAt },
          {
            from: start,
            at: sorted[Math.floor(random() * sorted.length)]!.observedAt,
          },
        ];
        for (let queryIndex = 0; queryIndex < 4; queryIndex++) {
          const boundary =
            sorted[Math.floor(random() * sorted.length)]!.observedAt;
          // The first form includes the boundary sample; the second tests a pre-window predecessor.
          queryRanges.push({ from: boundary, at: lastAt + hour });
          queryRanges.push({ from: boundary + 1, at: lastAt + hour });
        }
        const reboots = sorted.filter(
          (point, index) => index > 0 && point.value < sorted[index - 1]!.value,
        );
        if (reboots.length > 0) {
          const reboot = pick(random, reboots);
          queryRanges.push({ from: reboot.observedAt, at: lastAt + hour });
          queryRanges.push({ from: reboot.observedAt + 1, at: lastAt + hour });
        }

        for (const { from, at } of queryRanges) {
          const window = referenceWindow(points, from, at);
          const actualWindow = db.readMetricWindow(nodeId, "net.rx", {
            from,
            at,
            now,
          });
          const message = `seed=${seed} window=${from}:${at}`;
          assert.ok(actualWindow !== undefined, message);
          assert.equal(actualWindow.status, window.status, message);
          assert.equal(actualWindow.delta, window.delta, message);
          const windowPoints = actualWindow.segments.flatMap((segment) =>
            segment.granularity === "raw"
              ? segment.points.map(({ observedAt, value, delta }) => ({
                  observedAt,
                  value,
                  ...(delta === undefined ? {} : { delta }),
                }))
              : [],
          );
          assert.deepEqual(
            windowPoints,
            window.points.map(({ observedAt, value, delta }) => ({
              observedAt,
              value,
              ...(delta === undefined ? {} : { delta }),
            })),
            message,
          );

          const actualSummary = db.readMetricWindowSummary(nodeId, "net.rx", {
            from,
            at,
            now,
          });
          assert.ok(actualSummary !== undefined, message);
          assert.equal(actualSummary.status, actualWindow.status, message);
          assert.equal(actualSummary.delta, actualWindow.delta, message);
          assert.equal(actualSummary.latestAt, actualWindow.latestAt, message);
          assert.deepEqual(actualSummary.gaps, actualWindow.gaps, message);
          const lastRaw = actualWindow.segments
            .filter((segment) => segment.granularity === "raw")
            .at(-1)
            ?.points.at(-1);
          assert.deepEqual(
            actualSummary.lastRawProvenance,
            lastRaw === undefined
              ? undefined
              : db.readMetricSample(nodeId, "net.rx", lastRaw.sampleRef, now)
                  ?.provenance,
            message,
          );

          const actualSeries = db.readMetricSeries(nodeId, "net.rx", {
            from,
            at,
            now,
          });
          assert.ok(actualSeries !== undefined, message);
          assert.equal(actualSeries.status, window.status, message);
          assert.equal(actualSeries.delta, window.delta, message);
          assert.deepEqual(
            actualSeries.samples,
            window.points.map(({ observedAt, value, delta }) => ({
              observedAt,
              value,
              ...(delta === undefined ? {} : { delta }),
            })),
            message,
          );

          const bucketSeconds = pick(random, [60, 300, hour / 1000]);
          const transform = pick(random, [
            "delta",
            "rate",
            "cumulative_delta",
          ] as const);
          const scale = pick(random, [1, 8, 0.5]);
          const expectedBuckets = referenceBuckets(points, {
            from,
            at,
            bucketSeconds,
            transform,
            scale,
          });
          const actualBuckets = db.readMetricBuckets(nodeId, "net.rx", {
            from,
            at,
            now,
            bucketSeconds,
            transform,
            scale,
          });
          const bucketMessage = `${message} bucket=${bucketSeconds} transform=${transform}`;
          assert.ok(actualBuckets !== undefined, bucketMessage);
          assert.deepEqual(
            actualBuckets.buckets,
            expectedBuckets.buckets,
            bucketMessage,
          );
          assert.equal(
            actualBuckets.hasAnyDelta,
            expectedBuckets.hasAnyDelta,
            bucketMessage,
          );
        }

        // Every stored sample keeps the delta from its sorted predecessor even after late insertion.
        const fullFrom = sorted[0]!.observedAt;
        const fullAt = sorted.at(-1)!.observedAt;
        const expectedFull = referenceWindow(points, fullFrom, fullAt);
        const actualFull = db.readMetricWindow(nodeId, "net.rx", {
          from: fullFrom,
          at: fullAt,
          now,
        });
        const actualFullSummary = db.readMetricWindowSummary(nodeId, "net.rx", {
          from: fullFrom,
          at: fullAt,
          now,
        });
        const fullMessage = `seed=${seed} full window`;
        assert.ok(actualFull !== undefined, fullMessage);
        assert.ok(actualFullSummary !== undefined, fullMessage);
        assert.equal(actualFull.status, expectedFull.status, fullMessage);
        assert.equal(actualFull.delta, expectedFull.delta, fullMessage);
        assert.equal(actualFullSummary.status, actualFull.status, fullMessage);
        assert.equal(actualFullSummary.delta, actualFull.delta, fullMessage);
        assert.equal(
          actualFullSummary.latestAt,
          actualFull.latestAt,
          fullMessage,
        );
        assert.deepEqual(actualFullSummary.gaps, actualFull.gaps, fullMessage);
        assert.deepEqual(
          actualFull.segments.flatMap((segment) =>
            segment.granularity === "raw"
              ? segment.points.map(({ observedAt, value, delta }) => ({
                  observedAt,
                  value,
                  ...(delta === undefined ? {} : { delta }),
                }))
              : [],
          ),
          expectedFull.points.map(({ observedAt, value, delta }) => ({
            observedAt,
            value,
            ...(delta === undefined ? {} : { delta }),
          })),
          fullMessage,
        );
      } finally {
        db.close();
      }
    } catch (error) {
      throw new Error(
        `metric differential property failed (seed=0x${seed.toString(16)})`,
        { cause: error },
      );
    }
  }
});

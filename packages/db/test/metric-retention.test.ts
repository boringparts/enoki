import assert from "node:assert/strict";
import { it } from "node:test";

import type { MetricSample, ObservationEnvelope } from "@enoki/core";
import { openDatabase } from "@enoki/db";

const hour = 3_600_000;
const day = 24 * hour;

function sample(observedAt: number, metric: MetricSample): ObservationEnvelope {
  return {
    observerId: "router",
    collectorId: "network",
    collectorVersion: "1",
    envelopeId: String(observedAt),
    observedAt,
    output: { metrics: [metric] },
  };
}

void it("returns complete retained hours, seven-day raw samples and gaps at partial hours", (t) => {
  const start = Date.UTC(2025, 0, 1);
  const cutoff = start + 2.5 * hour;
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  for (const [offset, value] of [
    [0.5, 1],
    [1.25, 6],
    [1.75, 10],
    [2.25, 20],
    [2.5, 30],
    [3, 40],
  ] as const) {
    const at = start + offset * hour;
    db.appendObservation(
      sample(at, { key: "signal", kind: "gauge", unit: "pct", value }),
      at,
    );
  }
  const node = db.nodeIdForObserver("router");
  assert.ok(node);
  const window = {
    from: start + hour / 2,
    at: start + 3 * hour,
    now: cutoff + 7 * day,
  };
  const mixed = db.readMetricWindow(node, "signal", window);
  assert.equal(mixed?.status, "available");
  assert.deepEqual(mixed.segments, [
    {
      granularity: "hour",
      from: start + hour,
      to: start + 2 * hour,
      points: [{ from: start + hour, min: 6, avg: 8, max: 10 }],
    },
    {
      granularity: "raw",
      from: cutoff,
      to: window.at,
      points: [
        { observedAt: cutoff, value: 30 },
        { observedAt: window.at, value: 40 },
      ],
    },
  ]);
  assert.deepEqual(mixed.gaps, [
    { from: window.from, to: start + hour },
    { from: start + 2 * hour, to: cutoff },
  ]);
  const partial = db.readMetricWindow(node, "signal", {
    ...window,
    from: start + 1.1 * hour,
    at: start + 1.9 * hour,
  });
  assert.equal(partial?.status, "insufficient");
  assert.deepEqual(partial.segments, []);

  const oldest = {
    from: start + hour,
    at: start + 2 * hour,
    now: start + hour + 365 * day,
  };
  const retained = db.readMetricWindow(node, "signal", oldest);
  assert.deepEqual(retained?.segments, mixed.segments.slice(0, 1));
  const expired = db.readMetricWindow(node, "signal", {
    ...oldest,
    now: oldest.now + 1,
  });
  assert.equal(expired?.status, "insufficient");
  assert.deepEqual(expired.segments, []);
});

void it("places late resets on the observation timeline and counts each envelope once across compaction", (t) => {
  const start = Date.UTC(2025, 0, 1);
  const cutoff = start + hour;
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const counter = (at: number, value: number) =>
    sample(at, { key: "net.rx", kind: "counter", unit: "bytes", value });
  const before = counter(start, 70);
  const peak = counter(start + 0.25 * hour, 95);
  const reset = counter(start + 0.5 * hour, 7);
  const after = counter(cutoff, 17);

  assert.deepEqual(db.appendObservations([after, before, peak], cutoff), [
    before,
    peak,
    after,
  ]);
  assert.equal(db.appendObservation(reset, cutoff), true);
  assert.equal(db.appendObservation(reset, cutoff), false);
  const node = db.nodeIdForObserver("router");
  assert.ok(node);
  const raw = db.readMetricWindow(node, "net.rx", {
    from: start,
    at: cutoff,
    now: cutoff,
  });
  assert.equal(raw?.delta, 42);
  assert.deepEqual(raw.segments, [
    {
      granularity: "raw",
      from: start,
      to: cutoff,
      points: [
        { observedAt: start, value: 70 },
        { observedAt: peak.observedAt, value: 95, delta: 25 },
        { observedAt: reset.observedAt, value: 7, delta: 7 },
        { observedAt: cutoff, value: 17, delta: 10 },
      ],
    },
  ]);

  const now = cutoff + 7 * day;
  assert.equal(db.appendObservation(reset, now), false);
  const mixed = db.readMetricWindow(node, "net.rx", {
    from: start,
    at: cutoff,
    now,
  });
  assert.equal(mixed?.delta, 42);
  assert.deepEqual(mixed.segments, [
    {
      granularity: "hour",
      from: start,
      to: cutoff,
      points: [{ from: start, delta: 32 }],
    },
    {
      granularity: "raw",
      from: cutoff,
      to: cutoff,
      points: [{ observedAt: cutoff, value: 17, delta: 10 }],
    },
  ]);
});

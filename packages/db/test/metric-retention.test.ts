import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import {
  encodeMetricSampleRef,
  type MetricSample,
  type ObservationEnvelope,
} from "@enoki/core";
import { openDatabase } from "@enoki/db";

const hour = 3_600_000;
const day = 24 * hour;

function sample(
  observedAt: number,
  metric: MetricSample,
  options: {
    observerId?: string;
    collectorId?: string;
    collectorVersion?: string;
    envelopeId?: string;
    attributes?: ObservationEnvelope["output"]["attributes"];
  } = {},
): ObservationEnvelope {
  return {
    observerId: options.observerId ?? "router",
    collectorId: options.collectorId ?? "network",
    collectorVersion: options.collectorVersion ?? "1.2.3",
    envelopeId: options.envelopeId ?? String(observedAt),
    observedAt,
    leaseMs: 60_000,
    output: {
      ...(options.attributes === undefined
        ? {}
        : { attributes: options.attributes }),
      metrics: [metric],
    },
  };
}

void it("retains lossless raw samples for 365 days without read-side writes and enforces boundary on read", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "enoki-metric-365d-"));
  const dbPath = join(directory, "center.db");
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const start = Date.UTC(2025, 0, 1);
  const anchor = start + 12 * hour + 123;
  const db = openDatabase(dbPath, () => start);
  let closed = false;
  t.after(() => {
    if (!closed) db.close();
  });

  db.appendObservation(
    sample(
      start + 6 * hour,
      { key: "signal", kind: "gauge", unit: "pct", value: 42 },
      { envelopeId: "env-first" },
    ),
    start + 6 * hour,
  );
  db.appendObservation(
    sample(
      anchor,
      { key: "signal", kind: "gauge", unit: "pct", value: 77 },
      { envelopeId: "env-anchor" },
    ),
    anchor,
  );
  db.appendObservation(
    sample(
      anchor + 2 * hour,
      { key: "signal", kind: "gauge", unit: "pct", value: 91 },
      { envelopeId: "env-later" },
    ),
    anchor + 2 * hour,
  );

  const node = db.nodeIdForObserver("router");
  assert.ok(node);

  // Eight days later, querying anchored at mid-day reads the exact raw sample and writes zero metric_hours.
  const eightDaysLater = anchor + 8 * day;
  db.maintainMetrics(eightDaysLater);
  assert.equal(
    (
      db.sqlite.prepare("SELECT count(*) AS count FROM metric_hours").get() as {
        count: number;
      }
    ).count,
    0,
  );

  const point8d = db.withReadSnapshot(() =>
    db.readMetricPoint(node, "signal", anchor, eightDaysLater),
  );
  assert.equal(point8d?.status, "available");
  assert.deepEqual(point8d.sample, {
    sampleRef: point8d.sample.sampleRef,
    observedAt: anchor,
    value: 77,
    provenance: {
      observerId: "router",
      collectorId: "network",
      collectorVersion: "1.2.3",
      observedAt: anchor,
    },
  });

  // Inside 365-day boundary (inclusive) without running maintainMetrics, sample remains visible; 1ms later it expires on read.
  const atBoundary = anchor + 365 * day;
  const retained = db.withReadSnapshot(() =>
    db.readMetricPoint(node, "signal", anchor, atBoundary),
  );
  assert.equal(retained?.status, "available");
  assert.equal(retained.sample.value, 77);
  assert.equal(
    db.readMetricSample(node, "signal", retained.sample.sampleRef, atBoundary)
      ?.value,
    77,
  );

  const pastBoundary = atBoundary + 1;
  // Querying inside a read snapshot must NOT attempt write maintenance and still honors the 365d cutoff.
  const expiredPoint = db.withReadSnapshot(() =>
    db.readMetricPoint(node, "signal", anchor, pastBoundary),
  );
  assert.deepEqual(expiredPoint, {
    key: "signal",
    kind: "gauge",
    unit: "pct",
    status: "insufficient",
    reason: "retention_expired",
    retainedFrom: pastBoundary - 365 * day,
  });
  assert.equal(
    db.readLatestMetric(node, "signal", anchor, pastBoundary),
    undefined,
  );
  assert.equal(
    db.readMetricSample(
      node,
      "signal",
      retained.sample.sampleRef,
      pastBoundary,
    ),
    undefined,
  );
  const expiredWindow = db.readMetricWindow(node, "signal", {
    from: start,
    at: anchor,
    now: pastBoundary,
  });
  assert.equal(expiredWindow?.status, "insufficient");
  assert.deepEqual(expiredWindow?.segments, []);
  assert.deepEqual(expiredWindow?.gaps, [{ from: start, to: anchor }]);

  // Before the very first sample reports before_first_sample.
  const beforeFirst = db.readMetricPoint(node, "signal", start, eightDaysLater);
  assert.deepEqual(beforeFirst, {
    key: "signal",
    kind: "gauge",
    unit: "pct",
    status: "insufficient",
    reason: "before_first_sample",
    retainedFrom: eightDaysLater - 365 * day,
  });

  // Reopen the database and confirm the still-retained later sample keeps its exact sampleRef.
  db.close();
  closed = true;
  const reopened = openDatabase(dbPath, () => pastBoundary);
  t.after(() => reopened.close());
  // Calling maintainMetrics explicitly deletes expired rows while keeping retained samples intact.
  reopened.maintainMetrics(pastBoundary);
  assert.equal(
    (
      reopened.sqlite
        .prepare("SELECT count(*) AS count FROM metric_samples")
        .get() as { count: number }
    ).count,
    1,
  );
  const laterPoint = reopened.readMetricPoint(
    node,
    "signal",
    anchor + 2 * hour,
    pastBoundary,
  );
  assert.equal(laterPoint?.status, "available");
  const sampleRead = reopened.readMetricSample(
    node,
    "signal",
    laterPoint.sample.sampleRef,
    pastBoundary,
  );
  assert.deepEqual(sampleRead, {
    nodeId: node,
    key: "signal",
    kind: "gauge",
    unit: "pct",
    sampleRef: laterPoint.sample.sampleRef,
    observedAt: anchor + 2 * hour,
    value: 91,
    provenance: {
      observerId: "router",
      collectorId: "network",
      collectorVersion: "1.2.3",
      observedAt: anchor + 2 * hour,
    },
  });
});

void it("preserves same-millisecond order, deduplicates envelopes, handles resets and rejects expired late samples", (t) => {
  const start = Date.UTC(2025, 0, 1);
  const cutoff = start + hour;
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const counter = (at: number, value: number, envelopeId = String(at)) =>
    sample(
      at,
      { key: "net.rx", kind: "counter", unit: "bytes", value },
      { envelopeId },
    );

  const before = counter(start, 70, "env-0");
  const sameMsSecond = counter(start + 15 * 60_000, 110, "env-b");
  const sameMsFirst = counter(start + 15 * 60_000, 95, "env-a");
  const reset = counter(start + 30 * 60_000, 7, "env-reset");
  const zeroAdvance = counter(cutoff, 7, "env-zero");
  const tooOld = counter(start - 400 * day, 999, "env-expired");

  // Out-of-order ingestion: env-b arrives before env-a at the exact same millisecond.
  assert.deepEqual(
    db.appendObservations([zeroAdvance, sameMsSecond, before], cutoff),
    [before, sameMsSecond, zeroAdvance],
  );
  assert.equal(db.appendObservation(sameMsFirst, cutoff), true);
  assert.equal(db.appendObservation(reset, cutoff), true);
  // Duplicate delivery is ignored.
  assert.equal(db.appendObservation(reset, cutoff), false);
  assert.equal(db.appendObservation(sameMsFirst, cutoff), false);
  // Samples older than 365 days at ingest time are ignored by the metric store.
  assert.equal(db.appendObservation(tooOld, cutoff), true);

  const node = db.nodeIdForObserver("router");
  assert.ok(node);

  const raw = db.readMetricWindow(node, "net.rx", {
    from: start,
    at: cutoff,
    now: cutoff,
  });
  assert.equal(raw?.status, "available");
  assert.equal(raw.delta, 47);
  assert.equal(raw.segments.length, 1);
  const seg = raw.segments[0]!;
  assert.equal(seg.granularity, "raw");
  assert.deepEqual(
    seg.points.map(({ observedAt, value, delta }) => ({
      observedAt,
      value,
      delta,
    })),
    [
      { observedAt: before.observedAt, value: 70, delta: undefined },
      { observedAt: sameMsFirst.observedAt, value: 95, delta: 25 },
      { observedAt: sameMsSecond.observedAt, value: 110, delta: 15 },
      { observedAt: reset.observedAt, value: 7, delta: 7 },
      { observedAt: zeroAdvance.observedAt, value: 7, delta: 0 },
    ],
  );

  // Point read at the shared millisecond picks env-b (last in deterministic order).
  const sharedPoint = db.readMetricPoint(
    node,
    "net.rx",
    sameMsFirst.observedAt,
    cutoff,
  );
  assert.equal(sharedPoint?.status, "available");
  assert.equal(sharedPoint.sample.value, 110);
  assert.equal(sharedPoint.sample.sampleRef, seg.points[2]!.sampleRef);

  // Single-sample lookups preserve exact per-sample delta and reject mismatched keys/nodes.
  const resetSample = db.readMetricSample(
    node,
    "net.rx",
    seg.points[3]!.sampleRef,
    cutoff,
  );
  assert.equal(resetSample?.delta, 7);
  const zeroSample = db.readMetricSample(
    node,
    "net.rx",
    seg.points[4]!.sampleRef,
    cutoff,
  );
  assert.equal(zeroSample?.delta, 0);
  assert.equal(
    db.readMetricSample(node, "other.key", seg.points[3]!.sampleRef, cutoff),
    undefined,
  );
  assert.equal(
    db.readMetricSample(
      "n99999999",
      "net.rx",
      seg.points[3]!.sampleRef,
      cutoff,
    ),
    undefined,
  );

  // Provable zero delta when joining mid-window with 2 equal counter samples, vs 1 sample insufficient.
  db.appendObservation(
    sample(
      start + 1000,
      { key: "net.tx", kind: "counter", unit: "bytes", value: 500 },
      { envelopeId: "tx-1" },
    ),
    cutoff,
  );
  const singleCounter = db.readMetricWindow(node, "net.tx", {
    from: start,
    at: cutoff,
    now: cutoff,
  });
  assert.equal(singleCounter?.status, "insufficient");
  assert.equal(singleCounter?.delta, undefined);
  assert.equal(singleCounter?.segments[0]?.points.length, 1);

  db.appendObservation(
    sample(
      start + 2000,
      { key: "net.tx", kind: "counter", unit: "bytes", value: 500 },
      { envelopeId: "tx-2" },
    ),
    cutoff,
  );
  const zeroDeltaWindow = db.readMetricWindow(node, "net.tx", {
    from: start,
    at: cutoff,
    now: cutoff,
  });
  assert.equal(zeroDeltaWindow?.status, "available");
  assert.equal(zeroDeltaWindow?.delta, 0);
  assert.deepEqual(zeroDeltaWindow?.gaps, [
    { from: start, to: start + 1000 },
    { from: start + 2000, to: cutoff },
  ]);

  // Using predecessor before window start produces delta for the first point inside window.
  const subWindow = db.readMetricWindow(node, "net.rx", {
    from: sameMsFirst.observedAt,
    at: reset.observedAt,
    now: cutoff,
  });
  assert.equal(subWindow?.status, "available");
  assert.equal(subWindow?.delta, 47);
  assert.deepEqual(subWindow?.gaps, []);
});

void it("migrates legacy rowid metric tables and replays pre-existing metric_hours without faking gauge point reads", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "enoki-legacy-metrics-"));
  const dbPath = join(directory, "legacy.db");
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const start = Date.UTC(2025, 0, 1);
  // Build a realistic pre-Ticket-02 SQLite database with ROWID metric_samples,
  // legacy metric_hours, legacy observations (no collector_version column), and user_version = 1.
  const old = new DatabaseSync(dbPath);
  old.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE edge_tokens (observer_id TEXT NOT NULL PRIMARY KEY, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL) STRICT;
    CREATE TABLE observations (observer_id TEXT NOT NULL, envelope_id TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY (observer_id, envelope_id)) STRICT;
    CREATE TABLE topology_nodes (id INTEGER PRIMARY KEY, alias_of INTEGER REFERENCES topology_nodes(id)) STRICT;
    CREATE TABLE topology_identities (identity TEXT PRIMARY KEY NOT NULL, node_id INTEGER NOT NULL REFERENCES topology_nodes(id)) STRICT;
    CREATE TABLE topology_intervals (observer_id TEXT NOT NULL, collector_id TEXT NOT NULL, envelope_id TEXT NOT NULL, valid_from INTEGER NOT NULL, valid_to INTEGER NOT NULL, output TEXT NOT NULL, collector_version TEXT, PRIMARY KEY (observer_id, collector_id, valid_from, envelope_id)) STRICT;
    CREATE TABLE attribute_confirmations (node_id INTEGER NOT NULL, key TEXT NOT NULL, authority TEXT NOT NULL, value TEXT NOT NULL, observer_id TEXT NOT NULL, collector_id TEXT NOT NULL, collector_version TEXT NOT NULL, envelope_id TEXT NOT NULL, observed_at INTEGER NOT NULL) STRICT;
    CREATE TABLE metric_series (id INTEGER PRIMARY KEY, observer_id TEXT NOT NULL, collector_id TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, unit TEXT NOT NULL, first_at INTEGER NOT NULL, UNIQUE (observer_id, collector_id, key, kind, unit)) STRICT;
    CREATE TABLE metric_samples (series_id INTEGER NOT NULL REFERENCES metric_series(id), observed_at INTEGER NOT NULL, envelope_id TEXT NOT NULL, sample_index INTEGER NOT NULL, value REAL NOT NULL, previous_value REAL, PRIMARY KEY (series_id, observed_at, envelope_id, sample_index)) STRICT;
    CREATE INDEX metric_samples_by_age ON metric_samples(observed_at);
    CREATE TABLE metric_hours (series_id INTEGER NOT NULL REFERENCES metric_series(id), hour_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (series_id, hour_at)) STRICT;
    CREATE INDEX metric_hours_by_age ON metric_hours(hour_at);

    INSERT INTO topology_nodes VALUES (1, NULL);
    INSERT INTO topology_identities VALUES ('observer:router', 1);
    INSERT INTO metric_series VALUES (1, 'router', 'network', 'signal', 'gauge', 'pct', ${start});
    INSERT INTO metric_series VALUES (2, 'router', 'network', 'net.rx', 'counter', 'bytes', ${start});
    INSERT INTO metric_series VALUES (3, 'router', 'network', 'net.uncertain', 'counter', 'bytes', ${start});

    -- Hour 1 (compacted legacy gauge, counter, and uncertain counter)
    INSERT INTO metric_hours VALUES (1, ${start + hour}, '${JSON.stringify({ kind: "gauge", count: 2, lastAt: start + 1.75 * hour, min: 6, avg: 8, max: 10 })}');
    INSERT INTO metric_hours VALUES (2, ${start + hour}, '${JSON.stringify({ kind: "counter", count: 2, first: { observedAt: start + 1.25 * hour, envelopeId: "c1", sampleIndex: 0, value: 100, previousValue: 70 }, last: { observedAt: start + 1.75 * hour, envelopeId: "c2", sampleIndex: 0, value: 132 }, delta: 62, uncertain: false })}');
    INSERT INTO metric_hours VALUES (3, ${start + hour}, '${JSON.stringify({ kind: "counter", count: 4, first: { observedAt: start + 1.1 * hour, envelopeId: "u1", sampleIndex: 0, value: 10, previousValue: null }, last: { observedAt: start + 1.9 * hour, envelopeId: "u4", sampleIndex: 0, value: 40 }, delta: 0, uncertain: true })}');

    -- Raw samples starting at hour 2.5 (which was 10 days old before upgrade!)
    INSERT INTO observations VALUES ('router', 'raw-1', ${start + 2.5 * hour});
    INSERT INTO observations VALUES ('router', 'raw-topo', ${start + 2.75 * hour});
    INSERT INTO observations VALUES ('router', 'raw-bare', ${start + 3 * hour});
    INSERT INTO attribute_confirmations VALUES (1, 'sys.name', 'self', '"router"', 'router', 'network', '0.9.0', 'raw-1', ${start + 2.5 * hour});
    INSERT INTO topology_intervals VALUES ('router', 'network', 'raw-topo', ${start + 2.75 * hour}, ${start + 3 * hour}, '{}', '0.9.1');
    INSERT INTO metric_samples VALUES (1, ${start + 2.5 * hour}, 'raw-1', 0, 30, NULL);
    INSERT INTO metric_samples VALUES (1, ${start + 2.75 * hour}, 'raw-topo', 0, 31, NULL);
    INSERT INTO metric_samples VALUES (1, ${start + 3 * hour}, 'raw-bare', 0, 32, NULL);
    INSERT INTO metric_samples VALUES (2, ${start + 2.5 * hour}, 'raw-1', 0, 142, 132);
  `);
  old.close();

  const tenDaysLater = start + 10 * day;
  const db = openDatabase(dbPath, () => tenDaysLater);
  t.after(() => db.close());

  // PRAGMA user_version must remain untouched.
  assert.equal(db.sqlite.prepare("PRAGMA user_version").get()?.user_version, 1);

  // metric_samples was rebuilt to WITHOUT ROWID and metric_samples_by_age removed.
  const tableSql = (
    db.sqlite
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'metric_samples'",
      )
      .get() as { sql: string }
  ).sql;
  assert.match(tableSql, /WITHOUT\s+ROWID/iu);
  assert.equal(
    db.sqlite
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'metric_samples_by_age'",
      )
      .get(),
    undefined,
  );

  // Backfilled collector_version from attribute_confirmations is readable via sampleRef.
  const node = db.nodeIdForObserver("router");
  assert.ok(node);
  const rawSample = db.readMetricSample(
    node,
    "signal",
    encodeMetricSampleRef(1, start + 2.5 * hour, "raw-1", 0),
    tenDaysLater,
  );
  assert.equal(rawSample?.value, 30);
  assert.equal(rawSample?.provenance.collectorVersion, "0.9.0");
  assert.equal(
    db.readMetricSample(
      node,
      "signal",
      encodeMetricSampleRef(1, start + 2.75 * hour, "raw-topo", 0),
      tenDaysLater,
    )?.provenance.collectorVersion,
    "0.9.1",
  );
  assert.equal(
    db.readMetricSample(
      node,
      "signal",
      encodeMetricSampleRef(1, start + 3 * hour, "raw-bare", 0),
      tenDaysLater,
    )?.provenance.collectorVersion,
    "",
  );

  // Uncertain legacy counter hour reports insufficient without delta.
  assert.deepEqual(
    db.readMetricPoint(node, "net.uncertain", start + 1.5 * hour, tenDaysLater),
    {
      key: "net.uncertain",
      kind: "counter",
      unit: "bytes",
      status: "insufficient",
      reason: "hourly_summary_only",
      retainedFrom: tenDaysLater - 365 * day,
      hourlySummary: {
        hourFrom: start + hour,
        hourTo: start + 2 * hour,
      },
    },
  );
  assert.equal(
    db.readMetricWindow(node, "net.uncertain", {
      from: start + hour,
      at: start + 2 * hour,
      now: tenDaysLater,
    })?.status,
    "insufficient",
  );

  // Gauge point read inside the legacy hourly-only range must NOT fabricate hour.avg.
  assert.equal(
    db.readLatestMetric(node, "signal", start + 1.5 * hour, tenDaysLater),
    undefined,
  );
  const gaugeHourlyPoint = db.readMetricPoint(
    node,
    "signal",
    start + 1.5 * hour,
    tenDaysLater,
  );
  assert.deepEqual(gaugeHourlyPoint, {
    key: "signal",
    kind: "gauge",
    unit: "pct",
    status: "insufficient",
    reason: "hourly_summary_only",
    retainedFrom: tenDaysLater - 365 * day,
    hourlySummary: {
      hourFrom: start + hour,
      hourTo: start + 2 * hour,
      min: 6,
      avg: 8,
      max: 10,
    },
  });

  // Mixed legacy window combines complete metric_hours before raw samples with raw samples after.
  const mixedGauge = db.readMetricWindow(node, "signal", {
    from: start + 0.5 * hour,
    at: start + 2.5 * hour,
    now: tenDaysLater,
  });
  assert.equal(mixedGauge?.status, "available");
  assert.deepEqual(mixedGauge.segments, [
    {
      granularity: "hour",
      from: start + hour,
      to: start + 2 * hour,
      points: [{ from: start + hour, min: 6, avg: 8, max: 10 }],
    },
    {
      granularity: "raw",
      from: start + 2.5 * hour,
      to: start + 2.5 * hour,
      points: [
        {
          sampleRef: encodeMetricSampleRef(1, start + 2.5 * hour, "raw-1", 0),
          observedAt: start + 2.5 * hour,
          value: 30,
        },
      ],
    },
  ]);
  assert.deepEqual(mixedGauge.gaps, [
    { from: start + 0.5 * hour, to: start + hour },
    { from: start + 2 * hour, to: start + 2.5 * hour },
  ]);

  const mixedCounter = db.readMetricWindow(node, "net.rx", {
    from: start + hour,
    at: start + 2.5 * hour,
    now: tenDaysLater,
  });
  assert.equal(mixedCounter?.status, "available");
  assert.equal(mixedCounter.delta, 72);

  // Window summaries match full windows across uncertain, mixed, partial, and expired ranges.
  for (const [metricKey, range] of [
    [
      "net.uncertain",
      { from: start + hour, at: start + 2 * hour, now: tenDaysLater },
    ],
    [
      "signal",
      { from: start + 0.5 * hour, at: start + 2.5 * hour, now: tenDaysLater },
    ],
    [
      "net.rx",
      { from: start + hour, at: start + 2.5 * hour, now: tenDaysLater },
    ],
    [
      "signal",
      { from: start + 1.1 * hour, at: start + 1.9 * hour, now: tenDaysLater },
    ],
    [
      "signal",
      {
        from: start + hour,
        at: start + 2 * hour,
        now: start + hour + 365 * day + 1,
      },
    ],
  ] as const) {
    const full = db.readMetricWindow(node, metricKey, range);
    const summary = db.readMetricWindowSummary(node, metricKey, range);
    assert.ok(full !== undefined && summary !== undefined);
    assert.equal(summary.status, full.status);
    assert.equal(summary.delta, full.delta);
    assert.equal(summary.latestAt, full.latestAt);
    assert.deepEqual(summary.gaps, full.gaps);
    const lastRaw = full.segments
      .filter((segment) => segment.granularity === "raw")
      .at(-1)
      ?.points.at(-1);
    assert.deepEqual(
      summary.lastRawProvenance,
      lastRaw === undefined
        ? undefined
        : db.readMetricSample(node, metricKey, lastRaw.sampleRef, range.now)
            ?.provenance,
    );
  }

  // Partial hour inside legacy metric_hours stays insufficient.
  const partialHour = db.readMetricWindow(node, "signal", {
    from: start + 1.1 * hour,
    at: start + 1.9 * hour,
    now: tenDaysLater,
  });
  assert.equal(partialHour?.status, "insufficient");
  assert.deepEqual(partialHour?.segments, []);

  // Legacy metric_hours expire cleanly at 365 days + 1ms.
  const hourBoundary = start + hour + 365 * day;
  assert.equal(
    db.readMetricWindow(node, "signal", {
      from: start + hour,
      at: start + 2 * hour,
      now: hourBoundary,
    })?.status,
    "available",
  );
  const expiredHour = db.readMetricWindow(node, "signal", {
    from: start + hour,
    at: start + 2 * hour,
    now: hourBoundary + 1,
  });
  assert.equal(expiredHour?.status, "insufficient");
  assert.deepEqual(expiredHour?.segments, []);
});

void it("reads lightweight metric series and bucketed aggregates inside read snapshots across resets, gaps, and legacy hours", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "enoki-metric-buckets-"));
  const dbPath = join(directory, "buckets.db");
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const start = Date.UTC(2025, 0, 1);
  const db = openDatabase(dbPath, () => start + 4 * hour);
  t.after(() => db.close());

  const pushCounter = (at: number, value: number, id = String(at)) =>
    db.appendObservation(
      sample(
        at,
        { key: "net.rx", kind: "counter", unit: "bytes", value },
        { envelopeId: id },
      ),
      at,
    );
  const pushGauge = (at: number, value: number, id = String(at)) =>
    db.appendObservation(
      sample(
        at,
        { key: "cpu.temp", kind: "gauge", unit: "celsius", value },
        { envelopeId: id },
      ),
      at,
    );

  // Baseline at exact window start (excluded from bucket 0) + samples across 4 hours with a gap in hour 2 and reset in hour 3.
  pushCounter(start, 1000, "c0");
  pushCounter(start + 30 * 60_000, 1300, "c1"); // +300 in bucket 0
  pushCounter(start + hour, 1600, "c2"); // +300 in bucket 0 (boundary at bTo)
  // Bucket 1 (hour..2h): gap!
  pushCounter(start + 2.5 * hour, 200, "c3"); // reset -> delta 200 in bucket 2
  pushCounter(start + 3 * hour, 350, "c4"); // +150 in bucket 2 -> total 350
  pushCounter(start + 4 * hour, 950, "c5"); // +600 in bucket 3

  pushGauge(start + 0.5 * hour, 40, "g1");
  pushGauge(start + 0.75 * hour, 60, "g2"); // bucket 0 avg = 50
  pushGauge(start + 3.5 * hour, 0, "g3"); // true zero in bucket 3

  const node = db.nodeIdForObserver("router");
  assert.ok(node);

  const at = start + 4 * hour;
  const results = db.withReadSnapshot(() => {
    const rawSeries = db.readMetricSeries(node, "net.rx", {
      from: start,
      at,
      now: at,
    });
    const deltaBuckets = db.readMetricBuckets(node, "net.rx", {
      from: start,
      at,
      now: at,
      bucketSeconds: 3600,
      transform: "delta",
      scale: 8,
    });
    const rateBuckets = db.readMetricBuckets(node, "net.rx", {
      from: start,
      at,
      now: at,
      bucketSeconds: 3600,
      transform: "rate",
      scale: 8,
    });
    const cumBuckets = db.readMetricBuckets(node, "net.rx", {
      from: start,
      at,
      now: at,
      bucketSeconds: 3600,
      transform: "cumulative_delta",
      scale: 1,
    });
    const gaugeBuckets = db.readMetricBuckets(node, "cpu.temp", {
      from: start,
      at,
      now: at,
      bucketSeconds: 3600,
      transform: "raw",
      scale: 1,
    });
    return { rawSeries, deltaBuckets, rateBuckets, cumBuckets, gaugeBuckets };
  });

  assert.equal(results.rawSeries?.samples.length, 6);
  assert.equal(results.rawSeries?.delta, 1550);
  assert.deepEqual(results.deltaBuckets?.buckets, [
    [start, start + hour, 4800],
    [start + hour, start + 2 * hour, null],
    [start + 2 * hour, start + 3 * hour, 2800],
    [start + 3 * hour, start + 4 * hour, 4800],
  ]);
  assert.deepEqual(results.rateBuckets?.buckets, [
    [start, start + hour, (600 / 3600) * 8],
    [start + hour, start + 2 * hour, null],
    [start + 2 * hour, start + 3 * hour, (350 / 3600) * 8],
    [start + 3 * hour, start + 4 * hour, (600 / 3600) * 8],
  ]);
  assert.deepEqual(results.cumBuckets?.buckets, [
    [start, start + hour, 600],
    [start + hour, start + 2 * hour, null],
    [start + 2 * hour, start + 3 * hour, 950],
    [start + 3 * hour, start + 4 * hour, 1550],
  ]);
  assert.deepEqual(results.gaugeBuckets?.buckets, [
    [start, start + hour, 50],
    [start + hour, start + 2 * hour, null],
    [start + 2 * hour, start + 3 * hour, null],
    [start + 3 * hour, start + 4 * hour, 0],
  ]);
  assert.equal(db.sqlite.prepare("PRAGMA user_version").get()?.user_version, 1);
});

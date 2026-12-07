import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import type { ObservationEnvelope } from "@enoki/core";
import { openDatabase } from "@enoki/db";

function envelope(
  observerId: string,
  collectorId: string,
  envelopeId: string,
  observedAt: number,
  leaseMs: number,
  options: {
    anchors?: string[];
    attributes?: ObservationEnvelope["output"]["attributes"];
    metrics?: ObservationEnvelope["output"]["metrics"];
  } = {},
): ObservationEnvelope {
  return {
    observerId,
    collectorId,
    collectorVersion: "1",
    envelopeId,
    observedAt,
    leaseMs,
    output: {
      ...(options.anchors === undefined
        ? {}
        : { topology: { anchors: options.anchors } }),
      ...(options.attributes === undefined
        ? {}
        : { attributes: options.attributes }),
      ...(options.metrics === undefined ? {} : { metrics: options.metrics }),
    },
  };
}

void it("tracks independent per-(observerId, collectorId) leases for non-topology envelopes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-collector-leases-"));
  const dbPath = join(dir, "center.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let closedFirst = false;
  const db = openDatabase(dbPath);
  t.after(() => {
    if (!closedFirst) db.close();
  });

  const t0 = Date.UTC(2025, 4, 1);
  // Attribute-only and metric-only envelopes have no topology output.
  db.appendObservations(
    [
      envelope("edge-a", "custom:disk", "e-disk-1", t0, 60_000, {
        metrics: [
          {
            key: "disk.used_pct",
            kind: "gauge",
            unit: "pct",
            value: 42,
          },
        ],
      }),
      envelope("edge-a", "custom:dns", "e-dns-1", t0 + 10_000, 120_000, {
        attributes: { "dns.upstream": "1.1.1.1" },
      }),
    ],
    t0 + 10_000,
  );

  // Before t0: neither lease active.
  assert.deepEqual(db.readActiveCollectorLeases(t0 - 1), []);
  assert.equal(
    db.hasCollectorLeaseCovering("edge-a", "custom:disk", t0, t0 - 1),
    false,
  );

  // At t0 + 30s: both leases active and covering their respective effectiveAt times.
  assert.equal(
    db.hasCollectorLeaseCovering("edge-a", "custom:disk", t0, t0 + 30_000),
    true,
  );
  assert.equal(
    db.hasCollectorLeaseCovering(
      "edge-a",
      "custom:dns",
      t0 + 10_000,
      t0 + 30_000,
    ),
    true,
  );
  assert.equal(db.readActiveCollectorLeases(t0 + 30_000).length, 2);

  // At t0 + 60s (half-open expiry of custom:disk): disk expired, dns still active.
  assert.equal(
    db.hasCollectorLeaseCovering("edge-a", "custom:disk", t0, t0 + 59_999),
    true,
  );
  assert.equal(
    db.hasCollectorLeaseCovering("edge-a", "custom:disk", t0, t0 + 60_000),
    false,
  );
  assert.equal(
    db.hasCollectorLeaseCovering(
      "edge-a",
      "custom:dns",
      t0 + 10_000,
      t0 + 60_000,
    ),
    true,
  );
  assert.deepEqual(db.readActiveCollectorLeases(t0 + 60_000), [
    {
      observerId: "edge-a",
      collectorId: "custom:dns",
      validFrom: t0 + 10_000,
      validTo: t0 + 130_000,
    },
  ]);

  // At t0 + 130s: custom:dns also expires.
  assert.equal(
    db.hasCollectorLeaseCovering(
      "edge-a",
      "custom:dns",
      t0 + 10_000,
      t0 + 130_000,
    ),
    false,
  );
});

void it("handles successor closure, gaps, out-of-order backfill, and same-ms ties cleanly", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-collector-leases-ooo-"));
  const dbPath = join(dir, "center.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let closedFirst = false;
  const db = openDatabase(dbPath);
  t.after(() => {
    if (!closedFirst) db.close();
  });

  const t0 = Date.UTC(2025, 4, 1);

  // 1. Live envelope at t0 + 200s arrives first, earlier envelope at t0 arrives via backfill,
  // then an out-of-order mid envelope at t0 + 50s arrives after both.
  db.appendObservation(
    envelope("router", "builtin:system", "e-200", t0 + 200_000, 30_000, {
      anchors: ["wg:router"],
    }),
    t0 + 200_000,
  );
  db.appendObservation(
    envelope("router", "builtin:system", "e-0", t0, 100_000, {
      anchors: ["wg:router"],
    }),
    t0 + 200_000,
  );
  db.appendObservation(
    envelope("router", "builtin:system", "e-50", t0 + 50_000, 30_000, {
      anchors: ["wg:router"],
    }),
    t0 + 200_000,
  );

  // e-0 was trimmed at t0 + 50s when e-50 was inserted.
  // An old reading from e-0 at effectiveAt = t0 is covered at t0 + 49_999,
  // NOT covered once e-50 starts at t0 + 50s.
  assert.equal(
    db.hasCollectorLeaseCovering("router", "builtin:system", t0, t0 + 49_999),
    true,
  );
  assert.equal(
    db.hasCollectorLeaseCovering("router", "builtin:system", t0, t0 + 50_000),
    false,
  );
  // A reading confirmed at t0 + 50s is covered during [t0 + 50s, t0 + 80s).
  assert.equal(
    db.hasCollectorLeaseCovering(
      "router",
      "builtin:system",
      t0 + 50_000,
      t0 + 79_999,
    ),
    true,
  );
  // Gap [t0 + 80s, t0 + 200s) is uncovered.
  assert.equal(
    db.hasCollectorLeaseCovering(
      "router",
      "builtin:system",
      t0 + 50_000,
      t0 + 80_000,
    ),
    false,
  );
  assert.equal(
    db.hasCollectorLeaseCovering(
      "router",
      "builtin:system",
      t0 + 50_000,
      t0 + 150_000,
    ),
    false,
  );

  // 2. Same-millisecond tie on the same (observerId, collectorId, observedAt)
  // succeeds in both envelopeId arrival orders.
  db.appendObservations(
    [
      envelope("router", "builtin:network", "e-b", t0 + 300_000, 60_000),
      envelope("router", "builtin:network", "e-a", t0 + 300_000, 60_000),
    ],
    t0 + 300_000,
  );
  assert.equal(
    db.hasCollectorLeaseCovering(
      "router",
      "builtin:network",
      t0 + 300_000,
      t0 + 359_999,
    ),
    true,
  );
  assert.deepEqual(db.readActiveCollectorLeases(t0 + 330_000), [
    {
      observerId: "router",
      collectorId: "builtin:network",
      validFrom: t0 + 300_000,
      validTo: t0 + 360_000,
    },
  ]);

  db.close();
  closedFirst = true;
  const reopened = openDatabase(dbPath);
  t.after(() => reopened.close());
  assert.equal(
    reopened.hasCollectorLeaseCovering(
      "router",
      "builtin:network",
      t0 + 300_000,
      t0 + 330_000,
    ),
    true,
  );
});

void it("backfills collector_leases from existing topology_intervals when upgrading legacy tables", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-collector-leases-legacy-"));
  const dbPath = join(dir, "legacy.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const t0 = Date.UTC(2025, 4, 1);
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE topology_intervals (
      observer_id TEXT NOT NULL,
      collector_id TEXT NOT NULL,
      envelope_id TEXT NOT NULL,
      valid_from INTEGER NOT NULL,
      valid_to INTEGER NOT NULL,
      output TEXT NOT NULL,
      collector_version TEXT,
      PRIMARY KEY (observer_id, collector_id, valid_from, envelope_id)
    ) STRICT;
    INSERT INTO topology_intervals VALUES (
      'legacy-edge', 'builtin:system', 'e-1', ${t0}, ${t0 + 30_000},
      '{"anchors":["wg:legacy-edge"]}', '1'
    );
  `);
  raw.close();

  let closedFirst = false;
  const db = openDatabase(dbPath);
  t.after(() => {
    if (!closedFirst) db.close();
  });

  assert.equal(
    db.hasCollectorLeaseCovering(
      "legacy-edge",
      "builtin:system",
      t0,
      t0 + 15_000,
    ),
    true,
  );
  assert.equal(
    db.hasCollectorLeaseCovering(
      "legacy-edge",
      "builtin:system",
      t0,
      t0 + 30_000,
    ),
    false,
  );
});

void it("exposes observerId and collectorId provenance on readMetricSeries and readMetricBuckets", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-metric-series-prov-"));
  const dbPath = join(dir, "center.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const db = openDatabase(dbPath);
  t.after(() => db.close());

  const t0 = Date.UTC(2025, 4, 1);
  const hour = 3_600_000;
  db.appendObservations(
    [
      envelope("edge-b", "custom:gpu", "e-1", t0, 60_000, {
        anchors: ["wg:edge-b"],
        metrics: [
          { key: "gpu.temp", kind: "gauge", unit: "celsius", value: 62 },
        ],
      }),
      envelope("edge-b", "custom:gpu", "e-2", t0 + 30_000, 60_000, {
        metrics: [
          { key: "gpu.temp", kind: "gauge", unit: "celsius", value: 65 },
        ],
      }),
    ],
    t0 + 30_000,
  );

  const nodeId = db.nodeIdForObserver("edge-b");
  assert.ok(nodeId);

  const series = db.readMetricSeries(nodeId, "gpu.temp", {
    from: t0 - 60_000,
    at: t0 + 45_000,
    now: t0 + 45_000,
  });
  assert.ok(series);
  assert.equal(series.observerId, "edge-b");
  assert.equal(series.collectorId, "custom:gpu");

  const buckets = db.readMetricBuckets(nodeId, "gpu.temp", {
    from: t0 - hour,
    at: t0 + 45_000,
    now: t0 + 45_000,
    bucketSeconds: 60,
    transform: "raw",
  });
  assert.ok(buckets);
  assert.equal(buckets.observerId, "edge-b");
  assert.equal(buckets.collectorId, "custom:gpu");
});

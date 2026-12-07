import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import type { ObservationEnvelope } from "@enoki/core";
import { openDatabase, rawRetentionMs } from "@enoki/db";

function envelope(
  observerId: string,
  observedAt: number,
  options: {
    leaseMs?: number;
    anchors?: string[];
    attributes?: ObservationEnvelope["output"]["attributes"];
    metrics?: ObservationEnvelope["output"]["metrics"];
  } = {},
): ObservationEnvelope {
  return {
    observerId,
    collectorId: "builtin:system",
    collectorVersion: "1",
    envelopeId: `${observerId}-${observedAt}-${Math.random()}`,
    observedAt,
    leaseMs: options.leaseMs ?? 60_000,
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

void it("supports reentrant read snapshots, rolls back errors, and avoids nested metric maintenance", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-snapshot-"));
  const dbPath = join(dir, "center.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const db = openDatabase(dbPath);
  t.after(() => db.close());
  db.sqlite.exec("PRAGMA journal_mode = WAL");

  const t0 = Date.UTC(2025, 0, 1);
  const tOld = t0 - 10 * 86_400_000;
  db.appendObservation(
    envelope("router", tOld, {
      metrics: [
        { key: "sys.uptime_seconds", kind: "gauge", unit: "s", value: 10 },
      ],
    }),
    tOld,
  );
  db.appendObservation(
    envelope("router", t0, {
      metrics: [
        { key: "sys.uptime_seconds", kind: "gauge", unit: "s", value: 20 },
      ],
    }),
    t0,
  );
  const nodeId = db.nodeIdForObserver("router");
  assert.ok(nodeId);

  // Nested snapshots read 365-day retained samples cleanly and enforce expiry on read without write maintenance.
  const queryAt = t0 + 3_600_000;
  const atBoundary = t0 + rawRetentionMs;
  const nestedAtBoundary = db.withReadSnapshot(() =>
    db.withReadSnapshot(() =>
      db.readLatestMetric(nodeId, "sys.uptime_seconds", queryAt, atBoundary),
    ),
  );
  assert.equal(nestedAtBoundary?.value, 20);

  const pastBoundary = atBoundary + 1;
  const expiredInsideSnapshot = db.withReadSnapshot(() =>
    db.withReadSnapshot(() =>
      db.readLatestMetric(nodeId, "sys.uptime_seconds", queryAt, pastBoundary),
    ),
  );
  assert.equal(expiredInsideSnapshot, undefined);

  // Opening a write transaction inside a read snapshot is rejected.
  assert.throws(() => {
    db.withReadSnapshot(() => {
      db.transact(() => {});
    });
  }, /Cannot open write transaction inside read snapshot/u);

  // Explicit maintenance outside a snapshot deletes expired rows cleanly.
  db.maintainMetrics(pastBoundary);
  assert.equal(
    db.withReadSnapshot(() =>
      db.readLatestMetric(nodeId, "sys.uptime_seconds", queryAt, pastBoundary),
    ),
    undefined,
  );

  db.transact(() => {
    const insideWrite = db.withReadSnapshot(() =>
      db.nodeIdForObserver("router"),
    );
    assert.equal(insideWrite, nodeId);
  });

  // Errors inside a snapshot must roll back cleanly so subsequent transactions succeed.
  assert.throws(() => {
    db.withReadSnapshot(() => {
      throw new Error("boom");
    });
  }, /boom/u);

  // Snapshot isolates concurrent committed writes from another connection in WAL mode.
  const observed = db.withReadSnapshot(() => {
    const before = db.readNodeAttributeAt(nodeId, "sys.hostname", t0 + 100);
    const writer = openDatabase(dbPath);
    try {
      writer.appendObservation(
        envelope("router", t0 + 50, {
          attributes: { "sys.hostname": "edge-gw" },
        }),
        t0 + 50,
      );
    } finally {
      writer.close();
    }
    const during = db.readNodeAttributeAt(nodeId, "sys.hostname", t0 + 100);
    return { before, during };
  });
  assert.equal(observed.before, undefined);
  assert.equal(observed.during, undefined);
  assert.equal(
    db.readNodeAttributeAt(nodeId, "sys.hostname", t0 + 100)?.value,
    "edge-gw",
  );
});

void it("reads rule revisions at a time, tracks lifecycle bounds, and resolves single-node attributes and online state", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());

  const t0 = Date.UTC(2025, 0, 1);
  assert.equal(db.readRuleAt("probes/a.ts", t0), undefined);
  assert.equal(db.readRuleLifespan("probes/a.ts", t0), undefined);

  const r1 = db.activateRule("probes/a.ts", t0 + 100, {
    path: "probes/a.ts",
    source: "v1",
    hash: "h1",
    javascript: "v1",
    binding: {
      kind: "probe",
      header: { name: "A", source: "router", ttlSeconds: 60 },
      sourceId: "n00000001",
      refs: {},
    },
  });
  assert.ok(r1);

  assert.equal(db.readRuleAt("probes/a.ts", t0 + 50), undefined);
  assert.deepEqual(db.readRuleLifespan("probes/a.ts", t0 + 50), {
    firstActivatedAt: t0 + 100,
  });

  const r2 = db.activateRule("probes/a.ts", t0 + 200, {
    path: "probes/a.ts",
    source: "v2",
    hash: "h2",
    javascript: "v2",
    binding: {
      kind: "probe",
      header: { name: "A", source: "router", ttlSeconds: 60 },
      sourceId: "n00000001",
      refs: {},
    },
  });
  assert.ok(r2);
  db.activateRule("probes/a.ts", t0 + 300);

  const at150 = db.readRuleAt("probes/a.ts", t0 + 150);
  assert.equal(at150?.revisionId, r1.revisionId);
  assert.equal(at150?.endedAt, t0 + 200);

  const at250 = db.readRuleAt("probes/a.ts", t0 + 250);
  assert.equal(at250?.revisionId, r2.revisionId);
  assert.equal(at250?.endedAt, t0 + 300);

  assert.equal(db.readRuleAt("probes/a.ts", t0 + 300), undefined);
  assert.deepEqual(db.readRuleLifespan("probes/a.ts", t0 + 300), {
    firstActivatedAt: t0 + 100,
    latestEndedAt: t0 + 300,
  });

  // Single-node onlineState and attribute resolution.
  db.appendObservation(
    envelope("router", t0, {
      leaseMs: 100,
      anchors: ["wg:router"],
      attributes: { "sys.hostname": "r1", "sys.lifecycle": "ephemeral" },
    }),
    t0,
  );
  const nodeId = db.nodeIdForObserver("router");
  assert.ok(nodeId);
  assert.equal(db.readNodeOnlineStateAt(nodeId, t0 - 1), "unmanaged");
  assert.equal(db.readNodeOnlineStateAt(nodeId, t0 + 50), "up");
  assert.equal(db.readNodeOnlineStateAt(nodeId, t0 + 100), "asleep");
  assert.equal(db.readNodeAttributeAt(nodeId, "sys.hostname", t0)?.value, "r1");
  assert.equal(
    db.readNodeAttributeAt(nodeId, "sys.hostname", t0 - 1),
    undefined,
  );
});

void it("increments writeGeneration monotonically on committed transactions only", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-writegen-"));
  const dbPath = join(dir, "center.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const db = openDatabase(dbPath);
  t.after(() => db.close());

  const initial = db.writeGeneration();
  assert.equal(Number.isInteger(initial), true);
  assert.equal(db.isWriting(), false);

  db.withReadSnapshot(() => {
    assert.equal(db.isWriting(), false);
    db.readObservations(Date.UTC(2025, 0, 1));
  });
  assert.equal(db.writeGeneration(), initial);

  assert.throws(() => {
    db.transact(() => {
      assert.equal(db.isWriting(), true);
      throw new Error("abort transaction");
    });
  }, /abort transaction/);
  assert.equal(db.isWriting(), false);
  assert.equal(db.writeGeneration(), initial);

  db.transact(() => {
    assert.equal(db.isWriting(), true);
  });
  assert.equal(db.isWriting(), false);
  assert.equal(db.writeGeneration(), initial + 1);

  const t0 = Date.UTC(2025, 0, 1);
  assert.equal(
    db.appendObservation(
      envelope("router", t0, {
        leaseMs: 60_000,
        anchors: ["wg:router"],
      }),
      t0,
    ),
    true,
  );
  assert.equal(db.writeGeneration(), initial + 2);

  db.appendObservations(
    [
      envelope("router", t0 + 10_000, {
        leaseMs: 60_000,
        anchors: ["wg:router"],
      }),
    ],
    t0 + 10_000,
  );
  assert.equal(db.writeGeneration(), initial + 3);

  const routerId = db.nodeIdForObserver("router");
  assert.ok(routerId);

  let expectedGen = initial + 3;
  db.writeGuardrail(
    routerId,
    { pointer: ["check wan"], taboo: [] },
    t0 + 11_000,
  );
  assert.equal(db.writeGeneration(), ++expectedGen);

  db.activateRule("probes/g.ts", t0 + 12_000, {
    path: "probes/g.ts",
    source: "s",
    hash: "hg",
    javascript: "s",
    binding: {
      kind: "probe",
      header: { name: "G", source: "router", ttlSeconds: 60 },
      sourceId: routerId,
      refs: {},
    },
  });
  assert.equal(db.writeGeneration(), ++expectedGen);

  db.activateLens("lenses/g.ts", {
    path: "lenses/g.ts",
    source: "l",
    hash: "hl",
    javascript: "l",
    binding: {
      kind: "lens",
      scope: "global",
      blockKind: "stat",
      id: "g",
      title: "G",
      refs: {},
    },
  });
  assert.equal(db.writeGeneration(), ++expectedGen);

  db.upsertNotificationSink(
    "ops",
    { kind: "webhook", url: "http://127.0.0.1:9999/hook" },
    t0,
  );
  assert.equal(db.writeGeneration(), ++expectedGen);

  assert.equal(
    db.issueEdgeToken({ observerId: "tok-a", hash: "abc", createdAt: t0 }),
    true,
  );
  assert.equal(db.writeGeneration(), ++expectedGen);
  assert.equal(db.revokeEdgeToken("tok-a"), true);
  assert.equal(db.writeGeneration(), ++expectedGen);

  assert.equal(
    db.createCase(
      {
        caseId: "case-wg",
        title: "Case",
        verdict: "open",
        nodeIds: [routerId],
      },
      t0 + 13_000,
    ),
    true,
  );
  assert.equal(db.writeGeneration(), ++expectedGen);

  // Nested writes inside an explicit transact() only increment once upon outer commit.
  db.transact(() => {
    db.writeGuardrail(
      routerId,
      { pointer: ["nested"], taboo: [] },
      t0 + 14_000,
    );
    db.deleteNotificationSink("ops");
  });
  assert.equal(db.writeGeneration(), ++expectedGen);
});

void it("summarizes online edge agent self-observation metrics and skips offline or retired observers", (t) => {
  const at = Date.UTC(2025, 0, 2, 12);
  const db = openDatabase(":memory:", () => at);
  t.after(() => db.close());

  const makeEdgeEnvelope = (
    observerId: string,
    collectorId: string,
    envelopeId: string,
    observedAt: number,
    leaseMs: number,
    options: {
      durationMs: number;
      steps?: number;
      backlogCount: number;
      backlogBytes: number;
      rttMs: number;
      successAt: number;
    },
  ): ObservationEnvelope => ({
    ...envelope(observerId, observedAt, {
      leaseMs,
      anchors: [`wg:${observerId}`],
      metrics: [
        {
          key: "edge.collector.duration_ms",
          kind: "gauge",
          unit: "ms",
          value: options.durationMs,
        },
        ...(options.steps === undefined
          ? []
          : [
              {
                key: "edge.collector.steps",
                kind: "gauge" as const,
                unit: "count" as const,
                value: options.steps,
              },
            ]),
        {
          key: "edge.buffer.backlog_count",
          kind: "gauge",
          unit: "count",
          value: options.backlogCount,
        },
        {
          key: "edge.buffer.backlog_bytes",
          kind: "gauge",
          unit: "bytes",
          value: options.backlogBytes,
        },
        {
          key: "edge.uplink.last_rtt_ms",
          kind: "gauge",
          unit: "ms",
          value: options.rttMs,
        },
        {
          key: "edge.uplink.last_success_at",
          kind: "gauge",
          unit: "count",
          value: options.successAt,
        },
      ],
    }),
    collectorId,
    envelopeId,
  });

  db.appendObservations(
    [
      makeEdgeEnvelope(
        "router",
        "builtin:system",
        "r-sys-1",
        at - 20_000,
        60_000,
        {
          durationMs: 12,
          steps: 90,
          backlogCount: 3,
          backlogBytes: 1500,
          rttMs: 18.5,
          successAt: at - 20_000,
        },
      ),
      makeEdgeEnvelope(
        "router",
        "builtin:network",
        "r-net-1",
        at - 5_000,
        60_000,
        {
          durationMs: 42,
          steps: 240,
          backlogCount: 1,
          backlogBytes: 420,
          rttMs: 9.2,
          successAt: at - 5_000,
        },
      ),
      makeEdgeEnvelope(
        "nas",
        "builtin:system",
        "n-sys-1",
        at - 10_000,
        60_000,
        {
          durationMs: 5,
          backlogCount: 0,
          backlogBytes: 0,
          rttMs: 4.1,
          successAt: at - 10_000,
        },
      ),
      makeEdgeEnvelope(
        "expired",
        "builtin:system",
        "e-sys-1",
        at - 120_000,
        10_000,
        {
          durationMs: 99,
          steps: 500,
          backlogCount: 10,
          backlogBytes: 4096,
          rttMs: 55,
          successAt: at - 120_000,
        },
      ),
    ],
    at,
  );

  const routerId = db.nodeIdForObserver("router")!;
  const nasId = db.nodeIdForObserver("nas")!;
  const summaries = db.readOnlineEdgeSelfObservations(at, at);
  assert.deepEqual(
    summaries.map((item) => item.nodeId),
    [routerId, nasId],
  );
  const routerSummary = summaries.find((item) => item.observerId === "router")!;
  assert.equal(routerSummary.bufferBacklogCount, 1);
  assert.equal(routerSummary.bufferBacklogBytes, 420);
  assert.equal(routerSummary.lastUploadRttMs, 9.2);
  assert.equal(routerSummary.lastUploadSuccessAt, at - 5_000);
  assert.deepEqual(routerSummary.collectors, [
    {
      collectorId: "builtin:network",
      durationMs: 42,
      steps: 240,
      observedAt: at - 5_000,
    },
    {
      collectorId: "builtin:system",
      durationMs: 12,
      steps: 90,
      observedAt: at - 20_000,
    },
  ]);

  db.writeRetirement({
    nodeId: nasId,
    retiredAt: at - 1000,
    snapshotAt: at - 1000,
    title: "nas",
  });
  assert.deepEqual(
    db.readOnlineEdgeSelfObservations(at, at).map((item) => item.observerId),
    ["router"],
  );
});

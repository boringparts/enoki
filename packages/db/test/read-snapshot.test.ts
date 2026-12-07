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
  assert.equal(db.readRuleAt("checks/a.ts", t0), undefined);
  assert.equal(db.readRuleLifespan("checks/a.ts", t0), undefined);

  const r1 = db.activateRule("checks/a.ts", t0 + 100, {
    path: "checks/a.ts",
    source: "v1",
    hash: "h1",
    javascript: "v1",
    binding: {
      kind: "check",
      header: { name: "A", source: "router", ttlSeconds: 60 },
      sourceId: "n00000001",
      refs: {},
    },
  });
  assert.ok(r1);

  assert.equal(db.readRuleAt("checks/a.ts", t0 + 50), undefined);
  assert.deepEqual(db.readRuleLifespan("checks/a.ts", t0 + 50), {
    firstActivatedAt: t0 + 100,
  });

  const r2 = db.activateRule("checks/a.ts", t0 + 200, {
    path: "checks/a.ts",
    source: "v2",
    hash: "h2",
    javascript: "v2",
    binding: {
      kind: "check",
      header: { name: "A", source: "router", ttlSeconds: 60 },
      sourceId: "n00000001",
      refs: {},
    },
  });
  assert.ok(r2);
  db.activateRule("checks/a.ts", t0 + 300);

  const at150 = db.readRuleAt("checks/a.ts", t0 + 150);
  assert.equal(at150?.revisionId, r1.revisionId);
  assert.equal(at150?.endedAt, t0 + 200);

  const at250 = db.readRuleAt("checks/a.ts", t0 + 250);
  assert.equal(at250?.revisionId, r2.revisionId);
  assert.equal(at250?.endedAt, t0 + 300);

  assert.equal(db.readRuleAt("checks/a.ts", t0 + 300), undefined);
  assert.deepEqual(db.readRuleLifespan("checks/a.ts", t0 + 300), {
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

  db.activateRule("checks/g.ts", t0 + 12_000, {
    path: "checks/g.ts",
    source: "s",
    hash: "hg",
    javascript: "s",
    binding: {
      kind: "check",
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

  db.setNotificationSink("http://127.0.0.1:9999/hook");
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
    db.setNotificationSink(null);
  });
  assert.equal(db.writeGeneration(), ++expectedGen);
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import {
  decodeCaseEntryCursor,
  type NodeSurface,
  type ObservationEnvelope,
} from "@enoki/core";
import { openDatabase } from "@enoki/db";

function selfEnvelope(
  observerId: string,
  observedAt: number,
): ObservationEnvelope {
  return {
    observerId,
    collectorId: "builtin:system",
    collectorVersion: "1",
    envelopeId: `${observerId}-${observedAt}`,
    observedAt,
    leaseMs: 60_000,
    output: {
      topology: { anchors: [`wg:${observerId}`] },
      attributes: { "sys.hostname": observerId },
    },
  };
}

void it("stores stable entry IDs, paginates same-millisecond entries, and projects historical case state without altering user_version", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-knowledge-store-"));
  const dbPath = join(dir, "center.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Seed a pre-existing DB at user_version = 1 without entries_by_case_time.
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE case_files (
      case_id TEXT NOT NULL PRIMARY KEY,
      title TEXT NOT NULL,
      verdict TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      archived_at INTEGER,
      resolution TEXT
    ) STRICT;
    CREATE TABLE case_nodes (
      case_id TEXT NOT NULL REFERENCES case_files(case_id),
      node_id TEXT NOT NULL,
      PRIMARY KEY (case_id, node_id)
    ) STRICT;
    CREATE TABLE case_entries (
      id INTEGER PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES case_files(case_id),
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      at INTEGER NOT NULL
    ) STRICT;
    INSERT INTO case_files VALUES ('legacy-case', 'Legacy', 'Old verdict', 100, 100, NULL, NULL);
    INSERT INTO case_entries(id, case_id, kind, text, at) VALUES (5, 'legacy-case', 'finding', 'Preserved row', 100);
  `);
  legacy.close();

  const db = openDatabase(dbPath);
  t.after(() => db.close());

  const version = db.sqlite.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  assert.equal(version.user_version, 1);

  const indexRow = db.sqlite
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'entries_by_case_time'",
    )
    .get();
  assert.ok(indexRow);

  // Legacy entry keeps its primary-key-backed entryId.
  assert.deepEqual(db.readCaseEntry("legacy-case", "entry-5"), {
    caseId: "legacy-case",
    entryId: "entry-5",
    kind: "finding",
    text: "Preserved row",
    at: 100,
  });

  const t0 = 1_000;
  db.appendObservation(selfEnvelope("router", t0), t0);
  const nodeId = db.nodeIdForObserver("router");
  assert.ok(nodeId);

  assert.equal(db.hasObservedNodeAt(nodeId, t0 - 1), false);
  assert.equal(db.hasObservedNodeAt(nodeId, t0), true);

  assert.equal(
    db.createCase(
      {
        caseId: "wan-flap",
        title: "WAN flap",
        verdict: "Initial hypothesis",
        nodeIds: [nodeId],
      },
      t0,
    ),
    true,
  );
  assert.equal(db.hasCaseReferenceToNode(nodeId, t0 - 1), false);
  assert.equal(db.hasCaseReferenceToNode(nodeId, t0), true);

  // Three entries at the exact same millisecond t0 + 100, plus one later at t0 + 200.
  const sameMs = t0 + 100;
  const e1 = db.appendCaseEntry(
    "wan-flap",
    { kind: "hypothesis_rejected", text: "First" },
    sameMs,
  );
  const e2 = db.appendCaseEntry(
    "wan-flap",
    { kind: "finding", text: "Second" },
    sameMs,
  );
  const e3 = db.appendCaseEntry(
    "wan-flap",
    { kind: "decision", text: "Third" },
    sameMs,
  );
  const e4 = db.appendCaseEntry(
    "wan-flap",
    { kind: "finding", text: "Fourth" },
    t0 + 200,
  );
  assert.notEqual(e1, e2);
  assert.notEqual(e2, e3);

  db.writeCaseVerdict("wan-flap", "Updated verdict", t0 + 300);
  db.archiveCase(
    "wan-flap",
    "Final verdict",
    { exemption: "Verified upstream fix" },
    t0 + 400,
  );

  // Single-entry lookup checks ownership and malformed IDs.
  assert.deepEqual(db.readCaseEntry("wan-flap", e2), {
    caseId: "wan-flap",
    entryId: e2,
    kind: "finding",
    text: "Second",
    at: sameMs,
  });
  assert.equal(db.readCaseEntry("legacy-case", e2), undefined);
  assert.equal(db.readCaseEntry("wan-flap", "entry-0"), undefined);

  // Paginate in ascending (at, id) order across same-millisecond entries.
  const page1 = db.readCaseEntries("wan-flap", {
    at: t0 + 200,
    limit: 2,
  });
  assert.ok(page1);
  assert.equal(page1.from, t0);
  assert.deepEqual(
    page1.entries.map((e) => e.entryId),
    [e1, e2],
  );
  assert.ok(page1.nextCursor);

  const cursor1 = decodeCaseEntryCursor(page1.nextCursor);
  assert.ok(cursor1);
  const page2 = db.readCaseEntries("wan-flap", {
    at: t0 + 200,
    limit: 2,
    cursor: cursor1,
  });
  assert.ok(page2);
  assert.deepEqual(
    page2.entries.map((e) => e.entryId),
    [e3, e4],
  );
  assert.equal(page2.nextCursor, undefined);

  // At t0 + 100, case exists, was NOT yet archived, has 3 entries, and shows current verdictScope.
  assert.equal(db.readCase("wan-flap", t0 - 1), undefined);
  const at100 = db.readCase("wan-flap", sameMs);
  assert.ok(at100);
  assert.equal(at100.verdict, "Final verdict");
  assert.equal(at100.verdictScope, "current");
  assert.equal(at100.archivedAt, undefined);
  assert.equal(at100.resolution, undefined);
  assert.deepEqual(
    at100.entries.map((e) => e.entryId),
    [e1, e2, e3],
  );

  // Index at t0 + 100 treats wan-flap as open and omits entries/resolution unless requested.
  const compactAt100 = db.readCasesAt(sameMs, {
    includeEntries: false,
    includeResolution: false,
  });
  assert.deepEqual(
    compactAt100.map((c) => ({
      caseId: c.caseId,
      archivedAt: c.archivedAt,
      verdictScope: c.verdictScope,
    })),
    [
      { caseId: "wan-flap", archivedAt: undefined, verdictScope: "current" },
      { caseId: "legacy-case", archivedAt: undefined, verdictScope: "current" },
    ],
  );
  assert.equal("entries" in compactAt100[1]!, false);
  assert.equal("resolution" in compactAt100[1]!, false);

  const expandedAt400 = db.readCasesAt(t0 + 400, {
    nodeId,
    includeEntries: true,
    includeResolution: true,
  });
  assert.equal(expandedAt400.length, 1);
  assert.equal(expandedAt400[0]?.archivedAt, t0 + 400);
  assert.deepEqual(expandedAt400[0]?.resolution, {
    exemption: "Verified upstream fix",
  });
  assert.equal(expandedAt400[0]?.entries?.length, 4);

  // Rule reference lookup distinguishes active windows by nodeId.
  db.activateRule("checks/blackbox.ts", t0 + 50, {
    path: "checks/blackbox.ts",
    source: "",
    hash: "h1",
    javascript: "",
    binding: {
      kind: "check",
      header: {
        name: "Blackbox",
        source: nodeId,
        target: { address: "203.0.113.1" },
        ttlSeconds: 60,
      },
      sourceId: nodeId,
      targetId: "address-abc",
      targetAddress: { address: "203.0.113.1", scopeKey: "global" },
      refs: {},
    },
  });
  assert.equal(db.hasRuleReferenceToNode("address-abc", t0 + 49), false);
  assert.equal(db.hasRuleReferenceToNode("address-abc", t0 + 50), true);
  db.activateRule("checks/blackbox.ts", t0 + 150);
  assert.equal(db.hasRuleReferenceToNode("address-abc", t0 + 150), false);
});

void it("replaces frozen snapshots inside stored retirement evidence with lightweight summaries", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-retirement-snapshot-"));
  const dbPath = join(dir, "center.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const nodeId = "n00000001";
  const retiredAt = Date.UTC(2025, 0, 1, 12);
  const legacyFrozenSnapshot = {
    reason: "network_change",
    recent: [{ collectorId: "builtin:network" }],
  };
  const legacySnapshot = {
    nodeId,
    href: `/nodes/${nodeId}`,
    title: "legacy-router",
    onlineState: "offline",
    nodeCheckState: "unchecked",
    nodeIndicator: "unknown",
    claimAuthority: "self",
    lifecycle: "retired",
    lanScopes: [],
    addresses: [],
    attributes: {},
    attributeRevisions: {},
    topologyConflicts: [],
    checks: [],
    disconnectionRecords: [
      {
        kind: "disconnectionRecord",
        observedAt: retiredAt - 10_000,
        observerId: "router",
        nodeId,
        startedAt: retiredAt - 30_000,
        recoveredAt: retiredAt - 10_000,
        frozenSnapshot: legacyFrozenSnapshot,
      },
    ],
  } as unknown as NodeSurface;

  const first = openDatabase(dbPath);
  first.writeRetirement({
    nodeId,
    retiredAt,
    snapshotAt: retiredAt,
    title: "legacy-router",
  });
  first.freezeRetirementSnapshot(nodeId, legacySnapshot);
  first.close();

  const reopened = openDatabase(dbPath);
  t.after(() => reopened.close());
  const snapshot = reopened.readRetirementSnapshot(nodeId);
  assert.ok(snapshot?.disconnectionRecords);
  assert.equal("nodeCheckState" in snapshot, false);
  assert.equal(snapshot.nodeIndicator, "unmanaged");
  assert.deepEqual(snapshot.activeAlerts, []);
  const [record] = snapshot.disconnectionRecords;
  assert.ok(record);
  assert.equal("frozenSnapshot" in record, false);
  assert.match(record.eventRef, /^te_/u);
  assert.deepEqual(record.snapshotSummary, {
    bytes: Buffer.byteLength(JSON.stringify(legacyFrozenSnapshot)),
    entries: 1,
  });
});

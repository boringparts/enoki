import assert from "node:assert/strict";
import { it } from "node:test";

import {
  decodeAttributeObservationCursor,
  decodeAttributeRevisionCursor,
  decodeTimelineCursor,
  decodeTimelineEventRef,
  encodeAttributeObservationRef,
  encodeAttributeRevisionRef,
  encodeTimelineEventRef,
  type ObservationEnvelope,
  type TimelineEventListItem,
} from "@enoki/core";
import { openDatabase } from "@enoki/db";

function makeEnvelope(
  observerId: string,
  observedAt: number,
  envelopeId: string,
  options: {
    collectorId?: string;
    collectorVersion?: string;
    leaseMs?: number;
    anchors?: string[];
    attributes?: Record<string, string | number | boolean | null>;
    neighbors?: NonNullable<
      ObservationEnvelope["output"]["topology"]
    >["neighbors"];
  } = {},
): ObservationEnvelope {
  return {
    observerId,
    collectorId: options.collectorId ?? "builtin:system",
    collectorVersion: options.collectorVersion ?? "1.0.0",
    envelopeId,
    observedAt,
    leaseMs: options.leaseMs ?? 60_000,
    output: {
      ...(options.anchors === undefined && options.neighbors === undefined
        ? {}
        : {
            topology: {
              ...(options.anchors === undefined
                ? {}
                : { anchors: options.anchors }),
              ...(options.neighbors === undefined
                ? {}
                : { neighbors: options.neighbors }),
            },
          }),
      ...(options.attributes === undefined
        ? {}
        : { attributes: options.attributes }),
    },
  };
}

void it("tracks attribute keys, observations, Q21 revision rebuilds, and collector errors in the database", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());

  const t1000 = Date.UTC(2025, 0, 1, 10, 0);
  const t1015 = Date.UTC(2025, 0, 1, 10, 15);
  const t1020 = Date.UTC(2025, 0, 1, 10, 20);

  db.appendObservation(
    makeEnvelope("router", t1000, "e-1000", {
      leaseMs: 600_000,
      anchors: ["wg:router"],
      attributes: {
        "sys.name": "A",
        "edge.collector.fault.last_error": "Probe timed out",
      },
    }),
    t1000,
  );
  db.appendObservation(
    makeEnvelope("router", t1020, "e-1020", {
      leaseMs: 600_000,
      anchors: ["wg:router"],
      attributes: {
        "sys.name": "B",
        "edge.collector.fault.last_error": null,
      },
    }),
    t1020,
  );

  const nodeId = db.nodeIdForObserver("router");
  assert.ok(nodeId);
  assert.deepEqual(db.listAttributeKeys(nodeId, t1020), [
    "edge.collector.fault.last_error",
    "sys.name",
  ]);
  assert.equal(db.firstAttributeObservationAt(nodeId, "sys.name"), t1000);
  assert.equal(
    db.firstAttributeObservationAt(nodeId, "missing.key"),
    undefined,
  );

  const rev1020Ref = encodeAttributeRevisionRef("self", t1020);
  const obs1020Ref = encodeAttributeObservationRef(
    "self",
    t1020,
    "router",
    "builtin:system",
    "e-1020",
  );
  const event1020Ref = encodeTimelineEventRef({
    kind: "attributeRevision",
    observedAt: t1020,
    nodeId,
    key: "sys.name",
    revision: {
      value: "B",
      previousValue: "A",
      firstMs: t1020,
      lastConfirmedMs: t1020,
      claimAuthority: "self",
      provenance: {
        observerId: "router",
        collectorId: "builtin:system",
        collectorVersion: "1.0.0",
        observedAt: t1020,
      },
    },
  });

  // Before backfill, both the 10:20 revision and timeline event exist.
  const beforeBackfill = db.readAttributeRevisionByRef(
    nodeId,
    "sys.name",
    t1020,
    { authority: "self", firstMs: t1020 },
  );
  assert.equal(beforeBackfill?.value, "B");
  assert.equal(beforeBackfill?.firstMs, t1020);

  // Backfill 10:15 with B: merges with 10:20 so the "from 10:20" revision disappears.
  db.appendObservation(
    makeEnvelope("router", t1015, "e-1015", {
      collectorVersion: "0.9.9",
      attributes: { "sys.name": "B" },
    }),
    t1020 + 60_000,
  );

  assert.equal(
    db.readAttributeRevisionByRef(nodeId, "sys.name", t1020, {
      authority: "self",
      firstMs: t1020,
    }),
    undefined,
  );
  assert.equal(
    db.readTimelineEvent(
      {
        kind: "attributeRevision",
        nodeId,
        key: "sys.name",
        authority: "self",
        firstMs: t1020,
      },
      t1020,
    ),
    undefined,
  );
  assert.notEqual(event1020Ref, "");

  // Reading at at=10:20 still sees B with firstMs=10:15 and lastConfirmedMs=10:20.
  const currentAt1020 = db.readNodeAttributeRevisionWithRefAt(
    nodeId,
    "sys.name",
    t1020,
  );
  assert.ok(currentAt1020);
  assert.equal(
    currentAt1020.revisionRef,
    encodeAttributeRevisionRef("self", t1015),
  );
  assert.equal(currentAt1020.revision.value, "B");
  assert.equal(currentAt1020.revision.firstMs, t1015);
  assert.equal(currentAt1020.revision.lastConfirmedMs, t1020);

  // The original 10:20 observation remains directly readable by observationRef.
  const obs1020 = db.readAttributeObservationByRef(nodeId, "sys.name", {
    authority: "self",
    observedAt: t1020,
    observerId: "router",
    collectorId: "builtin:system",
    envelopeId: "e-1020",
  });
  assert.ok(obs1020);
  assert.equal(obs1020.observationRef, obs1020Ref);
  assert.equal(obs1020.value, "B");
  assert.equal(obs1020.provenance.observedAt, t1020);

  // Paginate observations & revisions one item at a time.
  const obsPage1 = db.readAttributeObservations(nodeId, "sys.name", {
    from: t1000,
    at: t1020,
    limit: 2,
  });
  assert.equal(obsPage1.observations.length, 2);
  assert.ok(obsPage1.nextCursor);
  assert.equal(obsPage1.observations[0]?.provenance.observedAt, t1020);
  assert.equal(obsPage1.observations[1]?.provenance.observedAt, t1015);

  const obsPage2 = db.readAttributeObservations(nodeId, "sys.name", {
    from: t1000,
    at: t1020,
    limit: 2,
    cursor: decodeAttributeObservationCursor(obsPage1.nextCursor),
  });
  assert.equal(obsPage2.observations.length, 1);
  assert.equal(obsPage2.nextCursor, undefined);
  assert.equal(obsPage2.observations[0]?.provenance.observedAt, t1000);

  const revPage1 = db.readAttributeRevisions(nodeId, "sys.name", {
    from: t1000,
    at: t1020,
    limit: 1,
  });
  assert.equal(revPage1.revisions.length, 1);
  assert.equal(revPage1.revisions[0]?.firstMs, t1015);
  assert.ok(revPage1.nextCursor);
  const revPage2 = db.readAttributeRevisions(nodeId, "sys.name", {
    from: t1000,
    at: t1020,
    limit: 1,
    cursor: decodeAttributeRevisionCursor(revPage1.nextCursor),
  });
  assert.equal(revPage2.revisions.length, 1);
  assert.equal(revPage2.revisions[0]?.firstMs, t1000);
  assert.equal(revPage2.nextCursor, undefined);
  assert.notEqual(rev1020Ref, revPage1.revisions[0]?.revisionRef);
});

void it("paginates same-millisecond timeline events across all five kinds without gaps or duplicates", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());

  const sameMs = Date.UTC(2025, 2, 1, 12, 0, 0);
  const rule = db.activateRule("checks/cpu.ts", sameMs - 1000, {
    path: "checks/cpu.ts",
    source: "export default {}",
    hash: "h1",
    javascript: "exports.default = {}",
    binding: {
      kind: "check",
      header: { name: "CPU", source: "router", ttlSeconds: 60 },
      sourceId: "router",
      refs: {},
    },
  });
  assert.ok(rule);

  const attrs: Record<string, string> = {};
  for (let i = 0; i < 6; i++) attrs[`test.attr_${i}`] = `v${i}`;
  db.appendObservations(
    [
      makeEnvelope("router", sameMs, "env-1", {
        leaseMs: 60_000,
        anchors: ["wg:router"],
        attributes: attrs,
      }),
      makeEnvelope("nas", sameMs, "env-2", {
        leaseMs: 60_000,
        anchors: ["wg:nas"],
        attributes: { "sys.name": "nas" },
      }),
    ],
    sameMs,
    {
      observerId: "router",
      report: {
        startedAt: sameMs - 5000,
        recoveredAt: sameMs,
        frozenSnapshot: { carrierUp: false },
      },
    },
  );
  const routerId = db.nodeIdForObserver("router")!;
  const nasId = db.nodeIdForObserver("nas")!;

  for (let i = 0; i < 4; i++) {
    db.recordTransition({
      kind: "transitionEvent",
      observedAt: sameMs,
      checkId: i % 2 === 0 ? "cpu" : "mem",
      name: i % 2 === 0 ? "CPU" : "MEM",
      nodeId: i % 2 === 0 ? routerId : nasId,
      previousRevisionId: rule.revisionId,
      revisionId: rule.revisionId,
      before: { state: "up", detail: "ok" },
      after: { state: "down", detail: `fail-${i}` },
      transitionCause: "realityChange",
    });
  }

  assert.equal(
    db.createCase(
      {
        caseId: "c1",
        title: "Outage",
        verdict: "Investigating",
        nodeIds: [routerId],
      },
      sameMs - 100,
    ),
    true,
  );
  db.archiveCase("c1", "Resolved", { exemption: "Verified" }, sameMs);
  db.writeRetirement({
    nodeId: nasId,
    retiredAt: sameMs,
    snapshotAt: sameMs,
    title: "nas",
  });

  // Collect everything in one full page and across 2-item pages.
  const full = db.queryTimeline({
    from: sameMs - 1000,
    at: sameMs,
    limit: 100,
  });
  assert.equal(full.nextCursor, undefined);
  assert.equal(full.events.length, 14);
  const kinds = new Set(full.events.map((event) => event.kind));
  assert.deepEqual(
    [...kinds].sort(),
    [
      "attributeRevision",
      "caseArchived",
      "disconnectionRecord",
      "nodeRetired",
      "transitionEvent",
    ].sort(),
  );

  const summary = full.events.find(
    (event) => event.kind === "disconnectionRecord",
  );
  assert.ok(summary?.kind === "disconnectionRecord");
  assert.equal("frozenSnapshot" in summary, false);
  assert.equal(
    summary.eventRef,
    encodeTimelineEventRef({
      kind: "disconnectionRecord",
      observedAt: sameMs,
      observerId: "router",
      startedAt: sameMs - 5000,
      recoveredAt: sameMs,
      frozenSnapshot: { carrierUp: false },
    }),
  );
  assert.deepEqual(summary.snapshotSummary, {
    bytes: Buffer.byteLength(JSON.stringify({ carrierUp: false })),
    entries: 0,
  });
  const decoded = decodeTimelineEventRef(summary.eventRef);
  assert.ok(decoded?.kind === "disconnectionRecord");
  const detail = db.readTimelineEvent(decoded, sameMs);
  assert.ok(detail?.kind === "disconnectionRecord");
  assert.deepEqual(detail.frozenSnapshot, { carrierUp: false });

  const paged: TimelineEventListItem[] = [];
  let cursor: ReturnType<typeof decodeTimelineCursor>;
  for (;;) {
    const page = db.queryTimeline({
      from: sameMs - 1000,
      at: sameMs,
      limit: 2,
      ...(cursor === undefined ? {} : { cursor }),
    });
    assert.ok(page.events.length <= 2);
    paged.push(...page.events);
    if (page.nextCursor === undefined) break;
    cursor = decodeTimelineCursor(page.nextCursor);
    assert.ok(cursor);
  }

  assert.deepEqual(
    paged.map((event) => event.eventRef),
    full.events.map((event) => event.eventRef),
  );
  assert.equal(new Set(paged.map((e) => e.eventRef)).size, paged.length);

  // Filter by kind, check, and node.
  const transitionsForCpu = db.queryTimeline({
    from: sameMs - 1000,
    at: sameMs,
    limit: 50,
    checkId: "cpu",
  });
  assert.equal(transitionsForCpu.events.length, 2);
  assert.ok(
    transitionsForCpu.events.every(
      (event) =>
        event.kind === "transitionEvent" &&
        "checkId" in event &&
        event.checkId === "cpu",
    ),
  );

  const nasEvents = db.queryTimeline({
    from: sameMs - 1000,
    at: sameMs,
    limit: 50,
    nodeId: nasId,
  });
  assert.ok(nasEvents.events.some((event) => event.kind === "nodeRetired"));
  assert.ok(
    nasEvents.events.every((event) =>
      event.kind === "caseArchived"
        ? event.nodeIds.includes(nasId)
        : event.kind === "transitionEvent" && "alertKey" in event
          ? event.subjectNodeId === nasId
          : event.nodeId === nasId,
    ),
  );
});

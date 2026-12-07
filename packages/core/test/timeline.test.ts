import assert from "node:assert/strict";
import { it } from "node:test";

import {
  decodeTimelineCursor,
  decodeTimelineEventRef,
  encodeTimelineCursor,
  encodeTimelineEventRef,
  timelineEventDetailResponseSchema,
  timelineSurfaceSchema,
  type TimelineEvent,
  type TimelineEventEntry,
  type TimelineEventListItem,
} from "@enoki/core";

void it("encodes, decodes, and validates timeline event references, cursors, and schemas", () => {
  const baseTime = 1_735_689_600_000;
  const events: TimelineEvent[] = [
    {
      kind: "transitionEvent",
      eventId: "transition-12",
      observedAt: baseTime,
      checkId: "load",
      name: "Load",
      nodeId: "n00000001",
      previousRevisionId: 1,
      revisionId: 2,
      before: { state: "up", detail: "ok" },
      after: { state: "degraded", detail: "high" },
      transitionCause: "realityChange",
    },
    {
      kind: "transitionEvent",
      eventId: "alert-transition-42",
      observedAt: baseTime,
      alertKey: "alerts/high-temp.ts",
      alertId: "high-temp",
      alertKind: "custom",
      scope: "node",
      title: "High temperature",
      subjectNodeId: "n00000001",
      previousRevisionId: 1,
      revisionId: 2,
      fromState: "ok",
      toState: "critical",
      cause: "realityChange",
      reading: { value: 92.4, unit: { kind: "celsius" } },
      activeSince: baseTime,
    },
    {
      kind: "attributeRevision",
      observedAt: baseTime,
      nodeId: "n00000001",
      key: "sys.name",
      revision: {
        value: "router",
        previousValue: "old-router",
        firstMs: baseTime,
        lastConfirmedMs: baseTime,
        claimAuthority: "self",
        provenance: {
          observerId: "router",
          collectorId: "builtin:system",
          collectorVersion: "1.0.0",
          observedAt: baseTime,
        },
      },
    },
    {
      kind: "disconnectionRecord",
      observedAt: baseTime,
      observerId: "router",
      nodeId: "n00000001",
      startedAt: baseTime - 5000,
      recoveredAt: baseTime,
      frozenSnapshot: { reason: "carrier_lost" },
    },
    {
      kind: "nodeRetired",
      observedAt: baseTime,
      nodeId: "n00000002",
      retiredAt: baseTime,
      title: "old-nas",
      rebindTo: "n00000001",
    },
    {
      kind: "caseArchived",
      observedAt: baseTime,
      caseId: "case-1",
      title: "Outage",
      verdict: "Resolved",
      nodeIds: ["n00000001"],
    },
  ];

  const entries: TimelineEventEntry[] = events.map((event) => {
    const eventRef = encodeTimelineEventRef(event);
    const decoded = decodeTimelineEventRef(eventRef);
    assert.ok(decoded, event.kind);
    assert.equal(decoded.kind, event.kind);
    if (event.kind === "transitionEvent") {
      assert.equal(
        eventRef,
        "alertKey" in event ? "alert-transition-42" : "transition-12",
      );
      assert.equal(
        "source" in decoded ? decoded.source : undefined,
        "alertKey" in event ? "alert" : "check",
      );
    } else {
      assert.match(eventRef, /^te_[A-Za-z0-9_-]+$/u);
    }
    return { ...event, eventRef } as TimelineEventEntry;
  });
  const listEntries: TimelineEventListItem[] = events.map((event) => {
    const eventRef = encodeTimelineEventRef(event);
    if (event.kind !== "disconnectionRecord") return { ...event, eventRef };
    const { frozenSnapshot: _, ...summary } = event;
    const recent = event.frozenSnapshot.recent;
    return {
      ...summary,
      eventRef,
      snapshotSummary: {
        bytes: new TextEncoder().encode(JSON.stringify(event.frozenSnapshot))
          .byteLength,
        entries: Array.isArray(recent) ? recent.length : 0,
      },
    };
  });

  const cursor = encodeTimelineCursor(baseTime, entries[1]!.eventRef);
  assert.match(cursor, /^tc_[A-Za-z0-9_-]+$/u);
  assert.deepEqual(decodeTimelineCursor(cursor), {
    observedAt: baseTime,
    eventRef: entries[1]!.eventRef,
  });

  for (const invalidRef of [
    "",
    "transition-0",
    "transition--1",
    "transition-abc",
    "alert-transition-0",
    "alert-transition-abc",
    "te_",
    "te_not!base64",
    "te_" + Buffer.from('["unknown","a"]').toString("base64url"),
    "te_" +
      Buffer.from('["disconnectionRecord","router",200,100]').toString(
        "base64url",
      ),
    "te_" +
      Buffer.from(' ["nodeRetired", "n00000001", 100] ').toString("base64url"),
  ]) {
    assert.equal(decodeTimelineEventRef(invalidRef), undefined, invalidRef);
  }

  for (const invalidCursor of [
    "",
    "tc_",
    entries[1]!.eventRef,
    "tc_" + Buffer.from('[100,"bad"]').toString("base64url"),
    "tc_" + Buffer.from('[1.5,"transition-1"]').toString("base64url"),
  ]) {
    assert.equal(decodeTimelineCursor(invalidCursor), undefined, invalidCursor);
  }

  assert.equal(
    timelineSurfaceSchema.safeParse({
      at: baseTime,
      events: listEntries,
      nextCursor: cursor,
      coverage: {
        status: "partial",
        retainedFrom: baseTime - 365 * 86_400_000,
        gaps: [
          {
            from: baseTime - 400 * 86_400_000,
            to: baseTime - 365 * 86_400_000,
            reason: "retention",
          },
        ],
      },
    }).success,
    true,
  );

  // Collections expose disconnection summaries without inline snapshots.
  const disconnectionSummary = listEntries.find(
    (entry) => entry.kind === "disconnectionRecord",
  );
  assert.ok(disconnectionSummary?.kind === "disconnectionRecord");
  assert.equal("frozenSnapshot" in disconnectionSummary, false);
  assert.deepEqual(disconnectionSummary.snapshotSummary, {
    bytes: new TextEncoder().encode(JSON.stringify({ reason: "carrier_lost" }))
      .byteLength,
    entries: 0,
  });
  const fullDisconnection = entries.find(
    (entry) => entry.kind === "disconnectionRecord",
  );
  assert.ok(fullDisconnection?.kind === "disconnectionRecord");
  // The collection contract rejects the inline snapshot even when other fields match.
  assert.equal(
    timelineSurfaceSchema.safeParse({
      at: baseTime,
      events: [fullDisconnection],
    }).success,
    false,
  );

  for (const entry of entries) {
    assert.equal(
      timelineEventDetailResponseSchema.safeParse({
        at: baseTime,
        eventRef: entry.eventRef,
        event: entry,
      }).success,
      true,
    );
  }

  for (const entry of listEntries) {
    if (entry.kind !== "disconnectionRecord") continue;
    const detail = timelineEventDetailResponseSchema.parse({
      at: baseTime,
      eventRef: entry.eventRef,
      event: fullDisconnection,
    });
    assert.ok(detail.event.kind === "disconnectionRecord");
    assert.deepEqual(detail.event.frozenSnapshot, {
      reason: "carrier_lost",
    });
  }

  // Event entries must carry eventRef without defaulting.
  assert.equal(
    timelineSurfaceSchema.safeParse({
      at: baseTime,
      events: [events[0]],
    }).success,
    false,
  );
  assert.equal(
    timelineSurfaceSchema.safeParse({
      at: baseTime,
    }).success,
    false,
  );
});

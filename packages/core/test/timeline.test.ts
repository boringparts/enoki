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
      assert.equal(eventRef, "transition-12");
    } else {
      assert.match(eventRef, /^te_[A-Za-z0-9_-]+$/u);
    }
    return { ...event, eventRef } as TimelineEventEntry;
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
      events: entries,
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

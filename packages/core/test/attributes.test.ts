import assert from "node:assert/strict";
import { it } from "node:test";

import {
  attributeRevisionDetailResponseSchema,
  attributeRevisionsResponseSchema,
  decodeAttributeRevisionCursor,
  decodeAttributeRevisionRef,
  encodeAttributeRevisionCursor,
  encodeAttributeRevisionRef,
  isCollectorErrorAttributeKey,
  nodeAttributesCatalogSchema,
  nodeAttributeValueResponseSchema,
} from "@enoki/core";

void it("encodes, decodes, and validates attribute revision references, cursors, and schemas", () => {
  assert.equal(
    isCollectorErrorAttributeKey("edge.collector.fault.last_error"),
    true,
  );
  assert.equal(
    isCollectorErrorAttributeKey("edge.collector.route.last_error"),
    true,
  );
  assert.equal(isCollectorErrorAttributeKey("sys.hostname"), false);
  assert.equal(
    isCollectorErrorAttributeKey("edge.collector..last_error"),
    false,
  );

  const revRef = encodeAttributeRevisionRef(1_735_689_600_000);
  assert.match(revRef, /^ar_[A-Za-z0-9_-]+$/u);
  assert.deepEqual(decodeAttributeRevisionRef(revRef), {
    firstMs: 1_735_689_600_000,
  });

  const revCursor = encodeAttributeRevisionCursor(1_735_689_600_000);
  assert.deepEqual(decodeAttributeRevisionCursor(revCursor), {
    firstMs: 1_735_689_600_000,
  });

  for (const invalidRev of [
    "",
    "ar_",
    "ar_not!base64",
    "ar_" + Buffer.from('["other",1]').toString("base64url"),
    "ar_" + Buffer.from('["self",1.5]').toString("base64url"),
    "ar_" + Buffer.from(' ["self", 1] ').toString("base64url"),
  ]) {
    assert.equal(decodeAttributeRevisionRef(invalidRev), undefined, invalidRev);
  }

  assert.equal(decodeAttributeRevisionCursor(revRef), undefined);

  const provenance = {
    observerId: "router",
    collectorId: "builtin:system",
    collectorVersion: "1.0.0",
    observedAt: 1_735_689_600_000,
  };

  assert.equal(
    nodeAttributesCatalogSchema.safeParse({
      at: 1_735_689_600_000,
      nodeId: "n00000001",
      keys: [
        { key: "edge.collector.fault.last_error", isCollectorError: true },
        { key: "sys.hostname", isCollectorError: false },
      ],
    }).success,
    true,
  );

  assert.equal(
    nodeAttributeValueResponseSchema.safeParse({
      at: 1_735_689_600_000,
      nodeId: "n00000001",
      key: "sys.hostname",
      status: "available",
      revisionRef: revRef,
      value: "router",
      previousValue: null,
      firstMs: 1_735_689_600_000,
      lastConfirmedMs: 1_735_689_600_000,
      provenance,
    }).success,
    true,
  );

  assert.equal(
    nodeAttributeValueResponseSchema.safeParse({
      at: 1_735_689_500_000,
      nodeId: "n00000001",
      key: "sys.hostname",
      status: "insufficient",
      reason: "before_first_observation",
      firstObservedAt: 1_735_689_600_000,
      gaps: [
        {
          from: 1_735_689_500_000,
          to: 1_735_689_600_000,
          reason: "before_first_observation",
        },
      ],
    }).success,
    true,
  );

  assert.equal(
    attributeRevisionsResponseSchema.safeParse({
      at: 1_735_689_600_000,
      from: 1_735_689_500_000,
      nodeId: "n00000001",
      key: "sys.hostname",
      status: "available",
      gaps: [],
      revisions: [
        {
          revisionRef: revRef,
          value: "router",
          firstMs: 1_735_689_600_000,
          lastConfirmedMs: 1_735_689_600_000,
          provenance,
        },
      ],
      nextCursor: revCursor,
    }).success,
    true,
  );

  assert.equal(
    attributeRevisionDetailResponseSchema.safeParse({
      at: 1_735_689_600_000,
      nodeId: "n00000001",
      key: "sys.hostname",
      revisionRef: revRef,
      revision: {
        value: "router",
        firstMs: 1_735_689_600_000,
        lastConfirmedMs: 1_735_689_600_000,
        provenance,
      },
    }).success,
    true,
  );
});

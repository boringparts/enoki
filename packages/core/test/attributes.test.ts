import assert from "node:assert/strict";
import { it } from "node:test";

import {
  attributeObservationDetailResponseSchema,
  attributeObservationsResponseSchema,
  attributeRevisionDetailResponseSchema,
  attributeRevisionsResponseSchema,
  decodeAttributeObservationCursor,
  decodeAttributeObservationRef,
  decodeAttributeRevisionCursor,
  decodeAttributeRevisionRef,
  encodeAttributeObservationCursor,
  encodeAttributeObservationRef,
  encodeAttributeRevisionCursor,
  encodeAttributeRevisionRef,
  isCollectorErrorAttributeKey,
  nodeAttributesCatalogSchema,
  nodeAttributeValueResponseSchema,
} from "@enoki/core";

void it("encodes, decodes, and validates attribute observation and revision references, cursors, and schemas", () => {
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

  const obsRef = encodeAttributeObservationRef(
    "self",
    1_735_689_600_000,
    "router",
    "builtin:system",
    "env-1",
  );
  assert.match(obsRef, /^ao_[A-Za-z0-9_-]+$/u);
  assert.deepEqual(decodeAttributeObservationRef(obsRef), {
    authority: "self",
    observedAt: 1_735_689_600_000,
    observerId: "router",
    collectorId: "builtin:system",
    envelopeId: "env-1",
  });

  const revRef = encodeAttributeRevisionRef("neighbor", 1_735_689_600_000);
  assert.match(revRef, /^ar_[A-Za-z0-9_-]+$/u);
  assert.deepEqual(decodeAttributeRevisionRef(revRef), {
    authority: "neighbor",
    firstMs: 1_735_689_600_000,
  });

  const obsCursor = encodeAttributeObservationCursor(
    1_735_689_600_000,
    "router",
    "builtin:system",
    "env-1",
    "self",
  );
  assert.deepEqual(decodeAttributeObservationCursor(obsCursor), {
    observedAt: 1_735_689_600_000,
    observerId: "router",
    collectorId: "builtin:system",
    envelopeId: "env-1",
    authority: "self",
  });

  const revCursor = encodeAttributeRevisionCursor(1_735_689_600_000, "self");
  assert.deepEqual(decodeAttributeRevisionCursor(revCursor), {
    firstMs: 1_735_689_600_000,
    authority: "self",
  });

  for (const invalidObs of [
    "",
    "ao_",
    "ar_" + obsRef.slice(3),
    "ao_not!base64",
    "ao_" + Buffer.from("{}").toString("base64url"),
    "ao_" + Buffer.from('["other",1,"r","c","e"]').toString("base64url"),
    "ao_" + Buffer.from('["self",1.5,"r","c","e"]').toString("base64url"),
    "ao_" + Buffer.from('["self",1,"","c","e"]').toString("base64url"),
    "ao_" + Buffer.from(' ["self", 1, "r", "c", "e"] ').toString("base64url"),
  ]) {
    assert.equal(
      decodeAttributeObservationRef(invalidObs),
      undefined,
      invalidObs,
    );
  }

  for (const invalidRev of [
    "",
    "ar_",
    "ao_" + revRef.slice(3),
    "ar_not!base64",
    "ar_" + Buffer.from('["other",1]').toString("base64url"),
    "ar_" + Buffer.from('["self",1.5]').toString("base64url"),
    "ar_" + Buffer.from(' ["self", 1] ').toString("base64url"),
  ]) {
    assert.equal(decodeAttributeRevisionRef(invalidRev), undefined, invalidRev);
  }

  assert.equal(decodeAttributeObservationCursor(obsRef), undefined);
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
      claimAuthority: "self",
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
    attributeObservationsResponseSchema.safeParse({
      at: 1_735_689_600_000,
      from: 1_735_689_500_000,
      nodeId: "n00000001",
      key: "sys.hostname",
      status: "available",
      gaps: [],
      observations: [
        {
          observationRef: obsRef,
          value: "router",
          claimAuthority: "self",
          envelopeId: "env-1",
          provenance,
        },
      ],
      nextCursor: obsCursor,
    }).success,
    true,
  );

  assert.equal(
    attributeObservationDetailResponseSchema.safeParse({
      nodeId: "n00000001",
      key: "sys.hostname",
      observationRef: obsRef,
      value: "router",
      claimAuthority: "self",
      envelopeId: "env-1",
      provenance,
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
          claimAuthority: "self",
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
        claimAuthority: "self",
        provenance,
      },
    }).success,
    true,
  );

  // Missing required collections must fail validation instead of defaulting.
  assert.equal(
    attributeObservationsResponseSchema.safeParse({
      at: 1000,
      from: 0,
      nodeId: "n00000001",
      key: "sys.hostname",
      status: "available",
      gaps: [],
    }).success,
    false,
  );
});

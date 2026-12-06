import assert from "node:assert/strict";
import { it } from "node:test";

import {
  calculateCheckAvailability,
  checkAvailabilityTier,
  checkEvaluationGapSchema,
  checkEvaluationsResponseSchema,
  checkLinkSchema,
  checkResultsCollectionSchema,
  checkSurfaceSchema,
  checkAvailabilityDetailSchema,
  checkAvailabilitySchema,
  decodeCheckEvaluationCursor,
  decodeCheckEvaluationId,
  encodeCheckEvaluationCursor,
  encodeCheckEvaluationId,
  knownCheckCount,
  recordedCheckEvaluationSchema,
} from "@enoki/core";

void it("encodes and validates check evaluation IDs and pagination cursors", () => {
  const observedAt = 1_735_689_600_000;
  const trigger = JSON.stringify(["envelope", "router", "env-1"]);
  const id = encodeCheckEvaluationId(observedAt, trigger);
  assert.match(id, /^ce_[A-Za-z0-9_-]+$/u);
  assert.deepEqual(decodeCheckEvaluationId(id), { observedAt, trigger });

  const cursor = encodeCheckEvaluationCursor(observedAt, trigger);
  assert.match(cursor, /^cec_[A-Za-z0-9_-]+$/u);
  assert.deepEqual(decodeCheckEvaluationCursor(cursor), {
    observedAt,
    trigger,
  });
  assert.equal(decodeCheckEvaluationCursor(id), undefined);
  assert.equal(decodeCheckEvaluationId(cursor), undefined);

  for (const invalid of [
    "",
    "ce_",
    "ce_not!base64",
    "ce_" + Buffer.from("{}").toString("base64url"),
    "ce_" + Buffer.from('[1.5,"sweep:0"]').toString("base64url"),
    "ce_" + Buffer.from('[1,""]').toString("base64url"),
    "ce_" + Buffer.from(' [1, "sweep:0"] ').toString("base64url"),
    "ce_" + Buffer.from('[1,"sweep:0",2]').toString("base64url"),
  ]) {
    assert.equal(decodeCheckEvaluationId(invalid), undefined, invalid);
    assert.equal(
      decodeCheckEvaluationCursor(invalid.replace(/^ce_/u, "cec_")),
      undefined,
      invalid,
    );
  }
});

void it("validates recorded check evaluation and paginated response schemas", () => {
  const id = encodeCheckEvaluationId(1000, "sweep:0");
  const failed = recordedCheckEvaluationSchema.parse({
    evaluationId: id,
    checkId: "fresh",
    observedAt: 1000,
    revisionId: 2,
    outcome: {
      status: "failed",
      errorCode: "check_evaluation_failed",
      error: "Rule did not complete within the 50ms limit.",
      lastConfirmed: {
        verdict: { state: "up", detail: "ok" },
        confirmedAt: 500,
      },
    },
  });
  assert.equal(failed.outcome.status, "failed");

  const evaluated = recordedCheckEvaluationSchema.parse({
    evaluationId: encodeCheckEvaluationId(900, "revision:1"),
    checkId: "fresh",
    observedAt: 900,
    revisionId: 1,
    outcome: {
      status: "evaluated",
      verdict: { state: "unknown", detail: "missing" },
    },
  });
  assert.equal(evaluated.outcome.status, "evaluated");

  assert.equal(
    checkEvaluationGapSchema.safeParse({
      from: 0,
      to: 500,
      reason: "hourly_only",
    }).success,
    true,
  );

  const page = checkEvaluationsResponseSchema.parse({
    at: 1000,
    from: 0,
    checkId: "fresh",
    status: "partial",
    evaluations: [failed, evaluated],
    gaps: [{ from: 0, to: 500, reason: "retention" }],
    nextCursor: encodeCheckEvaluationCursor(900, "revision:1"),
  });
  assert.equal(page.evaluations.length, 2);

  assert.equal(
    checkEvaluationsResponseSchema.safeParse({
      at: 1000,
      from: 0,
      checkId: "fresh",
      status: "available",
      gaps: [],
    }).success,
    false,
  );
});

void it("classifies availability thresholds with exact integer cross-multiplication and validates availability/collection schemas", () => {
  assert.equal(
    knownCheckCount({ up: 0, degraded: 0, down: 0, unknown: 12 }),
    0,
  );
  assert.equal(
    calculateCheckAvailability({ up: 0, degraded: 0, down: 0, unknown: 12 }),
    null,
  );
  assert.equal(
    checkAvailabilityTier({ up: 0, degraded: 0, down: 0, unknown: 12 }),
    "unknown",
  );
  assert.equal(
    checkAvailabilityTier({ up: 99, degraded: 1, down: 0, unknown: 50 }),
    "healthy",
  );
  assert.equal(
    checkAvailabilityTier({ up: 297, degraded: 0, down: 3, unknown: 0 }),
    "healthy",
  );
  assert.equal(
    checkAvailabilityTier({ up: 9899, degraded: 101, down: 0, unknown: 0 }),
    "warning",
  );
  assert.equal(
    checkAvailabilityTier({ up: 95, degraded: 0, down: 5, unknown: 0 }),
    "warning",
  );
  assert.equal(
    checkAvailabilityTier({ up: 19, degraded: 1, down: 0, unknown: 0 }),
    "warning",
  );
  assert.equal(
    checkAvailabilityTier({ up: 9499, degraded: 0, down: 501, unknown: 0 }),
    "critical",
  );

  const day = { from: 0, counts: { up: 1, degraded: 0, down: 0, unknown: 0 } };
  const detail = checkAvailabilityDetailSchema.parse({
    at: 1000,
    from: 0,
    to: 1000,
    checkId: "load",
    status: "available",
    availability: 1,
    counts: { up: 1, degraded: 0, down: 0, unknown: 0 },
    days: [day],
    gaps: [],
  });
  assert.equal(detail.availability, 1);

  const collection = checkResultsCollectionSchema.parse({
    at: 1000,
    items: [
      {
        checkId: "load",
        revisionId: 1,
        name: "Load",
        sourceId: "n00000001",
        ownerNodeId: "n00000001",
        status: "failed",
        errorCode: "check_evaluation_failed",
        error: "boom",
        recent: { evaluations: [], hasLegacyGap: true },
        availability: {
          from: 0,
          to: 1000,
          status: "available",
          availability: null,
          counts: { up: 0, degraded: 0, down: 0, unknown: 0 },
          days: [day],
          gaps: [],
        },
      },
    ],
  });
  assert.equal(collection.items[0]?.status, "failed");

  const surfaceFailed = checkSurfaceSchema.parse({
    checkId: "load",
    revisionId: 2,
    name: "Load",
    sourceId: "n00000001",
    status: "failed",
    errorCode: "check_evaluation_failed",
    error: "boom",
    lastConfirmed: {
      verdict: { state: "up", detail: "ok" },
      revisionId: 1,
      confirmedAt: 900,
    },
  });
  assert.equal(surfaceFailed.status, "failed");

  const linkInsufficient = checkLinkSchema.parse({
    linkId: "check:cross",
    checkId: "cross",
    name: "Cross",
    sourceId: "n00000001",
    targetId: "n00000002",
    status: "insufficient",
    coverage: { retainedFrom: 500 },
  });
  assert.equal(linkInsufficient.status, "insufficient");

  const availabilityRow = checkAvailabilitySchema.parse({
    ...surfaceFailed,
    recent: { evaluations: [], hasLegacyGap: false },
    availability: {
      from: 0,
      to: 1000,
      status: "available",
      availability: 1,
      counts: { up: 1, degraded: 0, down: 0, unknown: 0 },
      days: [day],
      gaps: [],
    },
  });
  assert.equal(availabilityRow.status, "failed");
});

import assert from "node:assert/strict";
import { it } from "node:test";

import {
  checkEvaluationGapSchema,
  checkEvaluationsResponseSchema,
  decodeCheckEvaluationCursor,
  decodeCheckEvaluationId,
  encodeCheckEvaluationCursor,
  encodeCheckEvaluationId,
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

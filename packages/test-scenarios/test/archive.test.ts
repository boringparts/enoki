import assert from "node:assert/strict";
import { it } from "node:test";

import { moveBatch, type ScenarioBatch } from "../src/archive.ts";

const day = 86_400_000;
const observedAt = 1_800_000_000_000;

function batchWithExpiry(expiresAt: string | number): ScenarioBatch {
  return {
    receivedAt: observedAt,
    observerId: "proxy-2",
    body: {
      collectorId: "builtin:system",
      collectorVersion: "0.1.0",
      envelopeId: "envelope-1",
      observedAt,
      leaseMs: 30_000,
      observerId: "proxy-2",
      output: {
        attributes: {
          "billing.expires_at": expiresAt,
          "billing.quota_bytes": 1_099_511_627_776,
          "billing.reset_day": 7,
        },
        topology: {
          anchors: ["tailnet:1"],
          neighbors: [
            {
              anchors: ["tailnet:2"],
              attributes: { "billing.expires_at": expiresAt },
            },
          ],
        },
      },
    },
  };
}

void it("shifts billing expiry attributes with the archive base time", () => {
  const batch = batchWithExpiry("2027-04-05T06:07:08Z");
  const moved = moveBatch(batch, day);

  assert.equal(moved.receivedAt, observedAt + day);
  const body = moved.body;
  assert.ok("output" in body);
  assert.equal(body.observedAt, observedAt + day);
  assert.deepEqual(body.output.attributes, {
    "billing.expires_at": "2027-04-06T06:07:08.000Z",
    "billing.quota_bytes": 1_099_511_627_776,
    "billing.reset_day": 7,
  });
  assert.equal(
    body.output.topology?.neighbors?.[0]?.attributes?.["billing.expires_at"],
    "2027-04-06T06:07:08.000Z",
  );
  // The archived capture stays immutable while the replay view moves.
  assert.ok("output" in batch.body);
  assert.equal(batch.body.observedAt, observedAt);
  assert.equal(
    batch.body.output.attributes?.["billing.expires_at"],
    "2027-04-05T06:07:08Z",
  );
});

void it("shifts numeric billing expiry attributes with the archive base time", () => {
  const moved = moveBatch(batchWithExpiry(observedAt + 90 * day), day);

  assert.ok("output" in moved.body);
  assert.equal(
    moved.body.output.attributes?.["billing.expires_at"],
    observedAt + 91 * day,
  );
});

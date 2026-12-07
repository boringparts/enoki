import assert from "node:assert/strict";
import { it } from "node:test";
import { gzipSync } from "node:zlib";

import { createTestWorld } from "@enoki/api/testing";

import { MAX_INGEST_BYTES } from "../src/ingest-body.ts";

function envelope(observerId: string, envelopeId: string, observedAt: number) {
  return {
    observerId,
    envelopeId,
    collectorId: "builtin:system",
    collectorVersion: "1",
    observedAt,
    leaseMs: 30_000,
    output: { attributes: { "sys.name": observerId } },
  };
}

void it("accepts plain and gzip ingest bodies while rejecting malformed or oversized compression", async () => {
  const world = await createTestWorld();
  await world.run(async ({ adminToken, clock, url }) => {
    const issued = await fetch(new URL("/api/edge-tokens", url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ observerId: "gzip-edge" }),
    });
    assert.equal(issued.status, 201);
    const { edgeToken } = (await issued.json()) as { edgeToken: string };
    const post = (body: BodyInit, headers: Record<string, string> = {}) =>
      fetch(new URL("/api/ingest", url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${edgeToken}`,
          "Content-Type": "application/json",
          ...headers,
        },
        body,
      });

    const plain = envelope("gzip-edge", "plain", clock.now());
    const plainResponse = await post(JSON.stringify(plain));
    assert.equal(plainResponse.status, 202);
    assert.deepEqual(await plainResponse.json(), { ok: true });

    const compressed = envelope("gzip-edge", "compressed", clock.now());
    const gzipResponse = await post(gzipSync(JSON.stringify(compressed)), {
      "Content-Encoding": "GZIP",
    });
    assert.equal(gzipResponse.status, 202);
    assert.deepEqual(await gzipResponse.json(), { ok: true });

    const malformed = await post(Buffer.from("not a gzip stream"), {
      "Content-Encoding": "gzip",
    });
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { code: "invalid_gzip" });

    const bomb = await post(gzipSync(Buffer.alloc(MAX_INGEST_BYTES + 1)), {
      "Content-Encoding": "gzip",
    });
    assert.equal(bomb.status, 413);
    assert.deepEqual(await bomb.json(), { code: "payload_too_large" });
  });
});

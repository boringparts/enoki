import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  readScenarioArchive,
  readScenarioSamples,
  createScenarioClient,
} from "@enoki/test-scenarios";

import { centerRequest, archivedObserver } from "./center.ts";

void it("records a retried recovery upload once and filters the frozen event by the observer's recovery time", async () => {
  const batches = readScenarioArchive("bypass-gateway").phases.flatMap(
    (p) => p.batches,
  );
  const batch = batches.find((b) => {
    if (!("envelopes" in b.body)) return false;
    const event = b.body.disconnectionRecord?.frozenSnapshot.networkEvent;
    return (
      typeof event === "object" &&
      event !== null &&
      "carrierUp" in event &&
      event.carrierUp === false
    );
  });
  assert.ok(
    batch && "envelopes" in batch.body && batch.body.disconnectionRecord,
  );
  const record = batch.body.disconnectionRecord;
  await (
    await createTestWorld({ now: batch.receivedAt })
  ).run(async (world) => {
    const { edgeToken } = await createScenarioClient(world).issueEdgeToken(
      batch.observerId,
    );
    for (let i = 0; i < 2; i++) {
      const response: Response = await fetch(
        new URL("/api/ingest", world.url),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${edgeToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(batch.body),
        },
      );
      assert.equal(response.status, 202);
    }
    const request = centerRequest(world);
    const events = async (at: number) =>
      (
        await (
          await request(`/api/timeline?from=${record.startedAt}&at=${at}`)
        ).json()
      ).events.filter(
        (e: { kind: string }) => e.kind === "disconnectionRecord",
      );
    assert.deepEqual(await events(record.recoveredAt - 1), []);
    const records = await events(record.recoveredAt);
    assert.equal(records.length, 1);
    assert.partialDeepStrictEqual(records[0], {
      ...record,
      observerId: batch.observerId,
      observedAt: record.recoveredAt,
    });
  });
});

void it("backfills an earlier direct contact without replacing the peer's newer relay revision", async () => {
  const polls = readScenarioSamples("standard-home", {
    observerId: "nas",
    collectorId: "builtin:tailscale",
  });
  const key = "overlay.tailnet.transport";
  const [first, late] = polls.filter((s) =>
    s.output.topology?.neighbors?.some((n) => n.attributes?.[key] === "direct"),
  );
  const relay = polls.find((s) =>
    s.output.topology?.neighbors?.some((n) => n.attributes?.[key] === "relay"),
  );
  assert.ok(
    first &&
      late &&
      relay &&
      first.observedAt < late.observedAt &&
      late.observedAt < relay.observedAt,
  );
  await (
    await createTestWorld({ now: first.observedAt })
  ).run(async (world) => {
    const send = archivedObserver(world);
    for (const sample of [first, relay, late, late]) await send(sample);
    const request = centerRequest(world);
    for (const [at, value, firstMs, lastConfirmed] of [
      [late.observedAt, "direct", first.observedAt, late],
      [relay.observedAt, "relay", relay.observedAt, relay],
    ] as const) {
      const { nodes } = await (await request(`/api/nodes?at=${at}`)).json();
      const peer = nodes.find(
        (n: { claimAuthority: string }) => n.claimAuthority === "neighbor",
      );
      assert.partialDeepStrictEqual(peer.attributeRevisions[key], {
        value,
        firstMs,
        lastConfirmedMs: lastConfirmed.observedAt,
        provenance: {
          observerId: "nas",
          collectorId: "builtin:tailscale",
          collectorVersion: lastConfirmed.collectorVersion,
          observedAt: lastConfirmed.observedAt,
        },
      });
    }
  });
});

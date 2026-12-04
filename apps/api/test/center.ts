import assert from "node:assert/strict";

import type { TestWorld } from "@enoki/api/testing";
import type { ObservationEnvelope } from "@enoki/core";
import {
  createScenarioClient,
  readScenarioSamples,
} from "@enoki/test-scenarios";

export function centerRequest(world: Pick<TestWorld, "adminToken" | "url">) {
  return (path: string, method = "GET", body?: unknown) =>
    fetch(new URL(path, world.url), {
      method,
      headers: {
        Authorization: `Bearer ${world.adminToken}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
}

/** Deliver selected archive records at their observation time or, for late arrivals, the current world time. */
export function archivedObserver(
  world: Pick<TestWorld, "adminToken" | "url"> & {
    clock: Pick<TestWorld["clock"], "advance" | "now">;
  },
) {
  const client = createScenarioClient(world);
  const credentials = new Map<string, string>();
  return async (sample: ObservationEnvelope) => {
    let token = credentials.get(sample.observerId);
    if (token === undefined) {
      token = (await client.issueEdgeToken(sample.observerId)).edgeToken;
      credentials.set(sample.observerId, token);
    }
    world.clock.advance(Math.max(0, sample.observedAt - world.clock.now()));
    await client.ingest(token, sample);
  };
}

/** Use an earlier reading that expires before the next sweep and a fresh reading to deliver late. */
export function splitClientBackfillSamples() {
  const samples = readScenarioSamples("bypass-gateway", {
    observerId: "split",
    collectorId: "builtin:system",
  }).sort((a, b) => a.observedAt - b.observedAt);
  const initial = samples[0];
  const backfill = samples.at(-1);
  assert.ok(initial && backfill);
  const sweepAt = backfill.observedAt + 1000;
  const beforeSweep = samples.findLast(
    (sample) =>
      sample.observedAt > initial.observedAt &&
      sample.observedAt <= sweepAt - 30_000,
  );
  assert.ok(
    beforeSweep,
    "Expected an earlier sample that expires before the sweep",
  );
  return { initial, beforeSweep, backfill, sweepAt };
}

export function metric(sample: ObservationEnvelope, key: string) {
  const reading = sample.output.metrics?.find((m) => m.key === key);
  assert.ok(reading, `Missing recorded metric ${key} on ${sample.observerId}`);
  return reading.value;
}

/** Select the roaming peer from a NAS Tailnet poll containing several independent peers. */
export function laptopPeer(sample: ObservationEnvelope) {
  return sample.output.topology?.neighbors?.find(
    (n) => n.attributes?.["overlay.dns_name"] === "laptop.home.enoki.test",
  );
}

import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  createScenarioClient,
  readScenarioSamples,
} from "@enoki/test-scenarios";

import { centerRequest, archivedObserver } from "./center.ts";

void it("rejects malformed observations and mixed-observer batches atomically", async () => {
  const [sample] = readScenarioSamples("standard-home", {
    observerId: "router",
    collectorId: "builtin:network",
  });
  const [foreign] = readScenarioSamples("standard-home", {
    observerId: "nas",
    collectorId: "builtin:network",
  });
  assert.ok(sample?.output.topology && foreign);
  await (
    await createTestWorld({ now: sample.observedAt })
  ).run(async (world) => {
    const request = centerRequest(world);
    const { edgeToken } = await createScenarioClient(world).issueEdgeToken(
      sample.observerId,
    );
    const topology = sample.output.topology;
    for (const [body, status] of [
      [{ ...sample, leaseMs: undefined }, 400],
      [
        {
          ...sample,
          output: {
            ...sample.output,
            topology: { ...topology, labelHint: "invalid" },
          },
        },
        400,
      ],
      [
        {
          ...sample,
          output: {
            ...sample.output,
            topology: {
              ...topology,
              lanInterfaces: [{ interface: "lan0", address: "192.0.2.1" }],
            },
          },
        },
        400,
      ],
      [
        {
          ...sample,
          output: {
            ...sample.output,
            topology: {
              ...topology,
              lanInterfaces: [
                {
                  interface: "lan0",
                  address: "192.0.2.1",
                  cidr: "192.0.2.0/33",
                },
              ],
            },
          },
        },
        400,
      ],
      [{ envelopes: [sample, foreign] }, 403],
    ] as const) {
      const response = await fetch(new URL("/api/ingest", world.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${edgeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, status);
      assert.deepEqual((await (await request("/api/nodes")).json()).nodes, []);
    }
  });
});

void it("expires one collector lease while another collector still owns its overlay address", async () => {
  const network = readScenarioSamples("standard-home", {
    observerId: "nas",
    collectorId: "builtin:network",
  })[0]!;
  const overlay = readScenarioSamples("standard-home", {
    observerId: "nas",
    collectorId: "builtin:tailscale",
  }).find(
    (s) =>
      s.observedAt > network.observedAt &&
      s.observedAt < network.observedAt + network.leaseMs! &&
      s.output.topology?.globalAddresses?.length,
  );
  assert.ok(overlay);
  const expiry = network.observedAt + network.leaseMs!;
  assert.ok(overlay.observedAt + overlay.leaseMs! > expiry);
  await (
    await createTestWorld({ now: network.observedAt })
  ).run(async (world) => {
    const send = archivedObserver(world);
    await send(network);
    await send(overlay);
    const request = centerRequest(world);
    const read = async () =>
      (await (await request("/api/topology")).json()).nodes.find(
        (n: { claimAuthority: string }) => n.claimAuthority === "self",
      );
    const before = await read();
    assert.ok(
      before.addresses.some(
        (a: { address: string }) => a.address === "192.168.10.20",
      ),
    );
    world.clock.advance(expiry - world.clock.now());
    const after = await read();
    assert.equal(after.nodeId, before.nodeId);
    assert.equal(after.healthState, "up");
    assert.ok(
      !after.addresses.some(
        (a: { address: string }) => a.address === "192.168.10.20",
      ),
    );
    assert.ok(
      after.addresses.some((a: { scope: string }) => a.scope === "global"),
    );
  });
});

void it("records the lost self lease during a scheduled sweep without another upload", async () => {
  const [network] = readScenarioSamples("standard-home", {
    observerId: "nas",
    collectorId: "builtin:network",
  });
  assert.ok(network?.leaseMs);
  await (
    await createTestWorld({ now: network.observedAt })
  ).run(async (world) => {
    await archivedObserver(world)(network);
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    files["checks/online.ts"] =
      `import type {CheckDefinition} from "@enoki/sdk";
export default {name:"Online",source:"nas",ttlSeconds:3600,evaluate(ctx){
 return ctx.self.healthState==="up"?ctx.up():ctx.unknown("The self lease expired");
}} satisfies CheckDefinition;`;
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    world.clock.advance(network.leaseMs! - 1);
    assert.equal(
      (await (await request("/api/global")).json()).uptime[0].verdict.state,
      "up",
    );
    const at = world.clock.advance(30_000);
    const { events } = await (await request("/api/timeline")).json();
    assert.partialDeepStrictEqual(
      events.filter((e: { kind: string }) => e.kind === "transitionEvent"),
      [
        {
          checkId: "online",
          observedAt: at,
          transitionCause: "realityChange",
          before: { state: "up" },
          after: { state: "unknown", detail: "The self lease expired" },
        },
      ],
    );
  });
});

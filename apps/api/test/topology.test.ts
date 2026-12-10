import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  probeEvaluationsResponseSchema,
  probeResultsCollectionSchema,
  type NodeSurface,
  type TopologyWithStatusAndProbeLinks,
} from "@enoki/core";
import {
  createScenarioClient,
  readScenarioSamples,
} from "@enoki/test-scenarios";

import { centerRequest, archivedObserver } from "./center.ts";

void it("reads the topology at a single observation time", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    const replay = await request("/api/topology?at=0");
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), {
      at: 0,
      nodes: [],
      links: [],
      lanScopes: [],
    });
    const replayWithIncludes = await request(
      "/api/topology?at=0&include=status,probeLinks",
    );
    assert.equal(replayWithIncludes.status, 200);
    assert.deepEqual(await replayWithIncludes.json(), {
      at: 0,
      nodes: [],
      links: [],
      lanScopes: [],
      probeLinks: [],
    });
    for (const query of ["time=0", "at=0&at=0"]) {
      const path = `/api/topology?${query}`;
      assert.equal((await fetch(new URL(path, world.url))).status, 401);
      const response = await request(path);
      assert.equal(response.status, 400, path);
      assert.deepEqual(await response.json(), { code: "invalid_query" });
    }
    const invalid = await request("/api/topology?at=now");
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), {
      code: "invalid_observation_time",
    });
  });
});

void it("resolves a node at the requested time after checking its query", async () => {
  const [sample] = readScenarioSamples("all-in-one", {
    observerId: "nas",
    collectorId: "builtin:network",
  });
  assert.ok(sample);
  await (
    await createTestWorld({ now: sample.observedAt })
  ).run(async (world) => {
    const request = centerRequest(world);
    await archivedObserver(world)(sample);
    const { nodes } = await (await request("/api/topology")).json();
    const { nodeId, href } = nodes.find(
      (node: { claimAuthority: string }) => node.claimAuthority === "self",
    );
    const detail = await request(`/api${href}?at=${sample.observedAt}`);
    assert.equal(detail.status, 200);
    const detailBody = await detail.json();
    assert.partialDeepStrictEqual(detailBody, {
      nodeId,
    });
    const missingPath = "/api/nodes/missing%2Fnode%3F%23%2B%25";
    for (const query of ["time=0", "at=0&at=0"]) {
      const path = `${missingPath}?${query}`;
      assert.equal((await fetch(new URL(path, world.url))).status, 401);
      const response = await request(path);
      assert.equal(response.status, 400, path);
      assert.deepEqual(await response.json(), { code: "invalid_query" });
    }
    const invalid = await request(`${missingPath}?at=now`);
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), {
      code: "invalid_observation_time",
    });
    for (const path of [
      `${missingPath}?at=0`,
      `/api${href}?at=${sample.observedAt - 1}`,
    ]) {
      const missing = await request(path);
      assert.equal(missing.status, 404);
      assert.deepEqual(await missing.json(), { code: "node_not_found" });
    }
  });
});

void it("rejects malformed observations and mixed-observer batches atomically", async () => {
  const [sample] = readScenarioSamples("all-in-one", {
    observerId: "router",
    collectorId: "builtin:network",
  });
  const [foreign] = readScenarioSamples("all-in-one", {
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
      [
        {
          ...sample,
          output: {
            topology: {
              neighbors: [
                { anchors: ["hw:target"], attributes: { "sys.name": "spoof" } },
              ],
            },
          },
        },
        400,
      ],
      [
        {
          ...sample,
          output: {
            topology: {
              neighbors: [
                {
                  anchors: ["hw:target"],
                  contact: { active: false, lastSeenAt: sample.observedAt + 1 },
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
  const network = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:network",
  })[0]!;
  const overlay = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:tailscale",
  }).find(
    (s) =>
      s.observedAt > network.observedAt &&
      s.observedAt < network.observedAt + network.leaseMs &&
      s.output.topology?.globalAddresses?.length,
  );
  assert.ok(overlay);
  const expiry = network.observedAt + network.leaseMs;
  assert.ok(overlay.observedAt + overlay.leaseMs > expiry);
  await (
    await createTestWorld({ now: network.observedAt })
  ).run(async (world) => {
    const send = archivedObserver(world);
    await send(network);
    await send(overlay);
    const request = centerRequest(world);
    const read = async () => {
      const { nodes } = await (await request("/api/topology")).json();
      const target = nodes.find(
        (n: { claimAuthority: string }) => n.claimAuthority === "self",
      );
      assert.ok(target);
      return (await (
        await request(`/api${target.href}`)
      ).json()) as NodeSurface;
    };
    const before = await read();
    assert.ok(
      before.addresses.some(
        (a: { address: string }) => a.address === "192.168.10.20",
      ),
    );
    world.clock.advance(expiry - world.clock.now());
    const after = await read();
    assert.equal(after.nodeId, before.nodeId);
    assert.equal(after.onlineState, "up");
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

void it("records the exact self lease expiry after restarting without another upload", async () => {
  const [network] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:network",
  });
  assert.ok(network?.leaseMs);
  await (
    await createTestWorld({ leaseExpiryGraceMs: 0, now: network.observedAt })
  ).run(async (world) => {
    await archivedObserver(world)(network);
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    files["probes/online.ts"] =
      `import type {ProbeDefinition} from "@enoki/sdk";
export default {name:"Online",source:"nas",ttlSeconds:3600,evaluate(ctx){
 return ctx.self.onlineState==="up"?ctx.up():ctx.unknown();
}} satisfies ProbeDefinition;`;
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    world.clock.advance(network.leaseMs - 1);
    const online = probeResultsCollectionSchema.parse(
      await (await request("/api/probe-results")).json(),
    ).items[0];
    assert.ok(online?.status === "evaluated");
    assert.equal(online.verdict.state, "up");
    await world.restart();
    const at = world.clock.advance(30_000);
    const probeEvals = probeEvaluationsResponseSchema.parse(
      await (
        await request(
          `/api/probes/online/evaluations?from=${network.observedAt}&at=${at}&limit=10`,
        )
      ).json(),
    );
    assert.ok(
      probeEvals.evaluations.some(
        (item) =>
          item.observedAt === network.observedAt + network.leaseMs &&
          item.outcome.status === "evaluated" &&
          item.outcome.verdict.state === "unknown",
      ),
    );
    const { events } = await (await request("/api/timeline")).json();
    assert.partialDeepStrictEqual(
      events.filter(
        (e: { kind: string; alertId?: string }) =>
          e.kind === "transitionEvent" && e.alertId === "builtin:node-offline",
      ),
      [
        {
          alertId: "builtin:node-offline",
          observedAt: at,
          cause: "realityChange",
          fromState: "ok",
          toState: "critical",
        },
      ],
    );
  });
});

void it("preserves promoted neighbor identity and node knowledge through a shared anchor claim", async () => {
  const sample = (observerId: string) =>
    readScenarioSamples("hybrid-home", {
      observerId,
      collectorId: "builtin:tailscale",
    }).find((s) => s.output.topology?.anchors?.length)!;
  const nas = sample("nas");
  const laptop = sample("laptop");
  const anchor = nas.output.topology!.anchors![0]!;
  await (
    await createTestWorld({ now: nas.observedAt })
  ).run(async (world) => {
    const send = archivedObserver(world);
    const request = centerRequest(world);
    await send(nas);
    const read = async () => {
      const topology = (await (
        await request("/api/topology?include=status,probeLinks")
      ).json()) as TopologyWithStatusAndProbeLinks;
      return Promise.all(
        topology.nodes.map(async (node) => {
          const detail = (await (
            await request(`/api${node.href}`)
          ).json()) as NodeSurface;
          return { ...detail, ...node };
        }),
      );
    };
    const initial = await read();
    const host = initial.find((n) => n.claimAuthority === "self")!;
    const guest = initial.find((n) => n.title === "laptop");
    assert.ok(guest);
    assert.equal(guest.claimAuthority, "neighbor");
    const guardrail = { pointer: ["Laptop console"], taboo: [] };
    assert.equal(
      (await request(`/api${guest.href}/guardrail`, "PUT", guardrail)).status,
      200,
    );
    const observedAt = nas.observedAt + 1;
    await send({
      ...laptop,
      observedAt,
      output: {
        ...laptop.output,
        topology: {
          ...laptop.output.topology,
          anchors: [...laptop.output.topology!.anchors!, anchor],
        },
      },
    });
    const conflicting = await read();
    assert.deepEqual(
      conflicting.map((n) => n.nodeId),
      initial.map((n) => n.nodeId),
    );
    for (const n of conflicting.filter((n) =>
      [host.nodeId, guest.nodeId].includes(n.nodeId),
    )) {
      assert.equal(n.claimAuthority, "self");
      assert.deepEqual(n.topologyConflicts, [
        {
          kind: "anchor",
          anchor,
          nodeIds: [host.nodeId, guest.nodeId].sort((a, b) =>
            a.localeCompare(b),
          ),
        },
      ]);
      assert.equal(n.nodeIndicator, "critical");
      assert.deepEqual(
        n.guardrail,
        n.nodeId === guest.nodeId ? guardrail : undefined,
      );
      assert.equal(
        n.attributes["overlay.dns_name"],
        (n.nodeId === guest.nodeId ? laptop : nas).output.attributes![
          "overlay.dns_name"
        ],
      );
    }
    await send({
      ...laptop,
      observedAt: observedAt + 1,
      envelopeId: crypto.randomUUID(),
    });
    const resolved = await read();
    assert.deepEqual(
      resolved.map((n) => n.nodeId),
      initial.map((n) => n.nodeId),
    );
    for (const node of resolved) assert.deepEqual(node.topologyConflicts, []);
  });
});

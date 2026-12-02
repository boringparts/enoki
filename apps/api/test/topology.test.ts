import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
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
      checkLinks: [],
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
    assert.partialDeepStrictEqual(await detail.json(), {
      nodeId,
      blocks: [],
      checks: [],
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

void it("records the lost self lease during a scheduled sweep without another upload", async () => {
  const [network] = readScenarioSamples("hybrid-home", {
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
 return ctx.self.onlineState==="up"?ctx.up():ctx.unknown("The self lease expired");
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
    const read = async () =>
      (await (await request("/api/topology")).json())
        .nodes as import("@enoki/core").NodeSurface[];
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
        { kind: "anchor", anchor, nodeIds: [host.nodeId, guest.nodeId].sort() },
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

void it("attributes peer observations and check signals to the unique live anchor owner at observation time", async () => {
  const nas = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:tailscale",
  }).find((s) => s.output.topology?.anchors?.length)!;
  const laptop = readScenarioSamples("hybrid-home", {
    observerId: "laptop",
    collectorId: "builtin:tailscale",
  }).find((s) => s.output.topology?.anchors?.length)!;
  const anchor = nas.output.topology!.anchors![0]!;
  const t = nas.observedAt;
  for (const end of ["correction", "expiry", "late correction"]) {
    await (
      await createTestWorld({ now: t })
    ).run(async (world) => {
      const ingest = archivedObserver(world);
      const request = centerRequest(world);
      const send = (
        id: string,
        step: number,
        anchors: string[],
        mark?: string,
        leaseMs = 100,
        peerAnchor = anchor,
      ) =>
        ingest({
          ...laptop,
          observerId: id,
          observedAt: t + step,
          envelopeId: crypto.randomUUID(),
          leaseMs,
          output: {
            topology: {
              anchors,
              neighbors:
                mark === undefined
                  ? []
                  : [
                      {
                        anchors: [peerAnchor],
                        attributes: { "test.peer_mark": mark },
                      },
                    ],
            },
            attributes: { "sys.name": id },
          },
        });
      const graph = async (step: number) =>
        (await (
          await request("/api/topology?at=" + (t + step))
        ).json()) as import("@enoki/core").TopologySurface;
      await send("nas", 0, [anchor], undefined, end === "expiry" ? 4 : 100);
      await send("third", 1, ["peer:third"], "initial");
      const initial = await graph(1);
      const host = initial.nodes.find((n) => n.title === "nas")!;
      const third = initial.nodes.find((n) => n.title === "third")!;
      assert.equal(host.attributes["test.peer_mark"], "initial");
      await send("laptop", 2, [...laptop.output.topology!.anchors!, anchor]);
      await send(
        "third",
        2,
        ["peer:third"],
        "pending",
        100,
        laptop.output.topology!.anchors![0],
      );
      const { state, files } = await (
        await request("/api/workspace/pull")
      ).json();
      const push = await request("/api/workspace/push", "POST", {
        state,
        files: {
          ...files,
          "checks/peer.ts":
            'import type {CheckDefinition} from "@enoki/sdk"; export default {name:"Peer mark",source:"laptop",ttlSeconds:60,evaluate(ctx){return ctx.self.attr("test.peer_mark") === "resolved" ? ctx.up() : ctx.down("Missing peer mark");}} satisfies CheckDefinition;',
        },
      });
      assert.equal(push.status, 200, await push.clone().text());
      await send("third", 3, ["peer:third"], "ambiguous");
      if (end === "correction") await send("nas", 4, ["peer:corrected"]);
      await send("third", 5, ["peer:third"], "resolved");
      if (end === "late correction") await send("nas", 4, ["peer:corrected"]);
      const result = await graph(5);
      const guest = result.nodes.find((n) => n.title === "laptop")!;
      assert.deepEqual(
        result.links
          .filter((l) => l.kind === "neighbor")
          .map((l) => [l.sourceId, l.targetId]),
        [[third.nodeId, guest.nodeId]],
      );
      assert.equal(guest.attributes["test.peer_mark"], "resolved");
      assert.equal(
        result.nodes.find((n) => n.nodeId === host.nodeId)!.attributes[
          "test.peer_mark"
        ],
        "initial",
      );
      const global = await (await request("/api/global")).json();
      assert.equal(global.uptime[0].verdict.state, "up");
      assert.equal(global.uptime[0].counts.up, 1);
      const ambiguous = await graph(3);
      assert.equal(ambiguous.links.length, 0);
      assert.ok(
        ambiguous.nodes.every(
          (n) => n.attributes["test.peer_mark"] !== "ambiguous",
        ),
      );
      assert.equal(
        ambiguous.nodes.filter((n) =>
          n.topologyConflicts.some((c) => c.kind === "anchor"),
        ).length,
        2,
      );
      assert.deepEqual((await graph(1)).links, initial.links);
    });
  }
});

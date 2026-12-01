import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld, type TestWorld } from "@enoki/api/testing";
import {
  nodeSurfaceSchema,
  topologySurfaceSchema,
  type NodeSurface,
  type TopologySurface,
} from "@enoki/core";
import {
  createScenarioClient,
  loadNetworkScenario,
  standardHomeSamples,
  type ScenarioObservation,
} from "@enoki/test-scenarios";

async function topology(
  world: TestWorld,
  at?: number,
): Promise<TopologySurface> {
  const url = new URL("/api/topology", world.url);
  if (at !== undefined) url.searchParams.set("at", String(at));
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${world.adminToken}` },
  });
  assert.equal(response.status, 200);
  return topologySurfaceSchema.parse(await response.json());
}

function nodeNamed(graph: TopologySurface, title: string): NodeSurface {
  const node = graph.nodes.find((entry) => entry.title === title);
  assert.ok(node, `Expected a node named ${title}`);
  return node;
}

void it("keeps newer declarations current when an older envelope is backfilled and retried", async () => {
  const startedAt = 1_730_000_000_000;
  const { old, current, oldOffsetMs, currentOffsetMs } =
    standardHomeSamples.reordered;
  const states: TopologySurface[] = [];
  const observations = [
    { ...old, observedAt: startedAt + oldOffsetMs },
    { ...current, observedAt: startedAt + currentOffsetMs },
  ];
  for (const order of [
    [0, 1],
    [1, 0, 0],
  ] as const) {
    const world = await createTestWorld({ now: startedAt });
    await world.run(async ({ clock }) => {
      const client = createScenarioClient(world);
      const { edgeToken } = await client.issueEdgeToken(old.observerId);
      clock.advance(currentOffsetMs);
      for (const index of order) {
        const observation = observations[index];
        assert.ok(observation);
        await client.ingest(edgeToken, observation);
      }
      for (const [at, title, address] of [
        [startedAt + 100, "Old router", "192.0.2.1"],
        [clock.now(), "Current router", "192.0.2.2"],
      ] as const) {
        const graph = await topology(world, at);
        assert.partialDeepStrictEqual(graph, {
          nodes: [{ title, healthState: "up", addresses: [{ address }] }],
        });
      }

      states.push(await topology(world));
      clock.advance(301);
      assert.partialDeepStrictEqual(await topology(world), {
        nodes: [
          { title: "Current router", healthState: "unknown", addresses: [] },
        ],
      });
    });
  }
  assert.deepEqual(states[0], states[1]);
});

void it("upgrades a discovered node in place when its agent confirms the same anchor", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    const {
      discovery,
      beforeAnchor,
      self,
      sameNameAndAddress,
      discoveredTitle,
      enrolledTitle,
    } = standardHomeSamples.anchorUpgrade;
    const client = createScenarioClient(world);
    const router = await client.issueEdgeToken(discovery.observerId);
    const enrolled = await client.issueEdgeToken(self.observerId);
    const independent = await client.issueEdgeToken(
      sameNameAndAddress.observerId,
    );
    await client.ingest(router.edgeToken, discovery);
    const initial = await topology(world);
    const peer = nodeNamed(initial, discoveredTitle);
    assert.equal(peer.role, undefined);
    assert.equal(peer.claimAuthority, "neighbor");
    const home = nodeNamed(initial, "Home router");
    assert.deepEqual(peer.lanScopes, home.lanScopes);
    assert.deepEqual(nodeNamed(initial, "remote-peer").lanScopes, []);
    const originalLink = initial.links.find(
      ({ targetId }) => targetId === peer.nodeId,
    );
    assert.ok(originalLink);

    world.clock.advance(1);
    await client.ingest(enrolled.edgeToken, beforeAnchor);
    world.clock.advance(1);
    await client.ingest(enrolled.edgeToken, self);
    world.clock.advance(1);
    await client.ingest(router.edgeToken, {
      ...discovery,
      envelopeId: "recent-neighbor-claim",
    });
    const updated = await topology(world);
    assert.equal(updated.nodes.length, 3);
    assert.deepEqual(
      updated.links.find(({ linkId }) => linkId === originalLink.linkId),
      originalLink,
    );

    const detail = await fetch(new URL(`/api${peer.href}`, world.url), {
      headers: { Authorization: `Bearer ${world.adminToken}` },
    });
    assert.equal(detail.status, 200);
    assert.partialDeepStrictEqual(
      nodeSurfaceSchema.parse(await detail.json()),
      {
        title: enrolledTitle,
        role: "Workstation",
        nodeId: peer.nodeId,
        href: peer.href,
        healthState: "up",
        claimAuthority: "self",
        attributes: {
          "sys.name": enrolledTitle,
          "sys.role": "Workstation",
          "sys.hostname": enrolledTitle,
        },
      },
    );

    await client.ingest(independent.edgeToken, sameNameAndAddress);
    const collision = (await topology(world)).nodes.filter(
      ({ title }) => title === enrolledTitle,
    );
    assert.equal(collision.length, 2);
    assert.equal(new Set(collision.map(({ nodeId }) => nodeId)).size, 2);
    assert.ok(collision.some(({ nodeId }) => nodeId === peer.nodeId));
    assert.ok(
      collision.every(({ nodeIndicator }) => nodeIndicator === "critical"),
    );
  });
});

void it("keeps the discovered ID when the shared anchor precedes the machine anchor", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    const {
      anchor,
      discovery,
      beforeAnchor,
      self,
      discoveredTitle,
      enrolledTitle,
    } = standardHomeSamples.anchorUpgrade;
    const scenario = createScenarioClient(world);
    const router = await scenario.issueEdgeToken(discovery.observerId);
    const enrolled = await scenario.issueEdgeToken(self.observerId);
    await scenario.ingest(router.edgeToken, discovery);
    const peer = nodeNamed(await topology(world), discoveredTitle);
    world.clock.advance(1);
    const machineAnchor = "machine:living-room";
    await scenario.ingest(enrolled.edgeToken, {
      ...beforeAnchor,
      leaseMs: 60_000,
      output: {
        ...beforeAnchor.output,
        topology: { anchors: [machineAnchor] },
      },
    });
    world.clock.advance(1);
    await scenario.ingest(enrolled.edgeToken, {
      ...self,
      output: {
        ...self.output,
        topology: { ...self.output.topology, anchors: [anchor, machineAnchor] },
      },
    });
    const upgraded = nodeNamed(await topology(world), enrolledTitle);
    assert.equal(upgraded.nodeId, peer.nodeId);
  });
});

void it("preserves observed-time attribute confirmations and isolated collector leases", async () => {
  const world = await createTestWorld({ now: 100 });
  await world.run(async () => {
    const observerId = "attribute-router";
    const client = createScenarioClient(world);
    const { edgeToken } = await client.issueEdgeToken(observerId);
    const base = {
      observerId,
      collectorId: "fixture:network",
      collectorVersion: "v1",
      leaseMs: 1_000,
    };
    const activeTopology = {
      anchors: ["fixture:attribute-router"],
      globalAddresses: [{ address: "router.example", role: "owned" as const }],
    };
    const envelopes: ScenarioObservation[] = [
      {
        ...base,
        envelopeId: "first",
        observedAt: 100,
        output: {
          topology: activeTopology,
          attributes: { "sys.name": "Router" },
        },
      },
      {
        ...base,
        envelopeId: "confirmed",
        observedAt: 500,
        output: { attributes: { "sys.name": "Router" } },
      },
      {
        ...base,
        envelopeId: "late",
        observedAt: 300,
        collectorVersion: "v2",
        output: { attributes: { "sys.name": "Renamed" } },
      },
      {
        ...base,
        envelopeId: "early-confirm",
        observedAt: 200,
        output: { attributes: { "sys.name": "Router" } },
      },
      {
        ...base,
        envelopeId: "other-source",
        collectorId: "fixture:overlay",
        observedAt: 500,
        output: {
          topology: {
            globalAddresses: [{ address: "100.64.10.1", role: "owned" }],
          },
        },
      },
      {
        ...base,
        envelopeId: "withdraw",
        observedAt: 600,
        output: { topology: { globalAddresses: [] } },
      },
    ];
    world.clock.advance(500);
    for (const envelope of envelopes) await client.ingest(edgeToken, envelope);
    for (const [at, title, firstMs, lastConfirmedMs, version] of [
      [150, "Router", 100, 100, "v1"],
      [250, "Router", 100, 200, "v1"],
      [400, "Renamed", 300, 300, "v2"],
      [500, "Router", 500, 500, "v1"],
    ] as const) {
      assert.partialDeepStrictEqual(
        nodeNamed(await topology(world, at), title).attributeRevisions,
        {
          "sys.name": {
            value: title,
            firstMs,
            lastConfirmedMs,
            provenance: {
              observerId,
              collectorId: base.collectorId,
              collectorVersion: version,
              observedAt: lastConfirmedMs,
            },
          },
        },
      );
    }
    const current = nodeNamed(await topology(world), "Router");
    assert.equal(current.healthState, "up");
    assert.deepEqual(
      current.addresses.map(({ address }) => address),
      ["100.64.10.1"],
    );
  });
});

void it("deduplicates one node's shared interface address and treats a roaming node as asleep after its lease", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    const phases = await loadNetworkScenario(world, "standard-home");
    const initial = await topology(world);
    const nas = nodeNamed(initial, "Home NAS");
    assert.deepEqual(
      nas.addresses
        .filter(({ scope }) => scope === "lan")
        .map(({ address }) => address),
      ["192.168.10.20"],
    );
    assert.deepEqual(nas.addressConflicts, []);
    assert.equal(nodeNamed(initial, "Roaming phone").healthState, "up");
    await phases.advance();
    await phases.advance();
    const phone = nodeNamed(await topology(world), "Roaming phone");
    assert.equal(phone.healthState, "asleep");
    assert.equal(phone.nodeIndicator, "asleep");
  });
});

void it("keeps same-subnet sites separate and only marks an overlapping self-claimed VIP as a conflict", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    const phases = await loadNetworkScenario(world, "bypass-gateway");
    const initial = await topology(world);
    const primary = nodeNamed(initial, "Primary router");
    const bypass = nodeNamed(initial, "Bypass router");
    const primaryClient = nodeNamed(initial, "Primary client");
    const bypassClient = nodeNamed(initial, "Bypass client");
    const remote = nodeNamed(initial, "Remote client");
    assert.equal(initial.lanScopes.length, 2);
    assert.deepEqual(primary.lanScopes, bypass.lanScopes);
    assert.deepEqual(primary.lanScopes, primaryClient.lanScopes);
    assert.deepEqual(primary.lanScopes, bypassClient.lanScopes);
    assert.notDeepEqual(primary.lanScopes, remote.lanScopes);
    assert.deepEqual(
      initial.links
        .filter(({ sourceId }) => sourceId === primaryClient.nodeId)
        .map(({ targetId }) => targetId),
      [primary.nodeId],
    );
    assert.deepEqual(
      initial.links
        .filter(({ sourceId }) => sourceId === bypassClient.nodeId)
        .map(({ targetId }) => targetId),
      [bypass.nodeId],
    );
    assert.ok(
      initial.links.every(({ sourceId }) => sourceId !== remote.nodeId),
    );
    assert.ok(
      initial.nodes.every(
        ({ addressConflicts }) => addressConflicts.length === 0,
      ),
    );

    await phases.advance();
    const moved = await topology(world);
    const vip = "192.168.2.254";
    assert.deepEqual(
      moved.nodes
        .filter(({ addresses }) =>
          addresses.some(({ address }) => address === vip),
        )
        .map(({ nodeId }) => nodeId),
      [bypass.nodeId],
    );
    assert.ok(
      moved.nodes.every(
        ({ addressConflicts }) => addressConflicts.length === 0,
      ),
    );

    const overlap = await phases.advance();
    const conflicted = await topology(world);
    assert.deepEqual(
      conflicted.nodes
        .filter(({ nodeIndicator }) => nodeIndicator === "critical")
        .map(({ nodeId }) => nodeId),
      [primary.nodeId, bypass.nodeId],
    );
    assert.deepEqual(
      nodeNamed(conflicted, "Bypass router").addressConflicts[0]?.nodeIds,
      [primary.nodeId, bypass.nodeId],
    );

    await phases.advance();
    assert.ok(
      (await topology(world)).nodes.every(
        ({ addressConflicts }) => addressConflicts.length === 0,
      ),
    );
    assert.equal(
      nodeNamed(await topology(world, overlap), "Bypass router").nodeIndicator,
      "critical",
    );
  });
});

void it("separates private bridge addresses and nested guests from the LAN routing skeleton", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    await loadNetworkScenario(world, "all-in-one");
    const graph = await topology(world);
    assert.deepEqual(
      graph.lanScopes.map(({ cidrs }) => cidrs),
      [["10.8.10.0/24"]],
    );
    const host = nodeNamed(graph, "Virtualization host");
    const guest = nodeNamed(graph, "Virtual NAS");
    const router = nodeNamed(graph, "Virtual router");
    assert.equal(guest.parentId, host.nodeId);
    assert.equal(router.parentId, host.nodeId);
    assert.deepEqual(
      host.addresses.map(({ address, scope }) => [address, scope]),
      [
        ["172.18.0.1", "host"],
        ["10.8.10.2", "lan"],
      ],
    );
    assert.ok(
      graph.links.some(
        ({ sourceId, targetId }) =>
          sourceId === guest.nodeId && targetId === router.nodeId,
      ),
    );
  });
});

void it("shows one shared unobserved cloud gateway and preserves the role of public addresses", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    const phases = await loadNetworkScenario(world, "vps-fleet");
    const graph = await topology(world);
    assert.equal(graph.nodes.length, 21);
    const gateway = nodeNamed(graph, "10.12.0.1");
    assert.equal(gateway.claimAuthority, "neighbor");
    assert.equal(gateway.healthState, "unknown");
    assert.deepEqual(
      graph.links
        .filter(({ targetId }) => targetId === gateway.nodeId)
        .map(({ sourceId }) => sourceId),
      [nodeNamed(graph, "VPS 1").nodeId, nodeNamed(graph, "VPS 4").nodeId],
    );
    assert.notDeepEqual(nodeNamed(graph, "VPS 7").lanScopes, gateway.lanScopes);
    assert.ok(
      graph.links.some(
        ({ sourceId, targetId, kind }) =>
          sourceId === nodeNamed(graph, "VPS 1").nodeId &&
          targetId === nodeNamed(graph, "VPS 5").nodeId &&
          kind === "neighbor",
      ),
    );
    const publicHost = nodeNamed(graph, "VPS 2");
    assert.deepEqual(
      publicHost.addresses
        .filter(({ scope }) => scope === "global")
        .map(({ address, addressRole }) => [address, addressRole]),
      [
        ["198.51.100.1", "egress"],
        ["203.0.113.2", "owned"],
      ],
    );
    assert.ok(
      graph.nodes.every(
        ({ addressConflicts }) => addressConflicts.length === 0,
      ),
    );

    await phases.advance();
    const expired = await topology(world);
    assert.equal(nodeNamed(expired, "VPS 1").healthState, "unknown");
    assert.ok(!expired.nodes.some(({ nodeId }) => nodeId === gateway.nodeId));
  });
});

void it("rejects invalid observations before they can claim a node or renew its lease", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    const { edgeToken } =
      await createScenarioClient(world).issueEdgeToken("validated-observer");
    for (const [observerId, leaseMs, output, status] of [
      [
        "validated-observer",
        undefined,
        { topology: { anchors: ["fixture:node"] } },
        400,
      ],
      [
        "validated-observer",
        1_000,
        {
          topology: {
            lanInterfaces: [{ interface: "eth0", address: "192.0.2.1" }],
          },
        },
        400,
      ],
      [
        "validated-observer",
        1_000,
        { topology: { labelHint: "forged", anchors: ["fixture:node"] } },
        400,
      ],
      [
        "validated-observer",
        1_000,
        {
          topology: {
            lanInterfaces: [
              { interface: "eth0", address: "192.0.2.1", cidr: "192.0.2.0/33" },
            ],
          },
        },
        400,
      ],
      [
        "other-observer",
        1_000,
        { topology: { anchors: ["fixture:node"] } },
        403,
      ],
    ] as const) {
      const response = await fetch(new URL("/api/ingest", world.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${edgeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          observerId,
          leaseMs,
          output,
          observedAt: world.clock.now(),
          envelopeId: "invalid",
          collectorId: "fixture:network",
          collectorVersion: "v1",
        }),
      });
      assert.equal(response.status, status);
      await response.json();
    }
    assert.deepEqual((await topology(world)).nodes, []);
  });
});

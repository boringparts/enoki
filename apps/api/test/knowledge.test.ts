import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, type TestContext } from "node:test";

import { startCenter } from "@enoki/api";
import { createTestWorld, type TestWorld } from "@enoki/api/testing";
import {
  createScenarioClient,
  loadNetworkScenario,
  loadScenarioKnowledge,
  networkScenarioNames,
  standardHomeSamples,
} from "@enoki/test-scenarios";

function centerRequest(world: Pick<TestWorld, "adminToken" | "url">) {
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

void it("reports Tailnet peer downtime from its last online contact across polls", async () => {
  const world = await createTestWorld({ now: 1735804800000 });
  await world.run(async ({ clock }) => {
    const scenario = createScenarioClient(world);
    const observerId = "tailnet-router";
    const { edgeToken } = await scenario.issueEdgeToken(observerId);
    const request = centerRequest(world);
    for (const [envelopeId, offlineForMs] of [
      ["first", 172800000],
      ["next", 172845000],
    ] as const) {
      await scenario.ingest(edgeToken, {
        observerId,
        collectorId: "builtin:tailscale",
        collectorVersion: "v1",
        envelopeId,
        leaseMs: 90_000,
        output: {
          topology: {
            neighbors: (
              [
                ["mobile", false, 1735632000000],
                ["unknown", false, null],
                ["known", envelopeId === "first", null],
              ] as const
            ).map(([name, online, lastSeen]) => ({
              anchors: [`tailnet:${name}`],
              attributes: {
                "overlay.dns_name": `${name}.example`,
                "overlay.tailnet.online": online,
                "overlay.tailnet.last_seen_at": lastSeen,
              },
            })),
          },
        },
      });
      const brief = await request("/api/brief");
      assert.equal(brief.status, 200);
      const { nodes } = await brief.json();
      assert.partialDeepStrictEqual(
        nodes.find(({ title }: { title: string }) => title === "mobile"),
        { lastSeenAt: 1735632000000, offlineForMs },
      );
      const unknown = nodes.find(
        ({ title }: { title: string }) => title === "unknown",
      );
      assert.equal(unknown.lastSeenAt, undefined);
      assert.equal(unknown.offlineForMs, undefined);
      if (envelopeId === "next") {
        assert.partialDeepStrictEqual(
          nodes.find(({ title }: { title: string }) => title === "known"),
          { lastSeenAt: 1735804800000, offlineForMs: 45_000 },
        );
      }
      clock.advance(45_000);
    }
  });
});

void it("keeps referenced peers and their knowledge available after the discovery lease expires", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    const scenario = createScenarioClient(world);
    const observerId = "router";
    const { edgeToken } = await scenario.issueEdgeToken(observerId);
    await scenario.ingest(edgeToken, {
      observerId,
      collectorId: "builtin:tailscale",
      collectorVersion: "v1",
      envelopeId: "discovery",
      leaseMs: 1000,
      output: {
        topology: {
          neighbors: ["manual", "case-peer", "check-peer", "unreferenced"].map(
            (name, index) => ({
              anchors: [`tailnet:${name}`],
              globalAddresses: [`100.64.0.${index + 1}`],
              attributes: { "overlay.dns_name": `${name}.example` },
            }),
          ),
        },
      },
    });
    const request = centerRequest(world);
    const first = await (await request("/api/brief")).json();
    const peerId = (name: string): string =>
      first.nodes.find(({ title }: { title: string }) => title === name).nodeId;
    const manual = peerId("manual");
    const noted = peerId("case-peer");
    const checked = peerId("check-peer");
    const unreferenced = peerId("unreferenced");
    const guardrail = {
      pointer: ["SSH via router"],
      taboo: ["Preserve boot options"],
    };
    assert.equal(
      (await request(`/api/nodes/${manual}/guardrail`, "PUT", guardrail))
        .status,
      200,
    );
    assert.equal(
      (
        await request("/api/cases", "POST", {
          caseId: "peer-finding",
          title: "Peer finding",
          verdict: "Use its Tailnet address",
          nodeIds: [noted],
        })
      ).status,
      201,
    );
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "checks/peer.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Check peer", source: "router", target: { node: "check-peer" }, ttlSeconds: 90,
  evaluate(ctx) { return ctx.down("Peer unavailable"); }
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());

    world.clock.advance(1001);
    await world.restart();
    const response = await request("/api/brief");
    assert.equal(response.status, 200);
    const brief = await response.json();
    assert.partialDeepStrictEqual(
      [manual, noted, checked].map((id) =>
        brief.nodes.find(({ nodeId }: { nodeId: string }) => nodeId === id),
      ),
      [
        {
          nodeId: manual,
          title: "manual",
          healthState: "unknown",
          guardrail,
          addresses: [{ address: "100.64.0.1" }],
        },
        {
          nodeId: noted,
          title: "case-peer",
          openCases: [
            { caseId: "peer-finding", verdict: "Use its Tailnet address" },
          ],
        },
        {
          nodeId: checked,
          title: "check-peer",
          checks: [{ checkId: "peer", verdict: { state: "down" } }],
        },
      ],
    );
    for (const id of [manual, noted, checked]) {
      const node = await request(`/api/nodes/${id}`);
      assert.equal(node.status, 200);
      assert.equal((await node.json()).nodeId, id);
    }
    assert.equal((await request(`/api/nodes/${unreferenced}`)).status, 404);
    assert.ok(
      !brief.nodes.some(
        ({ nodeId }: { nodeId: string }) => nodeId === unreferenced,
      ),
    );

    const router = first.nodes.find(
      ({ title }: { title: string }) => title === observerId,
    );
    assert.ok(router);
    assert.equal(
      (await request(`/api/nodes/${router.nodeId}/retire`, "POST", {})).status,
      200,
    );
    const afterObserverRetirement = await request(`/api/nodes/${manual}`);
    assert.equal(afterObserverRetirement.status, 200);
    assert.partialDeepStrictEqual(await afterObserverRetirement.json(), {
      nodeId: manual,
      guardrail,
    });

    assert.equal(
      (await request(`/api/nodes/${manual}/retire`, "POST", {})).status,
      200,
    );
    assert.ok(
      !(await (await request("/api/brief")).json()).nodes.some(
        ({ nodeId }: { nodeId: string }) => nodeId === manual,
      ),
    );
    assert.partialDeepStrictEqual(
      await (await request(`/api/nodes/${manual}`)).json(),
      { nodeId: manual, lifecycle: "retired", guardrail },
    );
  });
});

void it("keeps a referenced shared next hop after both observations expire", async () => {
  const world = await createTestWorld();
  await world.run(async ({ clock }) => {
    const beforeDiscovery = clock.now();
    const discoveredAt = clock.advance(5000);
    const scenario = createScenarioClient(world);
    for (const [observerId, address] of [
      ["router-a", "10.1.0.2"],
      ["router-b", "10.1.0.3"],
    ] as const) {
      const { edgeToken } = await scenario.issueEdgeToken(observerId);
      await scenario.ingest(edgeToken, {
        observerId,
        collectorId: "fixture:network",
        collectorVersion: "v1",
        envelopeId: "route",
        leaseMs: 1000,
        output: {
          topology: {
            lanInterfaces: [
              {
                interface: "eth0",
                address,
                cidr: "10.1.0.0/24",
                gatewayIp: "10.1.0.1",
                neighbors: [["10.1.0.1", "02:11:22:33:44:55"]],
              },
            ],
          },
        },
      });
    }
    const request = centerRequest(world);
    const live = await (await request("/api/topology")).json();
    const gateway = live.nodes.find(
      ({ title }: { title: string }) => title === "10.1.0.1",
    );
    assert.ok(gateway);
    const nodePath = `/api${gateway.href}`;
    const guardrail = { pointer: ["SSH via the shared gateway"], taboo: [] };
    assert.equal(
      (await request(`${nodePath}/guardrail`, "PUT", guardrail)).status,
      200,
    );
    const historical = await (
      await request(`/api/topology?at=${beforeDiscovery}`)
    ).json();
    assert.ok(
      !historical.nodes.some(
        ({ nodeId }: { nodeId: string }) => nodeId === gateway.nodeId,
      ),
    );
    assert.equal(
      (await request(`${nodePath}?at=${beforeDiscovery}`)).status,
      404,
    );
    clock.advance(1001);
    const node = await request(nodePath);
    assert.equal(node.status, 200);
    const expected = {
      nodeId: gateway.nodeId,
      title: "10.1.0.1",
      healthState: "unknown",
      lastSeenAt: discoveredAt,
      guardrail,
      addresses: [{ address: "10.1.0.1", scope: "lan" }],
    };
    assert.partialDeepStrictEqual(await node.json(), expected);
    assert.deepEqual(
      await (await request(`${nodePath}/guardrail`)).json(),
      guardrail,
    );
    const brief = await (await request("/api/brief")).json();
    assert.partialDeepStrictEqual(
      brief.nodes.find(
        ({ nodeId }: { nodeId: string }) => nodeId === gateway.nodeId,
      ),
      { ...expected, offlineForMs: 1001 },
    );
    const current = await (await request("/api/topology")).json();
    assert.deepEqual(current.links, []);
  });
});

void it("keeps the latest bounded guardrail and uses manual naming for a discovered node", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    const { discovery, discoveredTitle } = standardHomeSamples.anchorUpgrade;
    const scenario = createScenarioClient(world);
    const { edgeToken } = await scenario.issueEdgeToken(discovery.observerId);
    await scenario.ingest(edgeToken, discovery);
    const request = centerRequest(world);
    const graph = await (await request("/api/topology")).json();
    const peer = graph.nodes.find(
      ({ title }: { title: string }) => title === discoveredTitle,
    );
    assert.ok(peer);
    const path = `/api/nodes/${peer.nodeId}/guardrail`;
    const guardrail = {
      name: "Camera",
      role: "Entry video",
      pointer: ["SSH via the router"],
      taboo: ["Keep flash read-only"],
    };
    const saved = await request(path, "PUT", guardrail);
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), guardrail);
    for (const invalid of [
      { ...guardrail, pointer: ["x".repeat(1000)] },
      { ...guardrail, taboo: ["  "] },
      { ...guardrail, pointer: Array.from({ length: 50 }, () => "short") },
      { ...guardrail, notes: "extra" },
    ]) {
      const rejected = await request(path, "PUT", invalid);
      assert.equal(rejected.status, 400);
      await rejected.json();
    }
    await world.restart();
    assert.deepEqual(await (await request(path)).json(), guardrail);
    assert.partialDeepStrictEqual(
      await (await request(`/api${peer.href}`)).json(),
      {
        nodeId: peer.nodeId,
        title: "Camera",
        role: "Entry video",
        guardrail,
      },
    );
    const replacement = { pointer: ["Use ops account"], taboo: [] };
    assert.equal((await request(path, "PUT", replacement)).status, 200);
    assert.deepEqual(await (await request(path)).json(), replacement);
  });
});

void it("archives a case only with a final verdict and a real guarding check or exemption", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    const request = centerRequest(world);
    const brief = {
      caseId: "dns-loss",
      title: "Intermittent DNS",
      nodeIds: [],
      verdict: "DNS dropped after a reboot",
    };
    const path = "/api/cases/dns-loss";
    assert.equal((await request("/api/cases", "POST", brief)).status, 201);
    assert.equal((await request("/api/cases", "POST", brief)).status, 409);
    assert.equal(
      (
        await request(`${path}/entries`, "POST", {
          kind: "hypothesis_rejected",
          text: "The resolver was reachable",
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await request(path, "PATCH", {
          verdict: "The forwarder lost its route",
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await request(`${path}/entries`, "POST", {
          kind: "decision",
          text: "Restore the route at boot",
        })
      ).status,
      201,
    );
    for (const [body, status] of [
      [{ exemption: "One-off migration" }, 400],
      [{ verdict: "Final" }, 400],
      [{ verdict: "Final", checkIds: ["absent-check"] }, 422],
      [
        {
          verdict: "Final",
          checkIds: ["absent-check"],
          exemption: "One-off migration",
        },
        400,
      ],
      [
        {
          verdict: "The forwarder lost its route",
          exemption: "One-off migration",
        },
        422,
      ],
    ] as const) {
      assert.equal(
        (await request(`${path}/archive`, "POST", body)).status,
        status,
      );
    }
    world.clock.advance(1000);
    const archivedAt = world.clock.now();
    const resolution = {
      verdict: "Boot ordering caused DNS loss; migration restored it",
      exemption: "One-off migration",
    };
    const archive = await request(`${path}/archive`, "POST", resolution);
    assert.equal(archive.status, 200);
    assert.partialDeepStrictEqual(await archive.json(), {
      caseId: brief.caseId,
      verdict: resolution.verdict,
      archivedAt,
      resolution: { exemption: resolution.exemption },
      entries: [
        { kind: "hypothesis_rejected", text: "The resolver was reachable" },
        { kind: "decision", text: "Restore the route at boot" },
      ],
    });
    assert.equal(
      (
        await request(`${path}/entries`, "POST", {
          kind: "finding",
          text: "Later",
        })
      ).status,
      409,
    );
    assert.equal(
      (await request(path, "PATCH", { verdict: "Later" })).status,
      409,
    );
    assert.equal(
      (await request("/api/cases", "POST", { ...brief, caseId: "still-open" }))
        .status,
      201,
    );
    await world.restart();
    assert.partialDeepStrictEqual(await (await request("/api/cases")).json(), {
      cases: [
        { caseId: "still-open" },
        { caseId: brief.caseId, archivedAt, verdict: resolution.verdict },
      ],
    });
    assert.partialDeepStrictEqual(
      await (await request("/api/timeline")).json(),
      {
        events: [
          {
            kind: "caseArchived",
            caseId: brief.caseId,
            observedAt: archivedAt,
            verdict: resolution.verdict,
          },
        ],
      },
    );
  });
});

void it("keeps knowledge and a named check on the anchored device, then retires and rebinds its knowledge", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    const request = centerRequest(world);
    const scenario = createScenarioClient(world);
    const {
      anchor,
      discovery,
      beforeAnchor,
      self,
      sameNameAndAddress,
      discoveredTitle,
      enrolledTitle,
    } = standardHomeSamples.anchorUpgrade;
    const router = await scenario.issueEdgeToken(discovery.observerId);
    const enrolled = await scenario.issueEdgeToken(self.observerId);
    const replacement = await scenario.issueEdgeToken(
      sameNameAndAddress.observerId,
    );
    await scenario.ingest(router.edgeToken, discovery);
    const { nodes: initial, links } = await (
      await request("/api/topology")
    ).json();
    const peer = initial.find(
      ({ title }: { title: string }) => title === discoveredTitle,
    );
    const home = initial.find(
      ({ title }: { title: string }) => title === "Home router",
    );
    assert.ok(peer);
    assert.ok(home);
    const peerLink = links.find(
      ({ targetId }: { targetId: string }) => targetId === peer.nodeId,
    );
    assert.ok(peerLink);
    const nodePath = `/api${peer.href}`;
    const note = {
      pointer: ["Read /etc/local.conf"],
      taboo: ["Keep its old kernel"],
      name: "Observed device",
    };
    assert.equal(
      (await request(`${nodePath}/guardrail`, "PUT", note)).status,
      200,
    );
    const caseId = "router-peer-link";
    assert.equal(
      (
        await request("/api/cases", "POST", {
          caseId,
          title: "Intermittent route",
          verdict: "Tracing the peer",
          nodeIds: [peer.nodeId, home.nodeId],
        })
      ).status,
      201,
    );
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const source = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Peer link",
  source: "${home.nodeId}",
  target: { node: "${peer.nodeId}" },
  ttlSeconds: 60,
  evaluate(ctx) { return ctx.target?.healthState === "unknown" ? ctx.down("Peer unavailable") : ctx.degraded("Route is flapping"); }
} satisfies CheckDefinition;`;
    const push = await request("/api/workspace/push", "POST", {
      state,
      files: { ...files, "checks/peer-link.ts": source },
    });
    assert.equal(push.status, 200, await push.clone().text());
    world.clock.advance(10);
    const machineAnchor = "machine:living-room";
    await scenario.ingest(enrolled.edgeToken, {
      ...beforeAnchor,
      leaseMs: 60_000,
      output: {
        ...beforeAnchor.output,
        topology: { anchors: [machineAnchor] },
      },
    });
    world.clock.advance(10);
    await scenario.ingest(enrolled.edgeToken, {
      ...self,
      output: {
        ...self.output,
        topology: {
          ...self.output.topology,
          anchors: [machineAnchor, anchor],
        },
      },
    });
    const beforeRetirement = world.clock.now();
    assert.partialDeepStrictEqual(await (await request(nodePath)).json(), {
      nodeId: peer.nodeId,
      href: peer.href,
      title: enrolledTitle,
      claimAuthority: "self",
      guardrail: note,
      checks: [{ checkId: "peer-link", targetId: peer.nodeId }],
      openCaseCount: 1,
    });
    const upgraded = await (await request("/api/topology")).json();
    assert.deepEqual(
      upgraded.links.find(
        ({ linkId }: { linkId: string }) => linkId === peerLink.linkId,
      ),
      peerLink,
    );
    assert.deepEqual(
      (await (await request(`/api/cases/${caseId}`)).json()).nodeIds,
      [home.nodeId, peer.nodeId],
    );
    world.clock.advance(10);
    await scenario.ingest(replacement.edgeToken, sameNameAndAddress);
    const { nodes } = await (await request("/api/nodes")).json();
    const other = nodes.find(
      ({ nodeId, title }: { nodeId: string; title: string }) =>
        title === enrolledTitle && nodeId !== peer.nodeId,
    );
    assert.ok(other);
    assert.equal(other.guardrail, undefined);
    assert.deepEqual(other.checks, []);
    assert.equal(other.openCaseCount, undefined);

    const retiredAt = world.clock.now();
    const retirement = await request(`${nodePath}/retire`, "POST", {
      rebindTo: other.nodeId,
    });
    assert.equal(retirement.status, 200);
    assert.partialDeepStrictEqual(await retirement.json(), {
      nodeId: peer.nodeId,
      retiredAt,
      rebindTo: other.nodeId,
    });
    const frozen = await (await request(nodePath)).json();
    await world.restart();
    world.clock.advance(60_000);
    const restarted = createScenarioClient(world);
    for (const observedAt of [retiredAt - 1, world.clock.now()]) {
      await restarted.ingest(enrolled.edgeToken, {
        ...self,
        envelopeId: `after-retirement-${observedAt}`,
        observedAt,
        output: {
          attributes: { "sys.name": "Late upload" },
          topology: {
            globalAddresses: [{ address: "192.0.2.67", role: "owned" }],
          },
        },
      });
    }
    for (const path of [
      "/api/topology",
      "/api/nodes",
      "/api/global",
      "/api/brief",
    ]) {
      const active = await (await request(path)).json();
      assert.ok(
        active.nodes.every(
          ({ nodeId }: { nodeId: string }) => nodeId !== peer.nodeId,
        ),
      );
    }
    const archived = await (await request(nodePath)).json();
    assert.deepEqual(archived.checks, []);
    assert.equal(archived.guardrail, undefined);
    assert.deepEqual(archived.addresses, frozen.addresses);
    assert.deepEqual(archived.attributeHistory, frozen.attributeHistory);
    assert.deepEqual(archived.attributes, frozen.attributes);
    assert.partialDeepStrictEqual(archived, {
      healthState: "unknown",
      coverageState: "unchecked",
      nodeIndicator: "unknown",
      lifecycle: "retired",
      retiredAt,
      title: enrolledTitle,
    });
    assert.partialDeepStrictEqual(
      await (await request(`${nodePath}?at=${beforeRetirement}`)).json(),
      {
        lifecycle: "alwaysOn",
        healthState: "up",
        checks: [{ checkId: "peer-link", targetId: peer.nodeId }],
      },
    );
    const reused = await (await request(`/api${other.href}`)).json();
    assert.partialDeepStrictEqual(reused, {
      guardrail: note,
      openCaseCount: 1,
    });
    assert.deepEqual(reused.addressConflicts, []);
    assert.deepEqual(reused.checks, []);
    assert.deepEqual(
      (await (await request(`/api/cases/${caseId}`)).json()).nodeIds,
      [home.nodeId, other.nodeId],
    );
    const archive = await request(`/api/cases/${caseId}/archive`, "POST", {
      verdict: "The old node was decommissioned",
      checkIds: ["peer-link"],
    });
    assert.equal(archive.status, 200);
    assert.deepEqual((await archive.json()).resolution, {
      checkIds: ["peer-link"],
    });
    const { events } = await (
      await request(`/api/timeline?from=${retiredAt}`)
    ).json();
    assert.ok(
      !events.some(
        (event: { kind: string; checkId?: string; observedAt: number }) =>
          event.kind === "transitionEvent" &&
          event.checkId === "peer-link" &&
          event.observedAt > retiredAt,
      ),
    );
    assert.ok(
      events.some(
        (event: { kind: string; nodeId: string }) =>
          event.kind === "nodeRetired" && event.nodeId === peer.nodeId,
      ),
    );
  });
});

void it("loads troubleshooting knowledge for each network scenario through the center", async () => {
  for (const name of networkScenarioNames) {
    const world = await createTestWorld();
    await world.run(async () => {
      await loadNetworkScenario(world, name);
      const { nodeId, openCaseId, archivedCaseId } =
        await loadScenarioKnowledge(world, name);
      const headers = { Authorization: `Bearer ${world.adminToken}` };
      const brief = await (
        await fetch(new URL("/api/brief", world.url), { headers })
      ).json();
      assert.partialDeepStrictEqual(brief.cases, [
        { caseId: openCaseId },
        { caseId: archivedCaseId, archivedAt: world.clock.now() },
      ]);
      const node = brief.nodes.find(
        (entry: { nodeId: string }) => entry.nodeId === nodeId,
      );
      assert.ok(node);
      assert.ok(node.guardrail.pointer.length);
      assert.ok(node.guardrail.taboo.length);
      assert.equal(node.openCases[0]?.caseId, openCaseId);
    });
  }
});

void it("accepts late observations without running checks on a retired source or target", async () => {
  const evaluations: number[] = [];
  const world = await createTestWorld({
    writeFailureLog(event) {
      if (event.event === "check_evaluation") evaluations.push(event.at);
    },
  });
  await world.run(async () => {
    const { discovery, discoveredTitle } = standardHomeSamples.anchorUpgrade;
    const scenario = createScenarioClient(world);
    const { edgeToken } = await scenario.issueEdgeToken(discovery.observerId);
    await scenario.ingest(edgeToken, discovery);
    const request = centerRequest(world);
    const { nodes } = await (await request("/api/nodes")).json();
    const peer = nodes.find(
      (node: { title: string }) => node.title === discoveredTitle,
    );
    const router = nodes.find(
      (node: { title: string }) => node.title === "Home router",
    );
    assert.ok(peer);
    assert.ok(router);
    const { files, state } = await (
      await request("/api/workspace/pull")
    ).json();
    for (const [id, binding] of [
      ["source", `source: "${router.nodeId}"`],
      [
        "target",
        `source: "${peer.nodeId}", target: { node: "${router.nodeId}" }`,
      ],
    ]) {
      files[`checks/${id}.ts`] =
        `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "${id}", ${binding}, ttlSeconds: 60,
  evaluate(ctx) {
    return ctx.node("${router.nodeId}").attr("sys.name") === "Home router" ? ctx.up() : ctx.down("Renamed");
  }
} satisfies CheckDefinition;`;
    }
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    const originalAt = world.clock.now();
    world.clock.advance(2);
    await scenario.ingest(edgeToken, { ...discovery, envelopeId: "confirmed" });
    const lastAt = world.clock.now();
    world.clock.advance(1);
    assert.equal(
      (await request(`/api${router.href}/retire`, "POST", {})).status,
      200,
    );
    world.clock.advance(1);
    await scenario.ingest(edgeToken, {
      ...discovery,
      observedAt: originalAt + 1,
      envelopeId: "late-name",
      output: { attributes: { "sys.name": "Late name" } },
    });
    world.dumpLogs();
    assert.ok(evaluations.includes(originalAt));
    assert.ok(!evaluations.includes(world.clock.now()));
    const historical = await (await request(`/api/global?at=${lastAt}`)).json();
    assert.equal(historical.uptime.length, 2);
    for (const check of historical.uptime)
      assert.deepEqual(check.counts, {
        up: 2,
        degraded: 0,
        down: 0,
        unknown: 0,
      });
    const late = await (
      await request(`/api${router.href}?at=${originalAt + 1}`)
    ).json();
    assert.equal(late.attributes["sys.name"], "Late name");
  });
});

async function legacyRetirementWorld(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "enoki-legacy-retirement-"));
  const databasePath = join(directory, "center.db");
  let at = 1_730_000_000_000;
  const options = {
    adminToken: "legacy-retirement-admin",
    databasePath,
    port: 0,
    clock: {
      now: () => at,
      advance: (milliseconds: number) => (at += milliseconds),
    },
    log() {},
  };
  let center = await startCenter(options);
  t.after(async () => {
    try {
      await center.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  return {
    ...options,
    get url() {
      return center.url;
    },
    async reopenLegacyDatabase() {
      await center.close();
      // Older databases kept the title and observation time without the materialized snapshot.
      const old = new DatabaseSync(databasePath);
      try {
        old.exec("ALTER TABLE retirements DROP COLUMN snapshot");
      } finally {
        old.close();
      }
      center = await startCenter(options);
    },
  };
}

void it("captures a timestamp-only retirement when an older database first reopens", async (t) => {
  const world = await legacyRetirementWorld(t);
  const { discovery, discoveredTitle } = standardHomeSamples.anchorUpgrade;
  const scenario = createScenarioClient(world);
  const { edgeToken } = await scenario.issueEdgeToken(discovery.observerId);
  await scenario.ingest(edgeToken, discovery);
  const request = centerRequest(world);
  const { nodes } = await (await request("/api/nodes")).json();
  const peer = nodes.find(
    (node: { title: string }) => node.title === discoveredTitle,
  );
  const router = nodes.find(
    (node: { title: string }) => node.title === "Home router",
  );
  assert.ok(peer);
  assert.ok(router);
  for (const node of [peer, router]) {
    assert.equal(
      (await request(`/api${node.href}/retire`, "POST", {})).status,
      200,
    );
  }
  await world.reopenLegacyDatabase();
  world.clock.advance(10);
  await createScenarioClient(world).ingest(edgeToken, {
    ...discovery,
    envelopeId: "backfill",
    observedAt: world.clock.now() - 10,
    output: {
      attributes: { "sys.name": "Late name" },
      topology: {
        globalAddresses: [{ role: "owned", address: "192.0.2.99" }],
      },
    },
  });
  for (const node of [peer, router]) {
    const response = await request(`/api${node.href}`);
    assert.equal(response.status, 200);
    const archived = await response.json();
    assert.equal(archived.title, node.title);
    assert.deepEqual(archived.attributes, node.attributes);
    assert.deepEqual(archived.addresses, node.addresses);
    assert.equal(archived.coverageState, "unchecked");
    assert.deepEqual(archived.checks, []);
  }
});

void it("preserves the retired guest's missing parent after its former host acquires a known identity", async (t) => {
  const world = await legacyRetirementWorld(t);
  const scenario = await loadNetworkScenario(world, "standard-home");
  const request = centerRequest(world);
  const { nodes } = await (await request("/api/nodes")).json();
  const host = nodes.find(
    (node: { title: string }) => node.title === "Home NAS",
  );
  const guest = nodes.find(
    (node: { title: string }) => node.title === "Home guest",
  );
  assert.ok(host);
  assert.ok(guest);
  assert.equal(guest.parentId, host.nodeId);
  world.clock.advance(10);
  assert.equal(
    (await request(`/api${host.href}/retire`, "POST", {})).status,
    200,
  );
  world.clock.advance(10);
  assert.equal(
    (await request(`/api${guest.href}/retire`, "POST", {})).status,
    200,
  );
  world.clock.advance(10);
  await scenario.ingest({
    ...standardHomeSamples.anchorUpgrade.self,
    observerId: "home-nas",
    envelopeId: "confirmed-identity",
  });
  const guestPath = `/api${guest.href}`;
  const frozen = await (await request(guestPath)).json();
  assert.equal(frozen.lifecycle, "retired");
  assert.equal(frozen.parentId, undefined);
  await world.reopenLegacyDatabase();
  const migrated = await (await request(guestPath)).json();
  assert.equal(migrated.lifecycle, "retired");
  assert.equal(migrated.parentId, undefined);
});

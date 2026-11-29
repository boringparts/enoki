import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld, type TestWorld } from "@enoki/api/testing";
import {
  createScenarioClient,
  loadNetworkScenario,
  loadScenarioKnowledge,
  networkScenarioNames,
  standardHomeSamples,
} from "@enoki/test-scenarios";

function centerRequest(world: TestWorld) {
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
  evaluate(ctx) { return ctx.degraded("Route is flapping"); }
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
      authority: "self",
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
    await world.restart();
    for (const path of ["/api/topology", "/api/nodes", "/api/global"]) {
      const active = await (await request(path)).json();
      assert.ok(
        active.nodes.every(
          ({ nodeId }: { nodeId: string }) => nodeId !== peer.nodeId,
        ),
      );
    }
    assert.partialDeepStrictEqual(await (await request(nodePath)).json(), {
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

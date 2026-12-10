import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, type TestContext } from "node:test";

import { startCenter, type CenterLogEvent } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import {
  caseEntriesResponseSchema,
  caseEntryAppendResponseSchema,
  caseEntryDetailSchema,
  caseRecordSchema,
  caseIndexListSchema,
  caseIndexWithIncludesSchema,
  caseSurfaceSchema,
  guardrailSchema,
  nodeSurfaceSchema,
  topologyGraphSchema,
  probeResultsCollectionSchema,
} from "@enoki/core";
import {
  createScenarioClient,
  loadNetworkScenario,
  readScenarioSamples,
} from "@enoki/test-scenarios";

import {
  archivedObserver,
  centerRequest,
  laptopPeer,
  metric,
} from "./center.ts";

function homeSamples(observerId: string, collectorId: string) {
  return readScenarioSamples("hybrid-home", { observerId, collectorId });
}
void it("keeps the latest bounded guardrail and uses manual naming for a discovered node", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    const [discovery] = homeSamples("nas", "builtin:tailscale");
    assert.ok(discovery);
    await archivedObserver(world)(discovery);
    const request = centerRequest(world);
    const graph = await (await request("/api/topology")).json();
    const peer = graph.nodes.find(
      (n: { claimAuthority: string }) => n.claimAuthority === "neighbor",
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

void it("uses the same self-attested node title in the node page and case index", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    const request = centerRequest(world);
    const send = archivedObserver(world);
    const base = {
      observerId: "edge-laptop",
      collectorId: "system",
      collectorVersion: "1",
      leaseMs: 60_000,
    };
    await send({
      ...base,
      envelopeId: "discover",
      observedAt: world.clock.now(),
      output: {
        topology: { anchors: ["wg:edge-laptop"] },
        attributes: { "overlay.dns_name": "laptop.tailnet" },
      },
    });
    const graph = topologyGraphSchema.parse(
      await (await request("/api/topology")).json(),
    );
    const node = graph.nodes[0];
    assert.ok(node);
    assert.equal(
      (
        await request(`/api/nodes/${node.nodeId}/guardrail`, "PUT", {
          name: "manual-name",
          pointer: [],
          taboo: [],
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await request("/api/cases", "POST", {
          caseId: "laptop-incident",
          title: "Laptop incident",
          verdict: "Open",
          nodeIds: [node.nodeId],
        })
      ).status,
      201,
    );
    for (const [index, attributes, expected] of [
      [0, {}, "edge-laptop"],
      [1, { "sys.hostname": "local-laptop" }, "local-laptop"],
      [2, { "sys.name": "Laptop", "sys.hostname": "local-laptop" }, "Laptop"],
    ] as const) {
      if (index > 0) {
        await send({
          ...base,
          envelopeId: `name-${index}`,
          observedAt: world.clock.advance(1),
          output: { attributes },
        });
      }
      const page = nodeSurfaceSchema.parse(
        await (await request(`/api${node.href}`)).json(),
      );
      const cases = caseIndexListSchema.parse(
        await (await request("/api/cases")).json(),
      );
      assert.equal(page.title, expected);
      assert.deepEqual(cases.nodes, [
        { nodeId: node.nodeId, href: node.href, title: expected },
      ]);
    }
  });
});

void it("validates single case filters and replay times after authentication", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    const request = centerRequest(world);
    const [discovery] = homeSamples("nas", "builtin:tailscale");
    assert.ok(discovery);
    await archivedObserver(world)(discovery);
    const graph = await (await request("/api/topology")).json();
    const nas = graph.nodes.find(
      (node: { title: string }) => node.title === "nas",
    );
    assert.ok(nas);
    const file = {
      caseId: "incident",
      title: "Incident",
      verdict: "Open",
      nodeIds: [nas.nodeId],
    };
    assert.equal((await request("/api/cases", "POST", file)).status, 201);
    for (const query of ["nodde=a", "at=0&at=0", "node=a&node=b", "=unknown"]) {
      const path = `/api/cases?${query}`;
      const rejected = await request(path);
      assert.equal(rejected.status, 400, query);
      assert.deepEqual(await rejected.json(), { code: "invalid_query" });
      const anonymous = await fetch(new URL(path, world.url));
      assert.equal(anonymous.status, 401, query);
      assert.deepEqual(await anonymous.json(), { code: "unauthorized" });
    }
    const invalidTime = await request("/api/cases?at=0.5");
    assert.equal(invalidTime.status, 400);
    assert.deepEqual(await invalidTime.json(), {
      code: "invalid_observation_time",
    });
    const path = `/api/cases?node=${encodeURIComponent(nas.nodeId)}`;
    const live = await request(path);
    assert.equal(live.status, 200);
    const liveIndex = caseIndexListSchema.parse(await live.json());
    assert.partialDeepStrictEqual(liveIndex, {
      cases: [{ ...file, verdictScope: "current" }],
      nodes: [{ nodeId: nas.nodeId, title: "nas" }],
    });
    const beforeCase = await request(`${path}&at=0`);
    assert.equal(beforeCase.status, 200);
    assert.deepEqual(await beforeCase.json(), { cases: [], nodes: [] });
    for (const invalidInclude of ["", "entries,entries", "bogus", "entries,"]) {
      const bad = await request(
        `/api/cases?include=${encodeURIComponent(invalidInclude)}`,
      );
      assert.equal(bad.status, 400, invalidInclude);
      assert.deepEqual(await bad.json(), { code: "invalid_query" });
    }
    const filtered = await request("/api/cases?node=absent&at=0");
    assert.equal(filtered.status, 200);
    assert.deepEqual(await filtered.json(), { cases: [], nodes: [] });
  });
});

void it("archives a case only with a final verdict and a real guarding rule or exemption", async () => {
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
      [{ verdict: "Final", ruleIds: ["absent-rule"] }, 422],
      [{ verdict: "Final", ruleIds: ["builtin:absent"] }, 422],
      [{ verdict: "Final", ruleIds: ["unknown/rule.ts"] }, 400],
      [
        {
          verdict: "Final",
          ruleIds: ["absent-rule"],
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
    const builtinCase = {
      ...brief,
      caseId: "builtin-guarded",
      verdict: "Investigating host loss",
    };
    assert.equal(
      (await request("/api/cases", "POST", builtinCase)).status,
      201,
    );
    const builtinArchivedAt = world.clock.advance(1);
    const builtinArchived = await request(
      "/api/cases/builtin-guarded/archive",
      "POST",
      {
        verdict: "Covered by node-offline builtin alert",
        ruleIds: ["builtin:node-offline"],
      },
    );
    assert.equal(builtinArchived.status, 200);
    assert.deepEqual((await builtinArchived.json()).resolution, {
      ruleIds: ["builtin:node-offline"],
    });
    assert.equal(
      (await request("/api/cases", "POST", { ...brief, caseId: "still-open" }))
        .status,
      201,
    );
    await world.restart();
    assert.partialDeepStrictEqual(await (await request("/api/cases")).json(), {
      cases: [
        { caseId: "still-open" },
        {
          caseId: "builtin-guarded",
          verdict: "Covered by node-offline builtin alert",
        },
        { caseId: brief.caseId, archivedAt, verdict: resolution.verdict },
      ],
    });
    assert.partialDeepStrictEqual(
      await (await request("/api/timeline")).json(),
      {
        events: [
          {
            kind: "caseArchived",
            caseId: "builtin-guarded",
            observedAt: builtinArchivedAt,
          },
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

void it("keeps knowledge and a named probe on the anchored device, then retires and rebinds its knowledge", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    const request = centerRequest(world);
    const scenario = await loadNetworkScenario(world, "hybrid-home");
    const { nodes: initial } = await (await request("/api/topology")).json();
    const peer = initial.find((n: { title: string }) => n.title === "laptop");
    const home = initial.find((n: { title: string }) => n.title === "router");
    assert.equal(peer.claimAuthority, "neighbor");
    assert.ok(home);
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
    const probeSource = `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Peer link",
  source: "${home.nodeId}",
  target: { node: "${peer.nodeId}" },
  ttlSeconds: 60,
  evaluate(ctx) {
    return ctx.target?.onlineState === "unmanaged"
      ? ctx.down({ value: "unreachable" })
      : ctx.up({ value: "reachable" });
  }
} satisfies ProbeDefinition;`;
    const alertSource = `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "Peer link down",
  evaluate(ctx) {
    const p = ctx.probe("peer-link");
    if (p === undefined || p.state === "unknown") return ctx.notApplicable();
    return p.state === "down" ? ctx.warning({ value: "down" }) : ctx.ok();
  }
} satisfies AlertDefinition;`;
    const push = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "probes/peer-link.ts": probeSource,
        "alerts/peer-link-down.ts": alertSource,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());
    await scenario.advance();
    const beforeRetirement = world.clock.now();
    assert.partialDeepStrictEqual(await (await request(nodePath)).json(), {
      nodeId: peer.nodeId,
      href: peer.href,
      title: "laptop",
      guardrail: note,
      openCaseCount: 1,
    });
    const probeResultsBefore = probeResultsCollectionSchema.parse(
      await (await request(`/api/probe-results?node=${peer.nodeId}`)).json(),
    );
    assert.partialDeepStrictEqual(probeResultsBefore.items, [
      { probeId: "peer-link", targetId: peer.nodeId },
    ]);
    const otherRef = initial.find((n: { title: string }) => n.title === "nas");
    assert.ok(otherRef);
    const other = await (await request(`/api${otherRef.href}`)).json();
    assert.equal(other.guardrail, undefined);
    world.clock.advance(10);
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
    const later = readScenarioSamples(
      "hybrid-home",
      { observerId: "laptop", collectorId: "builtin:system" },
      scenario.startAt,
    ).find((s) => s.observedAt > retiredAt);
    assert.ok(later);
    await scenario.ingest(later);
    for (const path of ["/api/topology", "/api/nodes", "/api/brief"]) {
      const active = await (await request(path)).json();
      assert.ok(
        active.nodes.every(
          ({ nodeId }: { nodeId: string }) => nodeId !== peer.nodeId,
        ),
      );
    }
    const activeProbes = probeResultsCollectionSchema.parse(
      await (
        await request("/api/probe-results?include=recent,availability")
      ).json(),
    );
    assert.ok(
      activeProbes.items.every((item) => item.ownerNodeId !== peer.nodeId),
    );
    const archived = await (await request(nodePath)).json();
    assert.equal(archived.guardrail, undefined);
    assert.deepEqual(archived.addresses, frozen.addresses);
    assert.deepEqual(archived.attributeHistory, frozen.attributeHistory);
    assert.deepEqual(archived.attributes, frozen.attributes);
    assert.partialDeepStrictEqual(archived, {
      onlineState: "offline",
      nodeIndicator: "unmanaged",
      lifecycle: "retired",
      retiredAt,
      title: "laptop",
    });
    assert.deepEqual(archived.activeAlerts, []);
    assert.partialDeepStrictEqual(
      await (await request(`${nodePath}?at=${beforeRetirement}`)).json(),
      {
        lifecycle: "ephemeral",
        onlineState: "up",
      },
    );
    const historicalProbes = probeResultsCollectionSchema.parse(
      await (
        await request(
          `/api/probe-results?at=${beforeRetirement}&node=${peer.nodeId}`,
        )
      ).json(),
    );
    assert.partialDeepStrictEqual(historicalProbes.items, [
      { probeId: "peer-link", targetId: peer.nodeId },
    ]);
    const reused = await (await request(`/api${other.href}`)).json();
    assert.partialDeepStrictEqual(reused, {
      guardrail: note,
      openCaseCount: 1,
    });
    assert.deepEqual(reused.topologyConflicts, []);
    assert.deepEqual(
      (await (await request(`/api/cases/${caseId}`)).json()).nodeIds,
      [home.nodeId, other.nodeId].sort((a: string, b: string) =>
        a.localeCompare(b),
      ),
    );
    const archive = await request(`/api/cases/${caseId}/archive`, "POST", {
      verdict: "The old node was decommissioned",
      ruleIds: ["probes/peer-link.ts", "alerts/peer-link-down.ts"],
    });
    assert.equal(archive.status, 200);
    assert.deepEqual((await archive.json()).resolution, {
      ruleIds: ["probes/peer-link.ts", "alerts/peer-link-down.ts"],
    });
    const { events } = await (
      await request(`/api/timeline?from=${retiredAt}`)
    ).json();
    assert.ok(
      !events.some(
        (event: { kind: string; alertId?: string; observedAt: number }) =>
          event.kind === "transitionEvent" &&
          event.alertId === "peer-link-down" &&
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

void it("accepts late observations without running probes on a retired source or target", async () => {
  const evaluations: number[] = [];
  const world = await createTestWorld({
    writeFailureLog(event) {
      if (event.event === "probe_evaluation") evaluations.push(event.at);
    },
  });
  await world.run(async () => {
    const [first, late, confirmation] = homeSamples("nas", "builtin:system");
    const [discovery] = homeSamples("nas", "builtin:tailscale");
    assert.ok(first && late && confirmation && discovery);
    const send = archivedObserver(world);
    await send(first);
    await send(discovery);
    const request = centerRequest(world);
    const { nodes } = await (await request("/api/nodes")).json();
    const peer = nodes.find(
      (n: { claimAuthority: string }) => n.claimAuthority === "neighbor",
    );
    const router = nodes.find((n: { title: string }) => n.title === "nas");
    assert.ok(peer && router);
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
      files[`probes/${id}.ts`] =
        `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "${id}", ${binding}, ttlSeconds: 60,
  evaluate(ctx) {
    return ctx.node("${router.nodeId}").metric("sys.uptime_seconds") >= 0
      ? ctx.up()
      : ctx.down({ value: "renamed" });
  }
} satisfies ProbeDefinition;`;
    }
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    const originalAt = world.clock.now();
    await send(confirmation);
    const lastAt = world.clock.now();
    world.clock.advance(1);
    assert.equal(
      (await request(`/api${router.href}/retire`, "POST", {})).status,
      200,
    );
    world.clock.advance(1);
    await send(late);
    world.dumpLogs();
    assert.ok(evaluations.includes(originalAt));
    assert.ok(!evaluations.includes(world.clock.now()));
    const historical = probeResultsCollectionSchema.parse(
      await (
        await request(`/api/probe-results?at=${lastAt}&include=availability`)
      ).json(),
    );
    assert.equal(historical.items.length, 2);
    for (const probe of historical.items)
      assert.deepEqual(probe.availability?.counts, {
        up: 2,
        down: 0,
        unknown: 0,
      });
    const window = await (
      await request(
        `/api${router.href}/metrics/sys.uptime_seconds?from=${late.observedAt}&at=${late.observedAt}`,
      )
    ).json();
    assert.partialDeepStrictEqual(window.segments, [
      {
        points: [
          {
            observedAt: late.observedAt,
            value: metric(late, "sys.uptime_seconds"),
          },
        ],
      },
    ]);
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
    async reopenLegacyDatabase(
      downgrade = (old: DatabaseSync) =>
        old.exec("ALTER TABLE retirements DROP COLUMN snapshot"),
    ) {
      await center.close();
      const old = new DatabaseSync(databasePath);
      try {
        downgrade(old);
      } finally {
        old.close();
      }
      center = await startCenter(options);
    },
  };
}

void it("captures a timestamp-only retirement when an older database first reopens", async (t) => {
  const world = await legacyRetirementWorld(t);
  const [discovery] = homeSamples("nas", "builtin:tailscale");
  const [network] = homeSamples("nas", "builtin:network");
  assert.ok(discovery && network);
  const client = createScenarioClient(world);
  const { edgeToken } = await client.issueEdgeToken("nas");
  world.clock.advance(discovery.observedAt - world.clock.now());
  await client.ingest(edgeToken, discovery);
  const request = centerRequest(world);
  const { nodes } = await (await request("/api/nodes")).json();
  const peer = nodes.find(
    (n: { claimAuthority: string }) => n.claimAuthority === "neighbor",
  );
  const router = nodes.find(
    (n: { claimAuthority: string }) => n.claimAuthority === "self",
  );
  assert.ok(peer && router);
  const snapshots = await Promise.all(
    [peer, router].map(async (entry) =>
      (await request(`/api${entry.href}`)).json(),
    ),
  );
  for (const node of [peer, router]) {
    assert.equal(
      (await request(`/api${node.href}/retire`, "POST", {})).status,
      200,
    );
  }
  await world.reopenLegacyDatabase();
  world.clock.advance(10);
  await createScenarioClient(world).ingest(edgeToken, network);
  for (const node of snapshots) {
    const response = await request(`/api${node.href}`);
    assert.equal(response.status, 200);
    const archived = await response.json();
    assert.equal(archived.title, node.title);
    assert.deepEqual(archived.attributes, node.attributes);
    assert.deepEqual(archived.addresses, node.addresses);
    assert.equal(archived.nodeIndicator, "unmanaged");
    assert.deepEqual(archived.activeAlerts, []);
  }
});

void it("preserves the retired guest's missing parent when its former host later confirms a known identity", async (t) => {
  const world = await legacyRetirementWorld(t);
  const request = centerRequest(world);
  const [laptop] = homeSamples("laptop", "builtin:tailscale");
  assert.ok(laptop);
  const host = homeSamples("nas", "builtin:network").find(
    (s) => s.observedAt > laptop.observedAt,
  );
  const guest = homeSamples("dns", "builtin:network").find(
    (s) => s.observedAt > laptop.observedAt,
  );
  const identity = homeSamples("nas", "builtin:tailscale").find(
    (s) =>
      s.observedAt > laptop.observedAt && s.output.topology?.anchors?.length,
  );
  assert.ok(host && guest && identity);
  const send = archivedObserver(world);
  for (const sample of [laptop, host, guest]) await send(sample);
  const { nodes } = await (await request("/api/topology")).json();
  const nodeDetails = await Promise.all(
    nodes.map(async (n: { nodeId: string; href: string }) =>
      (await request(`/api${n.href}`)).json(),
    ),
  );
  const formerHost = nodeDetails.find(
    (n: { addresses: { address: string }[] }) =>
      n.addresses.some((a) => a.address === "192.168.10.20"),
  );
  const child = nodes.find(
    (n: { parentId?: string }) =>
      n.parentId === formerHost?.nodeId && n.parentId !== undefined,
  );
  assert.ok(
    formerHost && child,
    JSON.stringify(
      nodes.map((n: { nodeId: string; parentId?: string; title: string }) => [
        n.title,
        n.nodeId,
        n.parentId,
      ]),
    ),
  );
  world.clock.advance(10);
  assert.equal(
    (await request(`/api${formerHost.href}/retire`, "POST", {})).status,
    200,
  );
  world.clock.advance(10);
  assert.equal(
    (await request(`/api${child.href}/retire`, "POST", {})).status,
    200,
  );
  world.clock.advance(10);
  await send(identity);
  const guestPath = `/api${child.href}`;
  const frozen = await (await request(guestPath)).json();
  assert.equal(frozen.lifecycle, "retired");
  assert.equal(frozen.parentId, undefined);
  await world.reopenLegacyDatabase();
  const migrated = await (await request(guestPath)).json();
  assert.equal(migrated.lifecycle, "retired");
  assert.equal(migrated.parentId, undefined);
});

void it("retains referenced peers across lease expiry and restart, and forgets an unreferenced peer", async () => {
  const [discovery] = homeSamples("nas", "builtin:tailscale");
  assert.ok(discovery?.leaseMs);
  for (const reference of ["guardrail", "case", "probe", "none"]) {
    await (
      await createTestWorld({ now: discovery.observedAt })
    ).run(async (world) => {
      await archivedObserver(world)(discovery);
      const request = centerRequest(world);
      const { nodes } = await (await request("/api/nodes")).json();
      const peer = nodes.find(
        (n: { claimAuthority: string }) => n.claimAuthority === "neighbor",
      );
      const observer = nodes.find(
        (n: { claimAuthority: string }) => n.claimAuthority === "self",
      );
      assert.ok(peer && observer);
      const path = `/api${peer.href}`;
      const guardrail = { pointer: ["SSH through the NAS"], taboo: [] };
      if (reference === "guardrail")
        assert.equal(
          (await request(path + "/guardrail", "PUT", guardrail)).status,
          200,
        );
      if (reference === "case")
        assert.equal(
          (
            await request("/api/cases", "POST", {
              caseId: "peer",
              title: "Peer",
              verdict: "Inspect route",
              nodeIds: [peer.nodeId],
            })
          ).status,
          201,
        );
      if (reference === "probe") {
        const { state, files } = await (
          await request("/api/workspace/pull")
        ).json();
        files["probes/peer.ts"] =
          `import type { ProbeDefinition } from "@enoki/sdk";
export default { name: "Peer", source: "${observer.nodeId}", target: { node: "${peer.nodeId}" }, ttlSeconds: 90, evaluate(ctx) { return ctx.down({ value: "offline" }); } } satisfies ProbeDefinition;`;
        const pushed = await request("/api/workspace/push", "POST", {
          state,
          files,
        });
        assert.equal(pushed.status, 200, await pushed.clone().text());
      }
      world.clock.advance(discovery.leaseMs + 1);
      await world.restart();
      const response = await request(path);
      assert.equal(response.status, reference === "none" ? 404 : 200);
      const brief = await (await request("/api/brief")).json();
      const retained = brief.nodes.find(
        (n: { nodeId: string }) => n.nodeId === peer.nodeId,
      );
      if (reference === "none") assert.equal(retained, undefined);
      if (reference === "guardrail") {
        assert.deepEqual(retained.guardrail, guardrail);
        assert.equal(
          (await request(`/api${observer.href}/retire`, "POST", {})).status,
          200,
        );
        assert.deepEqual(
          (await (await request(path)).json()).guardrail,
          guardrail,
        );
      }
      if (reference === "case")
        assert.partialDeepStrictEqual(retained.openCases, [{ caseId: "peer" }]);
      if (reference === "probe")
        assert.partialDeepStrictEqual(brief.probeLinks, [
          { probeId: "peer", targetId: peer.nodeId },
        ]);
    });
  }
});

void it("retains knowledge on a shared gateway when both observers' routes expire", async () => {
  const routes = ["proxy-1", "proxy-2"].map(
    (observerId) =>
      readScenarioSamples("hybrid-home", {
        observerId,
        collectorId: "builtin:network",
      })[0]!,
  );
  const firstAt = Math.min(...routes.map((s) => s.observedAt));
  const lastAt = Math.max(...routes.map((s) => s.observedAt));
  const expiredAt = Math.max(...routes.map((s) => s.observedAt + s.leaseMs));
  await (
    await createTestWorld({ now: firstAt - 1 })
  ).run(async (world) => {
    const send = archivedObserver(world);
    for (const route of routes) await send(route);
    const request = centerRequest(world);
    const { nodes, links } = await (await request("/api/topology")).json();
    const gateway = nodes.find(
      (n: { title: string }) => n.title === "10.12.0.1",
    );
    assert.ok(gateway);
    assert.equal(
      links.filter((e: { targetId: string }) => e.targetId === gateway.nodeId)
        .length,
      2,
    );
    const path = `/api${gateway.href}`;
    const guardrail = {
      pointer: ["SSH through the shared gateway"],
      taboo: [],
    };
    assert.equal(
      (await request(path + "/guardrail", "PUT", guardrail)).status,
      200,
    );
    assert.equal((await request(`${path}?at=${firstAt - 1}`)).status, 404);
    world.clock.advance(expiredAt - world.clock.now());
    const brief = await (await request("/api/brief")).json();
    const retained = brief.nodes.find(
      (n: { nodeId: string }) => n.nodeId === gateway.nodeId,
    );
    assert.partialDeepStrictEqual(retained, {
      onlineState: "unmanaged",
      guardrail,
      offlineForMs: expiredAt - lastAt,
      lastSeenAt: lastAt,
    });
    assert.deepEqual((await (await request("/api/topology")).json()).links, []);
  });
});

void it("honors an explicit last contact timestamp from an offline Tailnet peer", async () => {
  const offline = homeSamples("nas", "builtin:tailscale").find(
    (s) => laptopPeer(s)?.contact?.active === false,
  );
  assert.ok(offline);
  const lastSeen = offline.observedAt - 2 * 86_400_000;
  // Older LocalAPI peers can supply LastSeen. Vary that field on the recorded offline peer.
  const sample = structuredClone(offline);
  const peer = laptopPeer(sample);
  assert.ok(peer?.contact);
  peer.contact.lastSeenAt = lastSeen;
  await (
    await createTestWorld({ now: sample.observedAt })
  ).run(async (world) => {
    await archivedObserver(world)(sample);
    const request = centerRequest(world);
    for (const elapsed of [0, 1000]) {
      world.clock.advance(elapsed);
      const { nodes } = await (await request("/api/brief")).json();
      const observed = nodes.find(
        (n: { title: string }) => n.title === "laptop",
      );
      assert.partialDeepStrictEqual(observed, {
        lastSeenAt: lastSeen,
        offlineForMs: world.clock.now() - lastSeen,
      });
    }
  });
});

void it("reads compact case indexes, individual entries, and guardrails across replay times with zero rule runs", async () => {
  const logs: CenterLogEvent[] = [];
  const [nasSample] = homeSamples("nas", "builtin:tailscale");
  const [laptopSample] = homeSamples("laptop", "builtin:tailscale");
  assert.ok(nasSample && laptopSample);
  const anchor = nasSample.output.topology?.anchors?.[0];
  assert.ok(anchor);

  const world = await createTestWorld({
    now: nasSample.observedAt,
    log: (event) => logs.push(event),
  });
  await world.run(async () => {
    const send = archivedObserver(world);
    await send(nasSample);
    const request = centerRequest(world);

    // Discover neighbor laptop first (gets a provisional nodeId), then promote & merge it later.
    const nasGraph = await (await request("/api/topology")).json();
    const nas = nasGraph.nodes.find(
      (n: { title: string }) => n.title === "nas",
    );
    const provisionalLaptop = nasGraph.nodes.find(
      (n: { title: string }) => n.title === "laptop",
    );
    assert.ok(nas && provisionalLaptop);
    const provisionalId = provisionalLaptop.nodeId as string;

    // Push a blackbox address probe AND a probe that throws if evaluated later so any unexpected evaluation is caught.
    world.clock.advance(10);
    const rulePushAt = world.clock.now();
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    files["probes/blackbox.ts"] =
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Blackbox",
  source: "${nas.nodeId}",
  target: { address: "203.0.113.55" },
  ttlSeconds: 60,
  evaluate(ctx) { return ctx.up({ value: "ok" }); }
} satisfies ProbeDefinition;`;
    files["probes/exploding.ts"] =
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Exploding",
  source: "${nas.nodeId}",
  ttlSeconds: 60,
  evaluate(ctx) {
    if (Date.parse(ctx.at) > ${rulePushAt}) {
      throw new Error("must not run on case or guardrail reads");
    }
    return ctx.up({ value: "ok" });
  }
} satisfies ProbeDefinition;`;
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());

    const probeLinks = (
      await (await request("/api/topology?include=status,probeLinks")).json()
    ).probeLinks as { probeId: string; targetId: string }[];
    const blackboxId = probeLinks.find(
      (l) => l.probeId === "blackbox",
    )?.targetId;
    assert.ok(blackboxId);
    const provisionalIdentity = await (
      await request(`/api/nodes/${provisionalId}/identity`)
    ).json();

    // Put guardrail v1 on provisional neighbor, then merge provisionalId into self-claimed laptop node.
    const guardrailV1 = {
      name: "Laptop peer",
      pointer: ["Initial pointer"],
      taboo: ["Do not reboot"],
    };
    assert.equal(
      (
        await request(
          `/api/nodes/${provisionalId}/guardrail`,
          "PUT",
          guardrailV1,
        )
      ).status,
      200,
    );
    world.clock.advance(50);
    await send({
      ...laptopSample,
      observedAt: world.clock.now(),
      output: {
        ...laptopSample.output,
        topology: {
          ...laptopSample.output.topology,
          anchors: [
            ...(laptopSample.output.topology?.anchors ?? []),
            ...(provisionalIdentity.identityAnchor
              ? [provisionalIdentity.identityAnchor]
              : []),
          ],
        },
      },
    });
    const afterMerge = await (await request("/api/nodes")).json();
    const canonicalLaptop = afterMerge.nodes.find(
      (n: { title: string }) => n.title === "laptop",
    );
    assert.ok(canonicalLaptop);

    // Replace guardrail via canonical ID and verify alias reads/writes resolve identically.
    world.clock.advance(50);
    const guardrailV2 = {
      pointer: ["SSH via tailnet"],
      taboo: ["Keep kernel pinned"],
    };
    assert.equal(
      (
        await request(
          `/api/nodes/${canonicalLaptop.nodeId}/guardrail`,
          "PUT",
          guardrailV2,
        )
      ).status,
      200,
    );
    // Querying at historical time returns the currently saved version; before first observation returns 404.
    const beforeObserved = nasSample.observedAt - 1;
    assert.equal(
      (
        await request(
          `/api/nodes/${canonicalLaptop.nodeId}/guardrail?at=${beforeObserved}`,
        )
      ).status,
      404,
    );
    assert.deepEqual(
      guardrailSchema.parse(
        await (
          await request(
            `/api/nodes/${provisionalId}/guardrail?at=${nasSample.observedAt}`,
          )
        ).json(),
      ),
      guardrailV2,
    );
    // Rule-referenced blackbox node is valid at active time and 404 before rule activation.
    assert.equal(
      (
        await request(
          `/api/nodes/${blackboxId}/guardrail?at=${nasSample.observedAt}`,
        )
      ).status,
      404,
    );
    assert.deepEqual(
      guardrailSchema.parse(
        await (await request(`/api/nodes/${blackboxId}/guardrail`)).json(),
      ),
      { pointer: [], taboo: [] },
    );

    // Verify auth and query validation on guardrail read and write.
    const edgeClient = createScenarioClient(world);
    const { edgeToken } = await edgeClient.issueEdgeToken("edge-reader");
    assert.equal(
      (
        await fetch(
          new URL(`/api/nodes/${canonicalLaptop.nodeId}/guardrail`, world.url),
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(
          new URL(`/api/nodes/${canonicalLaptop.nodeId}/guardrail`, world.url),
          { headers: { Authorization: `Bearer ${edgeToken}` } },
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(
          new URL(`/api/nodes/${canonicalLaptop.nodeId}/guardrail`, world.url),
          {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${edgeToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(guardrailV2),
          },
        )
      ).status,
      401,
    );
    assert.equal(
      (await request(`/api/nodes/${canonicalLaptop.nodeId}/guardrail?typo=1`))
        .status,
      400,
    );
    assert.equal(
      (await request(`/api/nodes/${canonicalLaptop.nodeId}/guardrail?at=bad`))
        .status,
      400,
    );

    // Create a case, append two entries in the exact same millisecond + one later, update verdict, and archive.
    world.clock.advance(100);
    const createdAt = world.clock.now();
    assert.equal(
      (
        await request("/api/cases", "POST", {
          caseId: "same-ms-case",
          title: "Same millisecond entries",
          verdict: "Initial verdict",
          nodeIds: [provisionalId, blackboxId],
        })
      ).status,
      201,
    );

    world.clock.advance(100);
    const sameMsAt = world.clock.now();
    const append1 = await request("/api/cases/same-ms-case/entries", "POST", {
      kind: "hypothesis_rejected",
      text: "Not DNS",
    });
    assert.equal(append1.status, 201);
    const appended1 = caseEntryAppendResponseSchema.parse(await append1.json());
    assert.equal(appended1.entries.length, 1);
    assert.equal(appended1.entries[0]?.entryId, appended1.entryId);

    const append2 = await request("/api/cases/same-ms-case/entries", "POST", {
      kind: "finding",
      text: "Packet drop on WAN",
    });
    assert.equal(append2.status, 201);
    const appended2 = caseEntryAppendResponseSchema.parse(await append2.json());
    assert.equal(appended2.entries.length, 2);
    assert.notEqual(appended1.entryId, appended2.entryId);
    assert.equal(appended2.entries[1]?.entryId, appended2.entryId);

    world.clock.advance(100);
    const laterAt = world.clock.now();
    const append3 = await request("/api/cases/same-ms-case/entries", "POST", {
      kind: "decision",
      text: "Reroute via backup",
    });
    assert.equal(append3.status, 201);
    const appended3 = caseEntryAppendResponseSchema.parse(await append3.json());

    world.clock.advance(100);
    const archivedAt = world.clock.now();
    assert.equal(
      (
        await request("/api/cases/same-ms-case/archive", "POST", {
          verdict: "Restored primary path",
          exemption: "Temporary ISP outage",
        })
      ).status,
      200,
    );

    // Record evaluation count right before performing read queries.
    const evalsBeforeReads = logs.filter(
      (event) =>
        event.event === "probe_evaluation" ||
        event.event === "alert_evaluation",
    ).length;

    // 1. Default compact index at archivedAt omits entries/resolution and attaches node titles.
    const compactLive = caseIndexListSchema.parse(
      await (await request("/api/cases")).json(),
    );
    assert.equal(compactLive.cases.length, 1);
    assert.equal(compactLive.cases[0]?.verdictScope, "current");
    assert.equal(compactLive.cases[0]?.archivedAt, archivedAt);
    assert.deepEqual(
      compactLive.nodes.map((n) => ({ nodeId: n.nodeId, title: n.title })),
      [
        { nodeId: blackboxId, title: "203.0.113.55" },
        { nodeId: canonicalLaptop.nodeId, title: "laptop" },
      ].sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
    );

    // 2. Historical index at sameMsAt treats case as open, filters entries <= sameMsAt, keeps verdictScope: "current".
    const atSameMsExpanded = caseSurfaceSchema.parse(
      await (
        await request(
          `/api/cases?at=${sameMsAt}&include=entries,resolution&node=${encodeURIComponent(provisionalId)}`,
        )
      ).json(),
    );
    assert.equal(atSameMsExpanded.cases.length, 1);
    assert.equal(atSameMsExpanded.cases[0]?.archivedAt, undefined);
    assert.equal(atSameMsExpanded.cases[0]?.resolution, undefined);
    assert.equal(atSameMsExpanded.cases[0]?.verdict, "Restored primary path");
    assert.equal(atSameMsExpanded.cases[0]?.verdictScope, "current");
    assert.deepEqual(
      atSameMsExpanded.cases[0]?.entries.map((e) => e.entryId),
      [appended1.entryId, appended2.entryId],
    );

    // Individual include options (entries only vs resolution only) omit the unselected field.
    const entriesOnly = caseIndexWithIncludesSchema.parse(
      await (await request("/api/cases?include=entries")).json(),
    );
    assert.equal(entriesOnly.cases[0]?.entries?.length, 3);
    assert.equal(entriesOnly.cases[0]?.resolution, undefined);

    const resolutionOnly = caseIndexWithIncludesSchema.parse(
      await (await request("/api/cases?include=resolution")).json(),
    );
    assert.equal(resolutionOnly.cases[0]?.entries, undefined);
    assert.deepEqual(resolutionOnly.cases[0]?.resolution, {
      exemption: "Temporary ISP outage",
    });

    // Empty index check and open-before-archived sort at an earlier observation time.
    assert.deepEqual(
      caseIndexListSchema.parse(
        await (await request(`/api/cases?at=${createdAt - 1}`)).json(),
      ),
      { cases: [], nodes: [] },
    );

    // 3. Single case GET /api/cases/:caseId?at= returns 404 before creation and slices entries/archive state at sameMsAt.
    assert.equal(
      (await request(`/api/cases/same-ms-case?at=${createdAt - 1}`)).status,
      404,
    );
    const singleAtSameMs = caseRecordSchema.parse(
      await (await request(`/api/cases/same-ms-case?at=${sameMsAt}`)).json(),
    );
    assert.equal(singleAtSameMs.archivedAt, undefined);
    assert.equal(singleAtSameMs.resolution, undefined);
    assert.equal(singleAtSameMs.verdictScope, "current");
    assert.deepEqual(
      singleAtSameMs.entries.map((e) => e.entryId),
      [appended1.entryId, appended2.entryId],
    );

    const singleCurrent = caseRecordSchema.parse(
      await (await request("/api/cases/same-ms-case")).json(),
    );
    assert.equal(singleCurrent.archivedAt, archivedAt);
    assert.deepEqual(singleCurrent.resolution, {
      exemption: "Temporary ISP outage",
    });
    assert.equal(singleCurrent.entries.length, 3);

    // 4. Paginate entries across same-millisecond boundary and read each entry individually.
    const entriesPage1 = caseEntriesResponseSchema.parse(
      await (
        await request(
          `/api/cases/same-ms-case/entries?from=${sameMsAt}&at=${laterAt}&limit=1`,
        )
      ).json(),
    );
    assert.deepEqual(
      entriesPage1.entries.map((e) => e.entryId),
      [appended1.entryId],
    );
    assert.ok(entriesPage1.nextCursor);
    const entriesPage2 = caseEntriesResponseSchema.parse(
      await (
        await request(
          `/api/cases/same-ms-case/entries?from=${sameMsAt}&at=${laterAt}&limit=2&cursor=${encodeURIComponent(entriesPage1.nextCursor)}`,
        )
      ).json(),
    );
    assert.deepEqual(
      entriesPage2.entries.map((e) => e.entryId),
      [appended2.entryId, appended3.entryId],
    );
    assert.equal(entriesPage2.nextCursor, undefined);

    for (const [badPath, status, code] of [
      [
        `/api/cases/same-ms-case/entries?from=${laterAt}&at=${sameMsAt}`,
        400,
        "invalid_case_window",
      ],
      ["/api/cases/same-ms-case/entries?from=bad", 400, "invalid_case_window"],
      ["/api/cases/same-ms-case/entries?limit=0", 400, "invalid_case_window"],
      [
        "/api/cases/same-ms-case/entries?limit=1001",
        400,
        "invalid_case_window",
      ],
      ["/api/cases/same-ms-case/entries?cursor=bad", 400, "invalid_cursor"],
      ["/api/cases/same-ms-case/entries?typo=1", 400, "invalid_query"],
      [
        `/api/cases/same-ms-case/entries?at=${createdAt - 1}`,
        404,
        "case_not_found",
      ],
      ["/api/cases/missing-case/entries", 404, "case_not_found"],
    ] as const) {
      const reply = await request(badPath);
      assert.equal(reply.status, status, badPath);
      assert.deepEqual(await reply.json(), { code });
    }

    const detail1 = caseEntryDetailSchema.parse(
      await (
        await request(`/api/cases/same-ms-case/entries/${appended1.entryId}`)
      ).json(),
    );
    const detail2 = caseEntryDetailSchema.parse(
      await (
        await request(`/api/cases/same-ms-case/entries/${appended2.entryId}`)
      ).json(),
    );
    assert.equal(detail1.text, "Not DNS");
    assert.equal(detail2.text, "Packet drop on WAN");

    assert.equal(
      (await request("/api/cases/same-ms-case/entries/entry-0")).status,
      400,
    );
    assert.equal(
      (
        await request(
          `/api/cases/same-ms-case/entries/${appended1.entryId}?at=0`,
        )
      ).status,
      400,
    );
    assert.equal(
      (await request("/api/cases/missing-case/entries/entry-1")).status,
      404,
    );
    assert.equal(
      (await request("/api/cases/same-ms-case/entries/entry-9999")).status,
      404,
    );

    // Re-read guardrail too inside the zero-evaluation assertion window.
    assert.deepEqual(
      guardrailSchema.parse(
        await (
          await request(`/api/nodes/${provisionalId}/guardrail?at=${sameMsAt}`)
        ).json(),
      ),
      guardrailV2,
    );

    assert.equal(
      logs.filter(
        (event) =>
          event.event === "probe_evaluation" ||
          event.event === "alert_evaluation",
      ).length,
      evalsBeforeReads,
      "Expected zero probe/alert evaluations when reading cases, entries, and guardrails",
    );

    // Writing a guardrail through the merged alias updates the canonical node's guardrail.
    const guardrailV3 = {
      pointer: ["Updated via merged alias"],
      taboo: [],
    };
    assert.equal(
      (
        await request(
          `/api/nodes/${provisionalId}/guardrail`,
          "PUT",
          guardrailV3,
        )
      ).status,
      200,
    );
    assert.deepEqual(
      guardrailSchema.parse(
        await (
          await request(`/api/nodes/${canonicalLaptop.nodeId}/guardrail`)
        ).json(),
      ),
      guardrailV3,
    );
  });
});

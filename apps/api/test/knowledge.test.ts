import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, type TestContext } from "node:test";

import { startCenter } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import {
  createScenarioClient,
  loadNetworkScenario,
  readScenarioSamples,
} from "@enoki/test-scenarios";

import { archivedObserver, centerRequest, metric } from "./center.ts";

function homeSamples(observerId: string, collectorId: string) {
  return readScenarioSamples("standard-home", { observerId, collectorId });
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
    assert.partialDeepStrictEqual(await live.json(), {
      cases: [file],
      nodes: [{ nodeId: nas.nodeId, title: "nas" }],
    });
    const replay = await request(`${path}&at=0`);
    assert.equal(replay.status, 200);
    assert.partialDeepStrictEqual(await replay.json(), {
      cases: [file],
      nodes: [{ nodeId: nas.nodeId, title: nas.nodeId }],
    });
    const filtered = await request("/api/cases?node=absent&at=0");
    assert.equal(filtered.status, 200);
    assert.deepEqual(await filtered.json(), { cases: [], nodes: [] });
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
    const scenario = await loadNetworkScenario(world, "standard-home");
    const { nodes: initial } = await (await request("/api/topology")).json();
    const peer = initial.find((n: { addresses: { address: string }[] }) =>
      n.addresses.some((a) => a.address === "192.168.10.50"),
    );
    const home = initial.find(
      (n: { title: string }) => n.title === "Home router",
    );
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
    const source = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Peer link",
  source: "${home.nodeId}",
  target: { node: "${peer.nodeId}" },
  ttlSeconds: 60,
  evaluate(ctx) { return ctx.target?.onlineState === "unmanaged" ? ctx.down("Peer unavailable") : ctx.degraded("Route is flapping"); }
} satisfies CheckDefinition;`;
    const push = await request("/api/workspace/push", "POST", {
      state,
      files: { ...files, "checks/peer-link.ts": source },
    });
    assert.equal(push.status, 200, await push.clone().text());
    await scenario.advance();
    const beforeRetirement = world.clock.now();
    assert.partialDeepStrictEqual(await (await request(nodePath)).json(), {
      nodeId: peer.nodeId,
      href: peer.href,
      title: "Living room",
      claimAuthority: "self",
      guardrail: note,
      checks: [{ checkId: "peer-link", targetId: peer.nodeId }],
      openCaseCount: 1,
    });
    const other = initial.find(
      (n: { title: string }) => n.title === "Home NAS",
    );
    assert.ok(other);
    assert.equal(other.guardrail, undefined);
    assert.deepEqual(other.checks, []);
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
      "standard-home",
      { observerId: "terminal", collectorId: "builtin:system" },
      scenario.startAt,
    ).find((s) => s.observedAt > retiredAt);
    assert.ok(later);
    await scenario.ingest(later);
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
      onlineState: "offline",
      nodeCheckState: "unchecked",
      nodeIndicator: "unknown",
      lifecycle: "retired",
      retiredAt,
      title: "Living room",
    });
    assert.partialDeepStrictEqual(
      await (await request(`${nodePath}?at=${beforeRetirement}`)).json(),
      {
        lifecycle: "alwaysOn",
        onlineState: "up",
        checks: [{ checkId: "peer-link", targetId: peer.nodeId }],
      },
    );
    const reused = await (await request(`/api${other.href}`)).json();
    assert.partialDeepStrictEqual(reused, {
      guardrail: note,
      openCaseCount: 1,
    });
    assert.deepEqual(reused.topologyConflicts, []);
    assert.deepEqual(reused.checks, []);
    assert.deepEqual(
      (await (await request(`/api/cases/${caseId}`)).json()).nodeIds,
      [home.nodeId, other.nodeId].sort((a: string, b: string) =>
        a.localeCompare(b),
      ),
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

void it("accepts late observations without running checks on a retired source or target", async () => {
  const evaluations: number[] = [];
  const world = await createTestWorld({
    writeFailureLog(event) {
      if (event.event === "check_evaluation") evaluations.push(event.at);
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
    const router = nodes.find((n: { title: string }) => n.title === "Home NAS");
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
      files[`checks/${id}.ts`] =
        `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "${id}", ${binding}, ttlSeconds: 60,
  evaluate(ctx) {
    return ctx.node("${router.nodeId}").metric("sys.uptime_seconds") >= 0 ? ctx.up() : ctx.down("Renamed");
  }
} satisfies CheckDefinition;`;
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
    const historical = await (await request(`/api/global?at=${lastAt}`)).json();
    assert.equal(historical.uptime.length, 2);
    for (const check of historical.uptime)
      assert.deepEqual(check.counts, {
        up: 2,
        degraded: 0,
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
  for (const node of [peer, router]) {
    assert.equal(
      (await request(`/api${node.href}/retire`, "POST", {})).status,
      200,
    );
  }
  await world.reopenLegacyDatabase();
  world.clock.advance(10);
  await createScenarioClient(world).ingest(edgeToken, network);
  for (const node of [peer, router]) {
    const response = await request(`/api${node.href}`);
    assert.equal(response.status, 200);
    const archived = await response.json();
    assert.equal(archived.title, node.title);
    assert.deepEqual(archived.attributes, node.attributes);
    assert.deepEqual(archived.addresses, node.addresses);
    assert.equal(archived.nodeCheckState, "unchecked");
    assert.deepEqual(archived.checks, []);
  }
});

void it("preserves the retired guest's missing parent when its former host later confirms a known identity", async (t) => {
  const world = await legacyRetirementWorld(t);
  const request = centerRequest(world);
  const [terminal] = homeSamples("terminal", "builtin:tailscale");
  assert.ok(terminal);
  const host = homeSamples("nas", "builtin:network").find(
    (s) => s.observedAt > terminal.observedAt,
  );
  const guest = homeSamples("guest", "builtin:network").find(
    (s) => s.observedAt > terminal.observedAt,
  );
  const identity = homeSamples("nas", "builtin:tailscale").find(
    (s) =>
      s.observedAt > terminal.observedAt && s.output.topology?.anchors?.length,
  );
  assert.ok(host && guest && identity);
  const send = archivedObserver(world);
  for (const sample of [terminal, host, guest]) await send(sample);
  const { nodes } = await (await request("/api/topology")).json();
  const formerHost = nodes.find((n: { addresses: { address: string }[] }) =>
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
  for (const reference of ["guardrail", "case", "check", "none"]) {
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
      if (reference === "check") {
        const { state, files } = await (
          await request("/api/workspace/pull")
        ).json();
        files["checks/peer.ts"] =
          `import type {CheckDefinition} from "@enoki/sdk";
export default {name:"Peer",source:"${observer.nodeId}",target:{node:"${peer.nodeId}"},ttlSeconds:90,evaluate(ctx){return ctx.down("Offline");}} satisfies CheckDefinition;`;
        const pushed = await request("/api/workspace/push", "POST", {
          state,
          files,
        });
        assert.equal(pushed.status, 200, await pushed.clone().text());
      }
      world.clock.advance(discovery.leaseMs! + 1);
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
      if (reference === "check")
        assert.partialDeepStrictEqual(retained.checks, [{ checkId: "peer" }]);
    });
  }
});

void it("retains knowledge on a shared gateway when both observers' routes expire", async () => {
  const routes = ["vps-1", "vps-4"].map(
    (observerId) =>
      readScenarioSamples("vps-fleet", {
        observerId,
        collectorId: "builtin:network",
      })[0]!,
  );
  const firstAt = Math.min(...routes.map((s) => s.observedAt));
  const lastAt = Math.max(...routes.map((s) => s.observedAt));
  const expiredAt = Math.max(...routes.map((s) => s.observedAt + s.leaseMs!));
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

void it("reports offline Tailnet peers with and without a previous online contact", async () => {
  const polls = homeSamples("terminal", "builtin:tailscale");
  const online = polls.find((s) =>
    s.output.topology?.neighbors?.some(
      (n) => n.attributes?.["overlay.tailnet.online"] === true,
    ),
  );
  const offline = polls.find((s) =>
    s.output.topology?.neighbors?.some(
      (n) =>
        n.attributes?.["overlay.tailnet.online"] === false &&
        n.attributes["overlay.tailnet.last_seen_at"] === null,
    ),
  );
  assert.ok(online && offline && offline.observedAt > online.observedAt);
  for (const sawOnline of [false, true]) {
    await (
      await createTestWorld({ now: online.observedAt })
    ).run(async (world) => {
      const send = archivedObserver(world);
      if (sawOnline) await send(online);
      await send(offline);
      const request = centerRequest(world);
      for (const elapsed of [0, 1000]) {
        world.clock.advance(elapsed);
        const { nodes } = await (await request("/api/brief")).json();
        const peer = nodes.find((n: { title: string }) => n.title === "nas");
        assert.ok(peer);
        assert.equal(
          peer.lastSeenAt,
          sawOnline ? online.observedAt : undefined,
        );
        assert.equal(
          peer.offlineForMs,
          sawOnline ? world.clock.now() - online.observedAt : undefined,
        );
      }
    });
  }
});

void it("honors an explicit last contact timestamp from an offline Tailnet peer", async () => {
  const offline = homeSamples("terminal", "builtin:tailscale").find((s) =>
    s.output.topology?.neighbors?.some(
      (n) => n.attributes?.["overlay.tailnet.online"] === false,
    ),
  );
  assert.ok(offline?.output.topology?.neighbors);
  const lastSeen = offline.observedAt - 2 * 86_400_000;
  // Older LocalAPI peers can supply LastSeen. The lab peer reports null, so vary only this optional value.
  const sample = structuredClone(offline);
  const peer = sample.output.topology!.neighbors!.find(
    (n) => n.attributes?.["overlay.tailnet.online"] === false,
  );
  assert.ok(peer?.attributes);
  peer.attributes["overlay.tailnet.last_seen_at"] = lastSeen;
  await (
    await createTestWorld({ now: sample.observedAt })
  ).run(async (world) => {
    await archivedObserver(world)(sample);
    const request = centerRequest(world);
    for (const elapsed of [0, 1000]) {
      world.clock.advance(elapsed);
      const { nodes } = await (await request("/api/brief")).json();
      const observed = nodes.find((n: { title: string }) => n.title === "nas");
      assert.partialDeepStrictEqual(observed, {
        lastSeenAt: lastSeen,
        offlineForMs: world.clock.now() - lastSeen,
      });
    }
  });
});

void it("migrates a materialized retirement without losing its frozen conflicts or collector error", async (t) => {
  const world = await legacyRetirementWorld(t);
  const [network] = homeSamples("nas", "builtin:network");
  assert.ok(network);
  const request = centerRequest(world);
  await archivedObserver(world)(network);
  const {
    nodes: [node],
  } = await (await request("/api/nodes")).json();
  assert.equal(
    (await request(`/api${node.href}/retire`, "POST", {})).status,
    200,
  );
  const address = node.addresses[0]!;
  const conflict = {
    address: address.address,
    scopeKey: address.scopeKey,
    nodeIds: [node.nodeId, "copy"],
  };
  await world.reopenLegacyDatabase((old) => {
    const { snapshot } = old.prepare("SELECT snapshot FROM retirements").get()!;
    const frozen = JSON.parse(String(snapshot));
    delete frozen.onlineState;
    delete frozen.nodeCheckState;
    delete frozen.topologyConflicts;
    Object.assign(frozen, {
      healthState: "up",
      coverageState: "unchecked",
      addressConflicts: [conflict],
    });
    frozen.attributes["edge.collector.network.last_error"] =
      "Gateway disappeared";
    old
      .prepare("UPDATE retirements SET snapshot = ?")
      .run(JSON.stringify(frozen));
  });
  const response = await request(`/api${node.href}`);
  assert.equal(response.status, 200);
  const archived = await response.json();
  assert.partialDeepStrictEqual(archived, {
    onlineState: "offline",
    nodeCheckState: "unchecked",
    nodeIndicator: "critical",
    attributes: node.attributes,
    topologyConflicts: [{ kind: "address", ...conflict }],
    collectorErrors: {
      "edge.collector.network.last_error": "Gateway disappeared",
    },
  });
  for (const key of ["healthState", "coverageState", "addressConflicts"])
    assert.equal(Object.hasOwn(archived, key), false);
});

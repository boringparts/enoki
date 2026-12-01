import assert from "node:assert/strict";
import { it } from "node:test";

import type { CenterLogEvent } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import type { ObservationEnvelope, TopologyOutput } from "@enoki/core";
import { createScenarioClient } from "@enoki/test-scenarios";

void it("logs timed check evaluations with safe success and failure codes", async () => {
  const logs: CenterLogEvent[] = [];
  const world = await createTestWorld({
    writeFailureLog: (event) => logs.push(event),
  });
  await world.run(async () => {
    const scenario = createScenarioClient(world);
    const observerId = "telemetry-observer";
    const { edgeToken } = await scenario.issueEdgeToken(observerId);
    async function sample(envelopeId: string, value: number) {
      await scenario.ingest(edgeToken, {
        observerId,
        envelopeId,
        collectorId: "fixture:system",
        collectorVersion: "v1",
        output: { attributes: { "sys.load": value } },
      });
    }
    await sample("passing", 1);
    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const { state, files } = await (
      await fetch(new URL("/api/workspace/pull", world.url), { headers })
    ).json();
    const secret = "evaluation-private-detail";
    const sourceMarker = "evaluation-private-source";
    const push = await fetch(new URL("/api/workspace/push", world.url), {
      method: "POST",
      headers,
      body: JSON.stringify({
        state,
        files: {
          ...files,
          "checks/telemetry.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "${sourceMarker}", source: "telemetry-observer", ttlSeconds: 90,
  evaluate(ctx) {
    if (ctx.self.attr("sys.load") > 1) throw new Error("${secret}");
    return ctx.up("${secret}");
  }
} satisfies CheckDefinition;`,
        },
      }),
    });
    assert.equal(push.status, 200, await push.clone().text());
    world.clock.advance(1000);
    const failedAt = world.clock.now();
    await sample("failing", 2);
    world.dumpLogs();
    const successful = logs.find(
      (log) =>
        String(log.event) === "check_evaluation" &&
        "errorCode" in log &&
        log.errorCode === null,
    );
    const failure = logs.find(
      (log) =>
        String(log.event) === "check_evaluation" &&
        "errorCode" in log &&
        log.errorCode === "check_evaluation_failed",
    );
    assert.partialDeepStrictEqual(successful, {
      level: "info",
      errorCode: null,
    });
    assert.partialDeepStrictEqual(failure, {
      level: "error",
      errorCode: "check_evaluation_failed",
      at: failedAt,
    });
    for (const event of [successful, failure]) {
      assert.ok(
        event !== undefined &&
          "durationMs" in event &&
          Number.isFinite(event.durationMs) &&
          event.durationMs > 0,
      );
    }
    const output = JSON.stringify(logs);
    for (const privateValue of [
      secret,
      sourceMarker,
      world.adminToken,
      edgeToken,
    ]) {
      assert.ok(!output.includes(privateValue));
    }
  });
});

void it("validates the whole workspace against the server SDK and previews changes without writing", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const scenario = createScenarioClient(world);
    const { edgeToken } = await scenario.issueEdgeToken("workstation");
    await scenario.ingest(edgeToken, {
      observerId: "workstation",
      envelopeId: "one",
      collectorId: "builtin:system",
      collectorVersion: "v1",
      output: { attributes: { "sys.name": "Workstation", "sys.load": 8 } },
    });
    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const pull = () =>
      fetch(new URL("/api/workspace/pull", world.url), { headers });
    const push = (payload: object) =>
      fetch(new URL("/api/workspace/push", world.url), {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
    const pulled = await pull();
    assert.equal(pulled.status, 200);
    const { state, files, sdk } = await pulled.json();
    assert.equal(
      Object.keys(files).some((path) => path.startsWith("checks/")),
      false,
    );
    assert.match(String(sdk), /"Workstation"/u);
    assert.match(String(sdk), /"sys.load": number/u);
    const source = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Load", source: "Workstation", ttlSeconds: 60,
  evaluate(ctx) {
    return ctx.self.attr("sys.load") > 4 ? ctx.down("Load above 4") : ctx.up();
  }
} satisfies CheckDefinition;`;
    const invalid = {
      state,
      files: {
        ...files,
        "checks/load.ts": source,
        "checks/bad.ts": source.replace('ctx.down("Load above 4")', "42"),
      },
    };
    for (const dryRun of [true, false]) {
      const rejected = await push({ ...invalid, dryRun });
      assert.equal(rejected.status, 422);
      const result = await rejected.json();
      assert.equal(result.code, "typecheck_failed");
      assert.equal(result.diagnostics[0].path, "checks/bad.ts");
    }

    const draft = { state, files: { ...files, "checks/load.ts": source } };
    const preview = await push({ ...draft, dryRun: true });
    assert.equal(preview.status, 200, await preview.clone().text());
    assert.deepEqual((await preview.json()).changes, [
      {
        path: "checks/load.ts",
        before: null,
        after: { state: "down", detail: "Load above 4" },
      },
    ]);
    assert.deepEqual((await (await pull()).json()).files, files);
    assert.equal((await push(draft)).status, 200);
    assert.deepEqual((await (await pull()).json()).files, draft.files);
  });
});

void it("replays late failures while debouncing and notifying current transitions once", async () => {
  const { once } = await import("node:events");
  const { createServer } = await import("node:http");
  const received: unknown[] = [];
  const receiver = createServer(async (request, response) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of request) chunks.push(chunk as Uint8Array);
    received.push(JSON.parse(Buffer.concat(chunks).toString()));
    response.writeHead(204).end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  try {
    const address = receiver.address();
    assert.ok(address !== null && typeof address === "object");
    await (
      await createTestWorld()
    ).run(async (world) => {
      const start = world.clock.now();
      const scenario = createScenarioClient(world);
      const { edgeToken } = await scenario.issueEdgeToken("workstation");
      const envelope = (
        envelopeId: string,
        offset: number,
        value: number,
      ): ObservationEnvelope => ({
        observerId: "workstation",
        envelopeId,
        collectorId: "builtin:system",
        collectorVersion: "v1",
        observedAt: start + offset,
        leaseMs: 120_000,
        output: {
          topology: { anchors: ["machine:workstation"] },
          attributes: { "sys.name": "Workstation" },
          metrics: [{ key: "sys.load", kind: "gauge", unit: "count", value }],
        },
      });
      const sample = (envelopeId: string, offset: number, value: number) =>
        scenario.ingest(edgeToken, envelope(envelopeId, offset, value));
      await sample("initial", 0, 0);
      const headers = {
        Authorization: `Bearer ${world.adminToken}`,
        "Content-Type": "application/json",
      };
      const put = await fetch(new URL("/api/notification-sink", world.url), {
        method: "PUT",
        headers,
        body: JSON.stringify({
          url: `http://127.0.0.1:${address.port}/events`,
        }),
      });
      assert.equal(put.status, 204);
      const pull = await fetch(new URL("/api/workspace/pull", world.url), {
        headers,
      });
      const { state, files } = await pull.json();
      const path = "checks/load.ts";
      const source = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Load", source: "Workstation", ttlSeconds: 60, debounce: 2,
  evaluate(ctx) { return ctx.self.metric("sys.load") > 1 ? ctx.down("Overloaded") : ctx.up(); }
} satisfies CheckDefinition;`;
      const pushed = await fetch(new URL("/api/workspace/push", world.url), {
        method: "POST",
        headers,
        body: JSON.stringify({ state, files: { ...files, [path]: source } }),
      });
      assert.equal(pushed.status, 200, await pushed.clone().text());
      const read = async (path: string) => {
        const response = await fetch(new URL(path, world.url), { headers });
        assert.equal(response.status, 200);
        return await response.json();
      };
      world.clock.advance(5_000);
      const reconnect = {
        envelopes: [
          envelope("buffered-recovery", 4_000, 0),
          envelope("buffered-failure-one", 1_000, 9),
          envelope("buffered-failure-two", 2_000, 9),
        ],
        disconnectionRecord: {
          startedAt: start + 500,
          recoveredAt: start + 5_000,
          frozenSnapshot: { carrier: false },
        },
      };
      const ingestBatch = async (payload: object) => {
        const accepted = await fetch(new URL("/api/ingest", world.url), {
          method: "POST",
          headers: { ...headers, Authorization: `Bearer ${edgeToken}` },
          body: JSON.stringify(payload),
        });
        assert.equal(accepted.status, 202);
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        await ingestBatch(reconnect);
      }
      const replayed = await read("/api/timeline");
      assert.deepEqual(
        replayed.events.filter(
          (event: { kind: string }) => event.kind === "transitionEvent",
        ),
        [],
      );
      assert.equal(
        replayed.events.filter(
          (event: { kind: string }) => event.kind === "disconnectionRecord",
        ).length,
        1,
      );
      assert.equal(
        (await read(`/api/global?at=${start + 2_000}`)).uptime[0].verdict.state,
        "down",
      );
      assert.equal((await read("/api/global")).uptime[0].verdict.state, "up");
      await sample("recovery-first", 5_000, 0);
      await sample("older-failure", 2_500, 9);
      await sample("older-failure", 2_500, 9);
      const live = await read("/api/global");
      const past = await read(`/api/global?at=${start + 2_500}`);
      assert.equal(live.nodes[0].nodeIndicator, "healthy");
      assert.equal(past.nodes[0].nodeIndicator, "critical");
      assert.deepEqual(live.uptime[0].counts, {
        up: 3,
        degraded: 0,
        down: 3,
        unknown: 0,
      });
      assert.equal(received.length, 0);
      world.clock.advance(2_000);
      const bufferedFailures = {
        envelopes: [
          envelope("first-buffered-failure", 6_000, 9),
          envelope("second-buffered-failure", 6_500, 9),
        ],
      };
      await ingestBatch(bufferedFailures);
      await ingestBatch(bufferedFailures);
      assert.equal(
        (await read("/api/global")).nodes[0].nodeIndicator,
        "critical",
      );
      assert.deepEqual(
        (await read("/api/timeline")).events.filter(
          (event: { kind: string }) => event.kind === "transitionEvent",
        ),
        [],
      );
      await sample("live-confirmation", 7_000, 9);
      await sample("live-confirmation", 7_000, 9);
      const events = (await read("/api/timeline")).events.filter(
        (event: { kind: string }) => event.kind === "transitionEvent",
      );
      assert.equal(events.length, 1);
      assert.equal(events[0].transitionCause, "realityChange");
      assert.equal(events[0].before.state, "up");
      assert.equal(events[0].after.state, "down");

      world.clock.advance(1_000);
      await sample("first-recovery", 8_000, 0);
      await sample("second-recovery", 8_000, 0);
      const recovery = (await read("/api/timeline")).events.find(
        (event: { kind: string }) => event.kind === "transitionEvent",
      );
      assert.equal(recovery.after.state, "up");
      // Keep the receiver open until the center drains its committed notifications.
      await world.close();
      assert.deepEqual(received, [
        { type: "alert", event: events[0] },
        { type: "recovery", event: recovery },
      ]);
    });
  } finally {
    receiver.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      receiver.close((error) =>
        error === undefined ? resolve() : reject(error),
      ),
    );
  }
});

void it("keeps a named check on an adopted node and follows a scoped VIP to its new owner", async () => {
  const { loadNetworkScenario, standardHomeSamples } =
    await import("@enoki/test-scenarios");
  await (
    await createTestWorld()
  ).run(async (world) => {
    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const topology = async () => {
      const response = await fetch(new URL("/api/topology", world.url), {
        headers,
      });
      assert.equal(response.status, 200);
      return await response.json();
    };
    const home = await loadNetworkScenario(world, "standard-home");
    const bypass = await loadNetworkScenario(world, "bypass-gateway");
    const initial = await topology();
    const peer = initial.nodes.find(
      ({ title }: { title: string }) =>
        title === standardHomeSamples.anchorUpgrade.discoveredTitle,
    );
    const router = (title: string, frame: typeof initial) =>
      frame.nodes.find((node: { title: string }) => node.title === title)
        .nodeId;
    const { state, files } = await (
      await fetch(new URL("/api/workspace/pull", world.url), { headers })
    ).json();
    const source = (
      definition: string,
    ) => `import type { CheckDefinition } from "@enoki/sdk"; export default {
      ${definition}, ttlSeconds: 60,
      evaluate(ctx) { return ctx.up(ctx.target?.id ?? ctx.self.id); }
    } satisfies CheckDefinition;`;
    const result = await fetch(new URL("/api/workspace/push", world.url), {
      method: "POST",
      headers,
      body: JSON.stringify({
        state,
        files: {
          ...files,
          "checks/peer.ts": source('name: "Peer", source: "living-room"'),
          "checks/vip.ts": source(
            'name: "VIP", source: "Primary client", target: { address: "192.168.2.254", scope: "lan" }',
          ),
        },
      }),
    });
    assert.equal(result.status, 200, await result.clone().text());
    const first = await topology();
    assert.equal(
      first.checkLinks[0].targetId,
      router("Primary router", initial),
    );
    await home.advance();
    await bypass.advance();
    const transferred = await topology();
    const adopted = transferred.nodes.find(
      ({ title }: { title: string }) =>
        title === standardHomeSamples.anchorUpgrade.enrolledTitle,
    );
    assert.equal(adopted.nodeId, peer.nodeId);
    assert.partialDeepStrictEqual(adopted.checks, [
      { name: "Peer", sourceId: peer.nodeId, verdict: { detail: peer.nodeId } },
    ]);
    assert.partialDeepStrictEqual(transferred.checkLinks, [
      {
        name: "VIP",
        targetId: router("Bypass router", transferred),
        verdict: { detail: router("Bypass router", transferred) },
      },
    ]);
  });
});

void it("attaches unscoped check targets to their eventual global or uniquely matching LAN owner", async () => {
  const world = await createTestWorld();
  await world.run(async () => {
    const scenario = createScenarioClient(world);
    for (const [observerId, topology] of [
      [
        "router",
        {
          lanInterfaces: [
            {
              interface: "br-lan",
              cidr: "192.168.20.0/24",
              address: "192.168.20.1",
            },
            {
              interface: "eth1",
              cidr: "192.168.30.0/24",
              address: "192.168.30.1",
              neighbors: [["192.168.30.7", "02:00:00:00:00:07"]],
            },
          ],
        },
      ],
      [
        "relay",
        { globalAddresses: [{ address: "203.0.113.7", role: "egress" }] },
      ],
    ] satisfies [string, TopologyOutput][]) {
      const { edgeToken } = await scenario.issueEdgeToken(observerId);
      await scenario.ingest(edgeToken, {
        observerId,
        collectorId: "fixture:network",
        collectorVersion: "v1",
        envelopeId: "observe",
        leaseMs: 60_000,
        output: { topology },
      });
    }
    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const read = async (path: string) => {
      const response = await fetch(new URL(path, world.url), { headers });
      assert.equal(response.status, 200);
      return await response.json();
    };
    const { state, files } = await read("/api/workspace/pull");
    const pushed = await fetch(new URL("/api/workspace/push", world.url), {
      method: "POST",
      headers,
      body: JSON.stringify({
        state,
        files: {
          ...files,
          "checks/public.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Public endpoint", source: "router", target: { address: "203.0.113.7" }, ttlSeconds: 90,
  evaluate(ctx) { return ctx.down("Probe failed"); }
} satisfies CheckDefinition;`,
          "checks/lan.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "LAN endpoint", source: "router", target: { address: "192.168.30.7" }, ttlSeconds: 90,
  evaluate(ctx) { return ctx.down("LAN probe failed"); }
} satisfies CheckDefinition;`,
        },
      }),
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    const before = await read("/api/topology");
    const targetId = (graph: typeof before, name: string): string =>
      graph.checkLinks.find((link: { name: string }) => link.name === name)
        .targetId;
    const blackbox = targetId(before, "Public endpoint");
    const lanBlackbox = targetId(before, "LAN endpoint");
    assert.partialDeepStrictEqual(
      before.nodes.find(
        ({ nodeId }: { nodeId: string }) => nodeId === blackbox,
      ),
      {
        title: "203.0.113.7",
        addresses: [{ scope: "global" }],
        nodeIndicator: "critical",
      },
    );
    assert.partialDeepStrictEqual(
      before.nodes.find(
        ({ nodeId }: { nodeId: string }) => nodeId === lanBlackbox,
      ),
      { title: "192.168.30.7", addresses: [{ scope: "lan" }] },
    );
    const guardrail = { pointer: ["Probe through an offsite host"], taboo: [] };
    const saved = await fetch(
      new URL(`/api/nodes/${blackbox}/guardrail`, world.url),
      {
        method: "PUT",
        headers,
        body: JSON.stringify(guardrail),
      },
    );
    assert.equal(saved.status, 200);

    const { edgeToken } = await scenario.issueEdgeToken("remote");
    world.clock.advance(1000);
    await scenario.ingest(edgeToken, {
      observerId: "remote",
      collectorId: "fixture:network",
      collectorVersion: "v1",
      envelopeId: "claim",
      leaseMs: 60_000,
      output: {
        attributes: { "sys.name": "Remote owner" },
        topology: {
          globalAddresses: [{ address: "203.0.113.7", role: "owned" }],
        },
      },
    });
    const lanOwner = await scenario.issueEdgeToken("local-owner");
    await scenario.ingest(lanOwner.edgeToken, {
      observerId: "local-owner",
      collectorId: "fixture:network",
      collectorVersion: "v1",
      envelopeId: "claim",
      leaseMs: 60_000,
      output: {
        attributes: { "sys.name": "Local owner" },
        topology: {
          lanInterfaces: [
            {
              interface: "eth0",
              address: "192.168.30.7",
              cidr: "192.168.30.0/24",
              mac: "02:00:00:00:00:07",
            },
          ],
        },
      },
    });
    const after = await read("/api/topology");
    const owner = after.nodes.find(
      ({ title }: { title: string }) => title === "Remote owner",
    );
    assert.ok(owner);
    assert.equal(owner.nodeIndicator, "critical");
    assert.equal(targetId(after, "Public endpoint"), owner.nodeId);
    assert.equal(owner.guardrail, undefined);
    const local = after.nodes.find(
      ({ title }: { title: string }) => title === "Local owner",
    );
    assert.ok(local);
    assert.equal(targetId(after, "LAN endpoint"), local.nodeId);
    assert.equal(local.nodeIndicator, "critical");
    assert.ok(
      !after.nodes.some(
        ({ nodeId }: { nodeId: string }) => nodeId === lanBlackbox,
      ),
    );
    const old = await read(`/api/nodes/${blackbox}`);
    assert.partialDeepStrictEqual(old, {
      nodeId: blackbox,
      healthState: "unknown",
      guardrail,
      checks: [],
    });
    assert.deepEqual(await read(`/api/nodes/${blackbox}/guardrail`), guardrail);
    const brief = await read("/api/brief");
    assert.partialDeepStrictEqual(
      brief.nodes.find(({ nodeId }: { nodeId: string }) => nodeId === blackbox),
      { nodeId: blackbox, guardrail, checks: [] },
    );

    const overlapping = await scenario.issueEdgeToken("overlapping-router");
    await scenario.ingest(overlapping.edgeToken, {
      observerId: "overlapping-router",
      collectorId: "fixture:network",
      collectorVersion: "v1",
      envelopeId: "overlapping-lans",
      leaseMs: 60_000,
      output: {
        topology: {
          lanInterfaces: [
            {
              interface: "eth0",
              address: "192.168.33.1",
              cidr: "192.168.33.0/24",
            },
            {
              interface: "eth1",
              address: "192.168.33.2",
              cidr: "192.168.33.0/24",
            },
          ],
        },
      },
    });
    const current = await read("/api/workspace/pull");
    const rejected = await fetch(new URL("/api/workspace/push", world.url), {
      method: "POST",
      headers,
      body: JSON.stringify({
        state: current.state,
        files: {
          ...current.files,
          "checks/ambiguous.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Ambiguous", source: "overlapping-router", target: { address: "192.168.33.22" }, ttlSeconds: 90,
  evaluate(ctx) { return ctx.up(); }
} satisfies CheckDefinition;`,
        },
      }),
    });
    assert.equal(rejected.status, 422);
    assert.match(
      (await rejected.json()).diagnostics[0].message,
      /Ambiguous check target address/u,
    );
  });
});

void it("enforces key lookup, short-circuiting and the synchronous VM on actual workspace pushes", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const scenario = createScenarioClient(world);
    const { edgeToken } = await scenario.issueEdgeToken("local");
    const sample = (
      envelopeId: string,
      attrs: Record<string, string | number>,
    ) =>
      scenario.ingest(edgeToken, {
        observerId: "local",
        envelopeId,
        collectorId: "builtin:system",
        collectorVersion: "v1",
        leaseMs: 300_000,
        output: {
          attributes: { "sys.name": "Local", ...attrs },
          topology: { anchors: ["machine:local"] },
        },
      });
    await sample("initial", {
      "sys.load": 1,
      "sys.issued": "2024-12-31T23:59:00Z",
      "sys.expires": "2025-01-02T00:00:00Z",
    });
    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const pull = async () =>
      (
        await fetch(new URL("/api/workspace/pull", world.url), { headers })
      ).json();
    const { state, files } = await pull();
    const path = "checks/load.ts";
    const source = (
      body: string,
      preface = "",
      extra = "",
    ) => `import type { CheckDefinition } from "@enoki/sdk";
${preface}
export default { name: "Load", source: "Local", ttlSeconds: 60, ${extra}
  evaluate(ctx) { ${body} }
} satisfies CheckDefinition;`;
    const push = (file: string, options: object = {}, base = state) =>
      fetch(new URL("/api/workspace/push", world.url), {
        method: "POST",
        headers,
        body: JSON.stringify({
          state: base,
          files: { ...files, [path]: file },
          ...options,
        }),
      });
    const typo = source('ctx.self.metric("sys.loadd"); return ctx.up();');
    const rejected = await push(typo, { dryRun: true });
    assert.equal(rejected.status, 422);
    const missing = await rejected.json();
    assert.equal(missing.code, "unobserved_keys");
    // Same-kind suggestions use the target node's real history.
    const typoAttr = source('ctx.self.attr("sys.loadd"); return ctx.up();');
    const typoResult = await push(typoAttr);
    assert.equal(typoResult.status, 422);
    assert.match(
      (await typoResult.json()).diagnostics[0].message,
      /Closest keys: sys\.load/u,
    );
    assert.deepEqual((await pull()).files, files);
    const tolerated = await push(typoAttr, {
      dryRun: true,
      allowUnobserved: true,
    });
    assert.equal(tolerated.status, 200);
    assert.equal((await tolerated.json()).changes[0].after.state, "unknown");

    const valid = source(`
      const sameTime = new Date(Date.now()).toISOString() === ctx.at;
      const frozen = Object.isFrozen(Object.prototype) && Object.isFrozen(Array.prototype) && Object.isFrozen(Math);
      const noIo = !("fetch" in globalThis) && !("process" in globalThis);
      const fresh = ctx.self.isFresh("sys.load", 30);
      const elapsed = ctx.self.sinceSeconds("sys.issued");
      const remaining = ctx.self.untilDays("sys.expires");
      return sameTime && frozen && noIo && fresh && elapsed === 60 && remaining === 1
        ? ctx.up("valid") : ctx.down("invalid realm");
    `);
    const passed = await push(valid, { dryRun: true });
    assert.equal(passed.status, 200, await passed.clone().text());
    assert.deepEqual((await passed.json()).changes[0].after, {
      state: "up",
      detail: "valid",
    });

    for (const invalid of [
      source("while (true) {}"),
      source('return { state: "up", detail: "forged" };'),
      source("return ctx.up();", "", 'why: "Unsupported",'),
    ]) {
      const response = await push(invalid);
      assert.equal(response.status, 422, await response.clone().text());
      assert.ok(
        ["typecheck_failed", "preview_failed"].includes(
          (await response.json()).code,
        ),
      );
    }
    const asynchronous = await push(
      source("return ctx.up();", "const deferred = async () => 42;"),
    );
    assert.equal(asynchronous.status, 422, await asynchronous.clone().text());
    assert.match(
      (await asynchronous.json()).diagnostics[0].message,
      /synchronous/u,
    );

    const catcher = source(`
      try { ctx.self.attr("sys.load"); }
      catch { return ctx.down("catch must not replace unknown"); }
      return ctx.up();
    `);
    world.clock.advance(61_000);
    const stale = await push(catcher);
    assert.equal(stale.status, 200, await stale.clone().text());
    assert.equal((await stale.json()).changes[0].after.state, "unknown");
    await sample("fresh", { "sys.load": 2 });
    const global = await fetch(new URL("/api/global", world.url), { headers });
    assert.equal((await global.json()).uptime[0].verdict.state, "up");
  });
});

void it("lets a late reset alter the live counter only once and rolls heartbeats into whole historical hours", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const start = world.clock.now();
    const scenario = createScenarioClient(world);
    const { edgeToken } = await scenario.issueEdgeToken("metered");
    const sample = (envelopeId: string, age: number, value: number) =>
      scenario.ingest(edgeToken, {
        observerId: "metered",
        envelopeId,
        collectorId: "builtin:network",
        collectorVersion: "v1",
        observedAt: start + age,
        output: {
          attributes: { "sys.name": "Metered" },
          metrics: [
            { key: "net.tx_bytes", kind: "counter", unit: "bytes", value },
          ],
        },
      });
    await sample("start", 0, 100);
    world.clock.advance(4_000);
    await sample("later", 4_000, 120);
    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const { state, files } = await (
      await fetch(new URL("/api/workspace/pull", world.url), { headers })
    ).json();
    const source = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Traffic", source: "Metered", ttlSeconds: 60, debounce: 2,
  evaluate(ctx) {
    const bytes = ctx.self.counterDelta("net.tx_bytes", { windowSeconds: 3600 });
    return bytes > 50 ? ctx.down(String(bytes)) : ctx.up(String(bytes));
  },
} satisfies CheckDefinition;`;
    const push = await fetch(new URL("/api/workspace/push", world.url), {
      method: "POST",
      headers,
      body: JSON.stringify({
        state,
        files: { ...files, "checks/traffic.ts": source },
      }),
    });
    assert.equal(push.status, 200, await push.clone().text());
    assert.deepEqual((await push.json()).changes[0].after, {
      state: "up",
      detail: "20",
    });
    const read = async (path: string) =>
      (await fetch(new URL(path, world.url), { headers })).json();

    await sample("reset", 2_000, 7);
    assert.deepEqual((await read("/api/global")).uptime[0].verdict, {
      state: "down",
      detail: "120",
    });
    await sample("reset", 2_000, 7);
    assert.equal(
      (await read("/api/timeline")).events.filter(
        (event: { kind: string }) => event.kind === "transitionEvent",
      ).length,
      0,
    );
    world.clock.advance(1_000);
    await sample("confirm", 5_000, 120);
    await sample("confirm", 5_000, 120);
    const transitions = (await read("/api/timeline")).events.filter(
      (event: { kind: string }) => event.kind === "transitionEvent",
    );
    assert.equal(transitions.length, 1);
    assert.equal(transitions[0].after.detail, "120");
    assert.deepEqual((await read("/api/global")).uptime[0].counts, {
      up: 0,
      degraded: 0,
      down: 3,
      unknown: 0,
    });

    const day = 86_400_000;
    world.clock.advance(8 * day);
    const early = (await read(`/api/global?at=${start + 900_000}`)).uptime[0];
    assert.deepEqual(early.counts, { up: 0, degraded: 0, down: 0, unknown: 0 });
    const wholeHour = (await read(`/api/global?at=${start + 3_600_000}`))
      .uptime[0];
    assert.deepEqual(wholeHour.counts, {
      up: 0,
      degraded: 0,
      down: 3,
      unknown: 0,
    });
    assert.equal(wholeHour.days.length, 90);
    world.clock.advance(90 * day);
    assert.deepEqual((await read("/api/global")).uptime[0].counts, {
      up: 0,
      degraded: 0,
      down: 0,
      unknown: 1,
    });
  });
});

void it("adds a first-seen old heartbeat to its whole hour only when it can replay the required data", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const start = world.clock.now();
    const scenario = createScenarioClient(world);
    const { edgeToken } = await scenario.issueEdgeToken("station");
    const sample = (envelopeId: string, offset: number, value: number) =>
      scenario.ingest(edgeToken, {
        observerId: "station",
        envelopeId,
        collectorId: "builtin:system",
        collectorVersion: "v1",
        observedAt: start + offset,
        output: {
          attributes: { "sys.name": "Station", "sys.level": value },
          metrics: [{ key: "sys.load", kind: "gauge", unit: "count", value }],
        },
      });
    await sample("initial", 0, 0);
    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const read = async (path: string) => {
      const response = await fetch(new URL(path, world.url), { headers });
      assert.equal(response.status, 200);
      return await response.json();
    };
    const { state, files } = await read("/api/workspace/pull");
    const source = (
      reading: string,
    ) => `import type { CheckDefinition } from "@enoki/sdk";
export default { name: "Station level", source: "Station", ttlSeconds: 2_000_000,
  evaluate(ctx) { return ${reading} > 1 ? ctx.down("High") : ctx.up(); }
} satisfies CheckDefinition;`;
    const pushed = await fetch(new URL("/api/workspace/push", world.url), {
      method: "POST",
      headers,
      body: JSON.stringify({
        state,
        files: {
          ...files,
          "checks/attribute.ts": source('ctx.self.attr("sys.level")'),
          "checks/gauge.ts": source('ctx.self.metric("sys.load")'),
        },
      }),
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    world.clock.advance(5_000);
    await sample("newer", 5_000, 0);
    world.clock.advance(10 * 86_400_000);
    const historical = async (offset: number) =>
      (await read(`/api/global?at=${start + offset}`)).uptime;
    const healthy = { up: 2, degraded: 0, down: 0, unknown: 0 };
    assert.partialDeepStrictEqual(await historical(3_600_000), [
      { checkId: "attribute", counts: healthy },
      { checkId: "gauge", counts: healthy },
    ]);
    for (let attempt = 0; attempt < 2; attempt++) {
      await sample("first-seen-old", 3_000, 9);
      assert.partialDeepStrictEqual(await historical(3_600_000), [
        { checkId: "attribute", counts: { ...healthy, down: 1 } },
        { checkId: "gauge", counts: healthy },
      ]);
    }
    assert.partialDeepStrictEqual(await historical(3_000), [
      {
        checkId: "attribute",
        verdict: { state: "down" },
        counts: { up: 0, degraded: 0, down: 0, unknown: 0 },
      },
    ]);
    assert.partialDeepStrictEqual((await read("/api/global")).uptime, [
      { checkId: "attribute", verdict: { state: "up" } },
    ]);
  });
});

void it("distinguishes a changed standard from a transition that needs changed data and a changed standard", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const scenario = createScenarioClient(world);
    const { edgeToken } = await scenario.issueEdgeToken("vps");
    const sample = (id: string, value: number) =>
      scenario.ingest(edgeToken, {
        observerId: "vps",
        envelopeId: id,
        collectorId: "builtin:system",
        collectorVersion: "v1",
        output: { attributes: { "sys.name": "VPS", "sys.load": value } },
      });
    await sample("initial", 0);
    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const read = async (path: string) =>
      (await fetch(new URL(path, world.url), { headers })).json();
    const source = (
      body: string,
      debounce: number,
    ) => `import type { CheckDefinition } from "@enoki/sdk";
export default { name: "Load", source: "VPS", ttlSeconds: 60, debounce: ${debounce},
  evaluate(ctx) { const load = ctx.self.attr("sys.load"); ${body} }
} satisfies CheckDefinition;`;
    const push = async (files: Record<string, string>) => {
      const { state, files: active } = await read("/api/workspace/pull");
      const response = await fetch(new URL("/api/workspace/push", world.url), {
        method: "POST",
        headers,
        body: JSON.stringify({ state, files: { ...active, ...files } }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json();
    };
    const original = {
      "checks/standard.ts": source(
        'return load > 1 ? ctx.down("Busy") : ctx.up();',
        1,
      ),
      "checks/both.ts": source(
        'return load > 4 ? ctx.down("Busy") : load > 1 ? ctx.degraded("Elevated") : ctx.up();',
        2,
      ),
    };
    await push(original);
    const start = world.clock.now();
    world.clock.advance(1_000);
    const preview = await push({
      "checks/standard.ts": source(
        'return load >= 0 ? ctx.down("Busy") : ctx.up();',
        1,
      ),
      "checks/both.ts": source(
        'return load >= 2 ? ctx.down("Busy") : ctx.degraded("Elevated");',
        2,
      ),
    });
    assert.partialDeepStrictEqual(preview.changes, [
      {
        path: "checks/both.ts",
        before: { state: "up" },
        after: { state: "degraded" },
      },
      {
        path: "checks/standard.ts",
        before: { state: "up" },
        after: { state: "down" },
      },
    ]);
    const historical = await read(`/api/checks/standard?at=${start}`);
    assert.deepEqual(
      historical.revisions.map(({ source }: { source: string }) => source),
      [original["checks/standard.ts"]],
    );
    for (const id of ["first", "second"]) {
      world.clock.advance(1_000);
      await sample(id, 3);
    }
    const events = (await read("/api/timeline")).events.filter(
      (event: { kind: string }) => event.kind === "transitionEvent",
    );
    assert.partialDeepStrictEqual(events, [
      {
        checkId: "both",
        transitionCause: "both",
        before: { state: "up" },
        after: { state: "down" },
      },
      {
        checkId: "standard",
        transitionCause: "standardChange",
        before: { state: "up" },
        after: { state: "down" },
      },
    ]);
  });
});

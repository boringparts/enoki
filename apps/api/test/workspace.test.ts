import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import { startCenter, type CenterLogEvent } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import {
  lensPreviewSchema,
  probeResultsCollectionSchema,
  topologyWithStatusAndProbeLinksSchema,
  workspacePullSchema,
  workspacePushResultSchema,
  type ObservationEnvelope,
} from "@enoki/core";
import { rawRetentionMs } from "@enoki/db";
import {
  readScenarioSamples,
  createScenarioClient,
  loadNetworkScenario,
} from "@enoki/test-scenarios";

import {
  archivedObserver,
  centerRequest,
  metric,
  splitClientBackfillSamples,
} from "./center.ts";

const uptime = "sys.uptime_seconds";

function uptimeSamples() {
  const samples = readScenarioSamples("bypass-gateway", {
    observerId: "split",
    collectorId: "builtin:system",
  }).sort((a, b) => a.observedAt - b.observedAt);
  return samples.filter(
    (s, i) => i === 0 || metric(s, uptime) > metric(samples[i - 1]!, uptime),
  );
}

void it("logs timed probe evaluations with safe success and failure codes", async () => {
  const logs: CenterLogEvent[] = [];
  const world = await createTestWorld({
    writeFailureLog: (event) => logs.push(event),
  });
  await world.run(async () => {
    const [initial, changed] = uptimeSamples();
    assert.ok(initial && changed);
    const send = archivedObserver(world);
    await send(initial);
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
          "probes/telemetry.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "${sourceMarker}", source: "Bypass client", ttlSeconds: 90,
  evaluate(ctx) {
    if (ctx.self.metric("sys.uptime_seconds") > ${metric(initial, uptime)}) throw new Error("${secret}");
    return ctx.up({ value: "${secret}" });
  }
} satisfies ProbeDefinition;`,
        },
      }),
    });
    assert.equal(push.status, 200, await push.clone().text());
    await send(changed);
    const failedAt = changed.observedAt;
    world.dumpLogs();
    const successful = logs.find(
      (log) =>
        String(log.event) === "probe_evaluation" &&
        "errorCode" in log &&
        log.errorCode === null,
    );
    const failure = logs.find(
      (log) =>
        String(log.event) === "probe_evaluation" &&
        "errorCode" in log &&
        log.errorCode === "probe_evaluation_failed",
    );
    assert.partialDeepStrictEqual(successful, {
      level: "info",
      errorCode: null,
    });
    assert.partialDeepStrictEqual(failure, {
      level: "error",
      errorCode: "probe_evaluation_failed",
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
    for (const privateValue of [secret, sourceMarker, world.adminToken]) {
      assert.ok(!output.includes(privateValue));
    }
  });
});

void it("validates the whole workspace against the server SDK and previews changes without writing", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const [sample] = uptimeSamples();
    assert.ok(sample);
    await archivedObserver(world)({ ...sample, leaseMs: 30_001 });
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
      Object.keys(files).some((path) => path.startsWith("probes/")),
      false,
    );
    assert.match(String(sdk), /"Bypass client"/u);
    assert.match(String(sdk), /"sys.uptime_seconds"/u);
    const source = `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Load", source: "Bypass client", ttlSeconds: 60,
  evaluate(ctx) {
    return ctx.self.metric("sys.uptime_seconds") >= 0 ? ctx.down({ value: "Uptime recorded" }) : ctx.up();
  }
} satisfies ProbeDefinition;`;
    const invalid = {
      state,
      files: {
        ...files,
        "probes/load.ts": source,
        "probes/bad.ts": source.replace(
          'ctx.down({ value: "Uptime recorded" })',
          "42",
        ),
      },
    };
    for (const dryRun of [true, false]) {
      const rejected = await push({ ...invalid, dryRun });
      assert.equal(rejected.status, 422);
      const result = await rejected.json();
      assert.equal(result.code, "typecheck_failed");
      assert.equal(result.diagnostics[0].path, "probes/bad.ts");
    }

    const draft = { state, files: { ...files, "probes/load.ts": source } };
    const invalidAt = await push({
      ...draft,
      dryRun: true,
      at: "not-a-timestamp",
    });
    assert.equal(invalidAt.status, 400);
    assert.deepEqual(await invalidAt.json(), {
      code: "invalid_workspace",
    });
    const historicalPreview = await push({
      ...draft,
      dryRun: true,
      at: new Date(sample.observedAt).toISOString(),
    });
    assert.equal(
      historicalPreview.status,
      200,
      await historicalPreview.clone().text(),
    );
    assert.deepEqual((await (await pull()).json()).files, files);
    const preview = await push({ ...draft, dryRun: true });
    assert.equal(preview.status, 200, await preview.clone().text());
    const previewBody = await preview.json();
    assert.deepEqual(
      (previewBody.changes as Array<Record<string, unknown>>).map((change) => {
        const copy = { ...change };
        delete copy.measurement;
        return copy;
      }),
      [
        {
          path: "probes/load.ts",
          before: null,
          after: { state: "down", reading: { value: "Uptime recorded" } },
        },
      ],
    );
    assert.equal(previewBody.changes.length, 1);
    assert.ok(previewBody.changes[0].measurement.steps > 0);
    assert.ok(previewBody.changes[0].measurement.durationMs >= 0);
    assert.deepEqual((await (await pull()).json()).files, files);
    assert.equal((await push(draft)).status, 200);
    assert.deepEqual((await (await pull()).json()).files, draft.files);
    const stale = await push({
      ...draft,
      files: {
        ...draft.files,
        "probes/load.ts": source.replace(
          'ctx.down({ value: "Uptime recorded" })',
          'ctx.up({ value: "stale edit" })',
        ),
      },
    });
    assert.equal(stale.status, 409);
    assert.deepEqual((await (await pull()).json()).files, draft.files);
  });
});

void it("distinguishes a changed standard from a transition that needs changed data and a changed standard", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const samples = uptimeSamples();
    const [initial, first, second] = samples;
    assert.ok(initial && first && second);
    const sample = archivedObserver(world);
    await sample(initial);
    const base = metric(initial, uptime);
    const changed = metric(first, uptime);
    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const read = async (path: string) =>
      (await fetch(new URL(path, world.url), { headers })).json();
    const source = (
      body: string,
      debounce: number,
    ) => `import type { AlertDefinition } from "@enoki/sdk";
export default { scope: "node", title: "Load", ttlSeconds: 60, debounce: ${debounce},
  evaluate(ctx) { if (ctx.self.title !== "Bypass client") return ctx.notApplicable(); const load = ctx.self.metric("sys.uptime_seconds"); ${body} }
} satisfies AlertDefinition;`;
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
      "alerts/standard.ts": source(
        `return load > ${base} ? ctx.critical({ value: "Busy" }) : ctx.ok();`,
        1,
      ),
      "alerts/both.ts": source(
        `return load > ${base} ? ctx.warning({ value: "Elevated" }) : ctx.ok();`,
        2,
      ),
    };
    await push(original);
    const start = world.clock.now();
    world.clock.advance(1);
    const preview = await push({
      "alerts/standard.ts": source(
        'return load >= 0 ? ctx.critical({ value: "Busy" }) : ctx.ok();',
        1,
      ),
      "alerts/both.ts": source(
        `return load >= ${changed} ? ctx.critical({ value: "Busy" }) : ctx.warning({ value: "Elevated" });`,
        2,
      ),
    });
    assert.partialDeepStrictEqual(preview.changes, [
      {
        path: "alerts/both.ts",
        before: {
          scope: "node",
          nodes: [{ verdict: { state: "ok" } }],
        },
        after: {
          scope: "node",
          nodes: [{ verdict: { state: "warning" } }],
        },
      },
      {
        path: "alerts/standard.ts",
        before: {
          scope: "node",
          nodes: [{ verdict: { state: "ok" } }],
        },
        after: {
          scope: "node",
          nodes: [{ verdict: { state: "critical" } }],
        },
      },
    ]);
    const historical = await read(
      `/api/alerts/standard/definition?at=${start}`,
    );
    assert.deepEqual(
      historical.revisions.map(({ source }: { source: string }) => source),
      [original["alerts/standard.ts"]],
    );
    await sample(first);
    await sample(second);
    const events = (await read("/api/timeline")).events.filter(
      (event: { kind: string; alertId?: string }) =>
        event.kind === "transitionEvent" && typeof event.alertId === "string",
    );
    assert.partialDeepStrictEqual(events, [
      {
        alertId: "both",
        cause: "both",
        fromState: "ok",
        toState: "critical",
      },
      {
        alertId: "standard",
        cause: "standardChange",
        fromState: "ok",
        toState: "critical",
      },
    ]);
  });
});

void it("counts buffered failures in history, ignores retransmissions for debounce, and confirms one alert and one recovery", async () => {
  const [initial, buffered1, buffered2, live, recovery1, recovery2] =
    uptimeSamples();
  assert.ok(
    initial && buffered1 && buffered2 && live && recovery1 && recovery2,
  );
  await (
    await createTestWorld({ now: initial.observedAt })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const { edgeToken } = await client.issueEdgeToken(initial.observerId);
    await client.ingest(edgeToken, initial);
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    files["probes/uptime.ts"] =
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {name:"Uptime", source:"Bypass client", ttlSeconds:60,
 evaluate(ctx) { const uptime=ctx.self.metric("sys.uptime_seconds");
 return uptime > ${metric(initial, uptime)} && uptime < ${metric(recovery1, uptime)} ? ctx.down({ value: "In test window" }) : ctx.up(); }
} satisfies ProbeDefinition;`;
    files["alerts/uptime.ts"] =
      `import type { AlertDefinition } from "@enoki/sdk";
export default {scope:"node", title:"Uptime", ttlSeconds:60, debounce:2,
 evaluate(ctx) { if (ctx.self.title !== "Bypass client") return ctx.notApplicable(); const uptime=ctx.self.metric("sys.uptime_seconds");
 return uptime > ${metric(initial, uptime)} && uptime < ${metric(recovery1, uptime)} ? ctx.critical({ value: "In test window" }) : ctx.ok(); }
} satisfies AlertDefinition;`;
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    world.clock.advance(live.observedAt - world.clock.now());
    for (let i = 0; i < 2; i++) {
      const response: Response = await fetch(
        new URL("/api/ingest", world.url),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${edgeToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ envelopes: [buffered2, buffered1] }),
        },
      );
      assert.equal(response.status, 202);
    }
    await world.waitForCatchupIdle();
    const transitions = async () =>
      (await (await request("/api/timeline")).json()).events.filter(
        (e: { kind: string; alertId?: string }) =>
          e.kind === "transitionEvent" && e.alertId === "uptime",
      );
    assert.equal((await transitions()).length, 1);
    const bufferedView = probeResultsCollectionSchema.parse(
      await (
        await request(`/api/probe-results?at=${buffered1.observedAt}`)
      ).json(),
    );
    assert.ok(bufferedView.items[0]?.status === "evaluated");
    assert.equal(bufferedView.items[0].verdict.state, "down");
    for (const s of [live, live, recovery1, recovery1, recovery2]) {
      world.clock.advance(Math.max(0, s.observedAt - world.clock.now()));
      await client.ingest(edgeToken, s);
      if (s === recovery1) assert.equal((await transitions()).length, 1);
    }
    const events = await transitions();
    assert.equal(events.length, 2);
    assert.partialDeepStrictEqual(events, [
      {
        observedAt: recovery2.observedAt,
        cause: "realityChange",
        fromState: "critical",
        toState: "ok",
      },
      {
        observedAt: buffered2.observedAt,
        cause: "realityChange",
        fromState: "ok",
        toState: "critical",
      },
    ]);
  });
});

void it("records a probe expiry without advancing an alert that receives no new input", async () => {
  const [sample] = uptimeSamples();
  assert.ok(sample);
  await (
    await createTestWorld({ leaseExpiryGraceMs: 0, now: sample.observedAt })
  ).run(async (world) => {
    await archivedObserver(world)({
      ...sample,
      leaseMs: 120_000,
      output: {
        ...sample.output,
        topology: { anchors: ["host:split"] },
      },
    });
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    files["probes/fresh.ts"] =
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {name:"Fresh", source:"Bypass client", ttlSeconds:30,
 evaluate(ctx){ctx.self.metric("sys.uptime_seconds");return ctx.up();}
} satisfies ProbeDefinition;`;
    files["alerts/fresh.ts"] =
      `import type { AlertDefinition } from "@enoki/sdk";
export default {scope:"node", title:"Fresh", ttlSeconds:30,
 evaluate(ctx){if (ctx.self.title !== "Bypass client") return ctx.notApplicable(); return ctx.self.isFresh("sys.uptime_seconds") ? ctx.ok() : ctx.warning({ value: "stale" });}
} satisfies AlertDefinition;`;
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    world.clock.advance(30_000);
    const fresh = probeResultsCollectionSchema.parse(
      await (await request("/api/probe-results?include=availability")).json(),
    ).items[0]!;
    assert.ok(fresh.status === "evaluated");
    assert.equal(fresh.verdict.state, "up");
    const betweenSweeps = world.clock.advance(1);
    for (const query of ["", `?at=${betweenSweeps}`]) {
      const view = probeResultsCollectionSchema.parse(
        await (
          await request(
            `/api/probe-results${query ? `${query}&` : "?"}include=availability`,
          )
        ).json(),
      );
      assert.equal(view.at, betweenSweeps);
      const viewItem = view.items[0]!;
      assert.ok(viewItem.status === "evaluated");
      assert.equal(viewItem.verdict.state, "unknown");
      assert.equal(
        viewItem.availability?.counts.up,
        fresh.availability?.counts.up,
      );
      assert.equal(viewItem.availability?.counts.unknown, 1);

      const single = await (
        await request(`/api/probes/fresh/result${query}`)
      ).json();
      assert.equal(single.at, betweenSweeps);
      assert.equal(single.status, "evaluated");
      assert.deepEqual(single.verdict, viewItem.verdict);

      const nodeDetail = await (
        await request(`/api/nodes/${fresh.sourceId}${query}`)
      ).json();
      assert.equal(nodeDetail.nodeIndicator, "healthy");

      const brief = await (await request(`/api/brief${query}`)).json();
      assert.equal(brief.at, betweenSweeps);
      const briefNode = brief.nodes.find(
        (n: { nodeId: string }) => n.nodeId === fresh.sourceId,
      );
      assert.equal(briefNode.nodeIndicator, "healthy");
    }
    const betweenTimeline = await (await request("/api/timeline")).json();
    assert.partialDeepStrictEqual(
      betweenTimeline.events.filter(
        (e: { kind: string; alertId?: string }) =>
          e.kind === "transitionEvent" && typeof e.alertId === "string",
      ),
      [],
    );
    world.clock.advance(29_999);
    const timeline = await (await request("/api/timeline")).json();
    assert.partialDeepStrictEqual(
      timeline.events.filter(
        (e: { kind: string; alertId?: string }) =>
          e.kind === "transitionEvent" && typeof e.alertId === "string",
      ),
      [],
    );
    assert.equal(
      probeResultsCollectionSchema.parse(
        await (await request("/api/probe-results?include=availability")).json(),
      ).items[0]?.availability?.counts.unknown,
      1,
    );
  });
});

void it("follows the current owner of a scoped VIP after an archived handover", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const scenario = await loadNetworkScenario(world, "bypass-gateway");
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    files["probes/vip.ts"] = `import type { ProbeDefinition } from "@enoki/sdk";
export default {name:"VIP",source:"Primary client",target:{address:"192.168.2.254",scope:"lan"},ttlSeconds:60,
 evaluate(ctx){return ctx.up({ value: ctx.target?.id ?? "unknown" });}
} satisfies ProbeDefinition;`;
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    for (const title of ["Primary router", "Bypass router"]) {
      if (title === "Bypass router") await scenario.advance();
      const graph = await (
        await request("/api/topology?include=status,probeLinks")
      ).json();
      const owner = graph.nodes.find(
        (n: { title: string }) => n.title === title,
      );
      assert.ok(owner);
      assert.partialDeepStrictEqual(graph.probeLinks, [
        {
          targetId: owner.nodeId,
          verdict: { reading: { value: owner.nodeId } },
        },
      ]);
    }
  });
});

void it("reattaches unscoped global and LAN probes to new owners while keeping the old black-box guardrail", async () => {
  const [source] = readScenarioSamples("hybrid-home", {
    observerId: "router",
    collectorId: "builtin:network",
  });
  const [remote] = readScenarioSamples("hybrid-home", {
    observerId: "proxy-2",
    collectorId: "builtin:network",
  });
  const [local] = readScenarioSamples("hybrid-home", {
    observerId: "dns",
    collectorId: "builtin:network",
  });
  assert.ok(source && remote && local);
  await (
    await createTestWorld({ now: source.observedAt })
  ).run(async (world) => {
    const send = archivedObserver(world);
    await send(source);
    const request = centerRequest(world);
    const graph = async () =>
      await (await request("/api/topology?include=status,probeLinks")).json();
    const sourceId = (await graph()).nodes.find(
      (n: { claimAuthority: string }) => n.claimAuthority === "self",
    ).nodeId;
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    for (const [name, address] of [
      ["global", "203.0.113.8"],
      ["lan", "192.168.10.31"],
    ]) {
      files[`probes/${name}.ts`] =
        `import type {ProbeDefinition} from "@enoki/sdk";
export default {name:"${name}",source:"${sourceId}",target:{address:"${address}"},ttlSeconds:90,evaluate(ctx){return ctx.down({ value: "Unavailable" });}} satisfies ProbeDefinition;`;
    }
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    const before = await graph();
    const blackbox = before.probeLinks.find(
      (l: { name: string }) => l.name === "global",
    ).targetId;
    const temporary = before.probeLinks.find(
      (l: { name: string }) => l.name === "lan",
    ).targetId;
    const guardrail = { pointer: ["Probe the public address"], taboo: [] };
    assert.equal(
      (await request(`/api/nodes/${blackbox}/guardrail`, "PUT", guardrail))
        .status,
      200,
    );
    await send(local);
    await send(remote);
    const after = await graph();
    for (const [name, address, scope, previous] of [
      ["global", "203.0.113.8", "global", blackbox],
      ["lan", "192.168.10.31", "lan", temporary],
    ]) {
      const target = after.probeLinks.find(
        (l: { name: string }) => l.name === name,
      ).targetId;
      assert.notEqual(target, previous);
      const owner = after.nodes.find(
        (n: { nodeId: string }) => n.nodeId === target,
      );
      const ownerDetail = (await (
        await request(`/api/nodes/${target}`)
      ).json()) as import("@enoki/core").NodeSurface;
      assert.equal(owner.claimAuthority, "self");
      assert.ok(
        ownerDetail.addresses.some(
          (a) => a.address === address && a.scope === scope,
        ),
      );
      const afterProbes = probeResultsCollectionSchema.parse(
        await (await request("/api/probe-results")).json(),
      );
      const targetProbe = afterProbes.items.find(
        (p) => p.probeId === name && p.targetId === target,
      );
      assert.equal(owner.nodeIndicator, "healthy");
      assert.equal(targetProbe?.status, "evaluated");
      if (targetProbe?.status === "evaluated") {
        assert.equal(targetProbe.verdict.state, "down");
      }
      assert.equal(ownerDetail.guardrail, undefined);
    }
    assert.partialDeepStrictEqual(
      await (await request(`/api/nodes/${blackbox}`)).json(),
      { guardrail, onlineState: "unmanaged" },
    );
    assert.equal((await request(`/api/nodes/${temporary}`)).status, 404);
  });
});

void it("replays a first-seen old attribute heartbeat once when only retained history can support the probe", async () => {
  const [first, late, newer] = uptimeSamples();
  assert.ok(first && late && newer);
  await (
    await createTestWorld({ now: first.observedAt })
  ).run(async (world) => {
    const send = archivedObserver(world);
    await send(first);
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    for (const [name, read] of [
      ["attribute", 'ctx.self.attr("sys.hostname")'],
      ["gauge", 'ctx.self.metric("sys.uptime_seconds")'],
    ]) {
      files[`probes/${name}.ts`] =
        `import type {ProbeDefinition} from "@enoki/sdk";
export default {name:"${name}",source:"Bypass client",ttlSeconds:2_000_000,evaluate(ctx){${read};return ctx.at === "${new Date(late.observedAt).toISOString()}" ? ctx.down({ value: "Maintenance window" }) : ctx.up();}} satisfies ProbeDefinition;`;
    }
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    await send(newer);
    world.clock.advance(10 * 86_400_000);
    const end =
      Math.floor(newer.observedAt / 3_600_000) * 3_600_000 + 3_600_000;
    const history = async () =>
      probeResultsCollectionSchema.parse(
        await (
          await request(`/api/probe-results?at=${end}&include=availability`)
        ).json(),
      ).items;
    const before = await history();
    for (const probe of before)
      assert.equal(probe.availability?.counts.down, 0);
    for (let i = 0; i < 2; i++) {
      await send(late);
      const after = await history();
      assert.partialDeepStrictEqual(after, [
        {
          probeId: "attribute",
          availability: {
            counts: { ...before[0]!.availability!.counts, down: 1 },
          },
        },
        {
          probeId: "gauge",
          availability: {
            counts: { ...before[1]!.availability!.counts, down: 1 },
          },
        },
      ]);
    }
  });
});

void it("rejects an unscoped probe target that matches two of the source's broadcast domains", async () => {
  const [router] = readScenarioSamples("hybrid-home", {
    observerId: "router",
    collectorId: "builtin:network",
  });
  assert.ok(router);
  const sample = structuredClone(router);
  const wan = sample.output.topology?.lanInterfaces?.find(
    (p) => p.interface === "wan0" && p.address === "10.77.0.10",
  );
  assert.ok(wan);
  // Broaden only the recorded WAN prefix so an unclaimed LAN address belongs to both scopes.
  wan.cidr = "0.0.0.0/0";
  await (
    await createTestWorld({ now: router.observedAt })
  ).run(async (world) => {
    await archivedObserver(world)({ ...sample, leaseMs: 30_001 });
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    files["probes/unscoped.ts"] =
      `import type {ProbeDefinition} from "@enoki/sdk";
export default {name:"Unscoped",source:"router",target:{address:"192.168.10.250"},ttlSeconds:90,
 evaluate(ctx){return ctx.up();}} satisfies ProbeDefinition;`;
    const rejected = await request("/api/workspace/push", "POST", {
      state,
      files,
    });
    assert.equal(rejected.status, 422, await rejected.clone().text());
    assert.match(
      (await rejected.json()).diagnostics[0].message,
      /Ambiguous probe target address/u,
    );
  });
});

void it("validates probe history queries after authentication", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    for (const [query, status, code] of [
      ["?node=unused", 400, "invalid_query"],
      ["?at=0&at=0", 400, "invalid_query"],
      ["?at=0.5", 400, "invalid_observation_time"],
      ["?at=0", 404, "probe_not_found"],
    ] as const) {
      const path = `/api/probes/absent${query}`;
      const response = await request(path);
      assert.equal(response.status, status, path);
      assert.deepEqual(await response.json(), { code });
    }
    const unauthorized = await fetch(
      new URL("/api/probes/absent?typo=1", world.url),
    );
    assert.equal(unauthorized.status, 401);
  });
});

void it("keeps a bridge shared only while another endpoint is referenced at observation time", async () => {
  const [sample] = readScenarioSamples("all-in-one", {
    observerId: "hypervisor",
    collectorId: "builtin:network",
  });
  assert.ok(sample);
  const bridge = sample.output.topology?.lanInterfaces?.find(
    (p) => p.cidr === "172.18.0.0/24",
  );
  assert.ok(bridge?.bridge);
  for (const knowledge of ["guardrail", "case"] as const) {
    await (
      await createTestWorld({ now: sample.observedAt })
    ).run(async (world) => {
      await archivedObserver(world)({ ...sample, leaseMs: 30_001 });
      const request = centerRequest(world);
      const graph = async (at?: number) =>
        await (
          await request(
            at === undefined
              ? "/api/topology?include=status,probeLinks"
              : `/api/topology?at=${at}&include=status,probeLinks`,
          )
        ).json();
      const hostAddress = async (at?: number) => {
        const topology = await graph(at);
        const details = await Promise.all(
          topology.nodes.map(async (node: { nodeId: string }) =>
            (
              await request(
                at === undefined
                  ? `/api/nodes/${node.nodeId}`
                  : `/api/nodes/${node.nodeId}?at=${at}`,
              )
            ).json(),
          ),
        );
        return details
          .flatMap(
            (node: {
              addresses: { address: string; scope: string; scopeKey: string }[];
            }) => node.addresses,
          )
          .find((e: { address: string }) => e.address === bridge.address);
      };
      assert.equal((await hostAddress())?.scope, "host");
      world.clock.advance(1);
      const { state, files } = await (
        await request("/api/workspace/pull")
      ).json();
      const path = "probes/appliance.ts";
      const source = `import type {ProbeDefinition} from "@enoki/sdk";
export default {name:"Appliance",source:"hypervisor",target:{address:"172.18.0.24"},ttlSeconds:90,evaluate(ctx){return ctx.up();}} satisfies ProbeDefinition;`;
      const push = await request("/api/workspace/push", "POST", {
        state,
        files: { ...files, [path]: source },
      });
      assert.equal(push.status, 200, await push.clone().text());
      const shared = await graph();
      const sharedAddr = await hostAddress();
      assert.equal(sharedAddr?.scope, "lan");
      const target = shared.probeLinks[0].targetId;
      assert.deepEqual(
        shared.nodes.find((n: { nodeId: string }) => n.nodeId === target)
          .lanScopes,
        [sharedAddr?.scopeKey],
      );
      world.clock.advance(1);
      const gap = world.clock.now();
      const performPush = async (nextFiles: Record<string, string>) => {
        const current = await (await request("/api/workspace/pull")).json();
        const result = await request("/api/workspace/push", "POST", {
          state: current.state,
          files: nextFiles,
        });
        assert.equal(result.status, 200, await result.clone().text());
      };
      await performPush(files);
      assert.equal((await hostAddress())?.scope, "host");
      world.clock.advance(1);
      await performPush({ ...files, [path]: source });
      assert.equal((await graph()).probeLinks[0].targetId, target);
      world.clock.advance(1);
      if (knowledge === "guardrail") {
        assert.equal(
          (
            await request(`/api/nodes/${target}/guardrail`, "PUT", {
              pointer: ["Check endpoint"],
              taboo: [],
            })
          ).status,
          200,
        );
      } else {
        assert.equal(
          (
            await request("/api/cases", "POST", {
              caseId: "endpoint",
              title: "Appliance",
              verdict: "Inspect device",
              nodeIds: [target],
            })
          ).status,
          201,
        );
      }
      world.clock.advance(1);
      await performPush(files);
      const retained = await graph();
      assert.equal(retained.probeLinks.length, 0);
      assert.equal((await hostAddress())?.scope, "lan");
      assert.equal((await hostAddress(sample.observedAt))?.scope, "host");
      assert.equal((await hostAddress(gap))?.scope, "host");
    });
  }
});

function lanBindingSamples() {
  const samples = readScenarioSamples("hybrid-home", {
    collectorId: "builtin:network",
  });
  const source = samples.find(({ observerId }) => observerId === "nas");
  const original = samples.find(({ observerId }) => observerId === "laptop");
  const alternate = samples.find(({ observerId }) => observerId === "dns");
  assert.ok(source && original && alternate);
  const prefix = "192.168.10.0/24";
  const target = original.output.topology?.lanInterfaces?.find(
    ({ cidr }) => cidr === prefix,
  );
  const alternatePort = alternate.output.topology?.lanInterfaces?.find(
    ({ cidr }) => cidr === prefix,
  );
  assert.ok(target && alternatePort);
  const { address: targetAddress, interface: interfaceName } = target;
  const duplicateAddress = { ...alternatePort, address: targetAddress };
  function replay(
    sample: ObservationEnvelope,
    observedAt: number,
    id?: string,
  ) {
    const topology = sample.output.topology!;
    const ports =
      sample === alternate ? [duplicateAddress] : topology.lanInterfaces!;
    return {
      ...sample,
      observedAt,
      envelopeId: crypto.randomUUID(),
      output: {
        ...sample.output,
        topology: {
          ...topology,
          lanInterfaces: ports.map((port) =>
            id === undefined || port.interface !== interfaceName
              ? port
              : { ...port, networkMembership: { namespace: "example", id } },
          ),
        },
      },
    };
  }
  return { source, original, alternate, targetAddress, replay };
}

async function publishLanProbe(
  request: ReturnType<typeof centerRequest>,
  targetAddress: string,
  scope: string,
  probeId = "appliance",
  name = "Appliance",
) {
  const { state, files } = await (await request("/api/workspace/pull")).json();
  const source = `import type { ProbeDefinition } from "@enoki/sdk";
export default {name:${JSON.stringify(name)}, source:"nas", target:{address:${JSON.stringify(targetAddress)},scope:${JSON.stringify(scope)}}, evaluate(ctx){return ctx.up();}} satisfies ProbeDefinition;`;
  const pushed = await request("/api/workspace/push", "POST", {
    state,
    files: { ...files, [`probes/${probeId}.ts`]: source },
  });
  assert.equal(pushed.status, 200, await pushed.clone().text());
}

void it("keeps a published LAN probe unresolved across a split and a republish", async () => {
  const { source, original, alternate, targetAddress, replay } =
    lanBindingSamples();
  const at = source.observedAt;
  await (
    await createTestWorld({ now: at })
  ).run(async (world) => {
    const send = archivedObserver(world);
    const request = centerRequest(world);
    const graph = async (time = world.clock.now()) =>
      topologyWithStatusAndProbeLinksSchema.parse(
        await (
          await request(`/api/topology?at=${time}&include=status,probeLinks`)
        ).json(),
      );
    await send(replay(source, at));
    await send(replay(original, at));
    const initial = await graph();
    const first = initial.nodes.find(
      (node) => node.title === source.observerId,
    )!;
    const owner = initial.nodes.find(
      (node) => node.title === original.observerId,
    )!;
    const scope = first.lanScopes[0]!;
    await publishLanProbe(request, targetAddress, scope);
    assert.equal((await graph()).probeLinks[0]?.targetId, owner.nodeId);
    await send(replay(source, at + 1000, "alpha"));
    await send(replay(alternate, at + 1000, "alpha"));
    await send(replay(original, at + 1000, "beta"));
    assert.deepEqual((await graph()).probeLinks, []);
    const current = await (
      await request("/api/probes/appliance/result")
    ).json();
    assert.equal(current.verdict?.state, "unknown");
    assert.equal((await graph(at)).probeLinks[0]?.targetId, owner.nodeId);
    world.clock.advance(1);
    await publishLanProbe(
      request,
      targetAddress,
      scope,
      "appliance",
      "Renamed appliance",
    );
    assert.deepEqual((await graph()).probeLinks, []);
    const originalScope = (await graph()).nodes.find(
      (node) => node.nodeId === owner.nodeId,
    )!.lanScopes[0]!;
    await publishLanProbe(request, targetAddress, originalScope, "pinned");
    assert.equal((await graph()).probeLinks[0]?.targetId, owner.nodeId);
    await send(replay(original, at + 1002, "gamma"));
    assert.deepEqual((await graph()).probeLinks, []);
    const pinned = await (await request("/api/probes/pinned/result")).json();
    assert.equal(pinned.verdict?.state, "unknown");
  });
});

void it("keeps a stable LAN probe bound when its publication observations expire", async () => {
  const { source, original, targetAddress, replay } = lanBindingSamples();
  const at = source.observedAt;
  for (const [initialMembership, laterMembership] of [
    [undefined, undefined],
    ["alpha", "alpha"],
    [undefined, "alpha"],
  ] as const) {
    await (
      await createTestWorld({ now: at })
    ).run(async (world) => {
      const send = archivedObserver(world);
      const request = centerRequest(world);
      const graph = async (time = world.clock.now()) =>
        topologyWithStatusAndProbeLinksSchema.parse(
          await (
            await request(`/api/topology?at=${time}&include=status,probeLinks`)
          ).json(),
        );
      await send(replay(source, at, initialMembership));
      await send(replay(original, at, initialMembership));
      const initial = await graph();
      const first = initial.nodes.find(
        ({ title }) => title === source.observerId,
      )!;
      const owner = initial.nodes.find(
        ({ title }) => title === original.observerId,
      )!;
      await publishLanProbe(request, targetAddress, first.lanScopes[0]!);
      assert.equal((await graph()).probeLinks[0]?.targetId, owner.nodeId);
      if (initialMembership !== laterMembership) {
        await send(replay(source, at + 1000, laterMembership));
        await send(replay(original, at + 1000, laterMembership));
        assert.equal((await graph()).probeLinks[0]?.targetId, owner.nodeId);
        world.clock.advance(1);
        await publishLanProbe(
          request,
          targetAddress,
          first.lanScopes[0]!,
          "appliance",
          "Renamed appliance",
        );
      }

      world.clock.advance(rawRetentionMs + source.leaseMs + 1);
      await world.restart();
      assert.deepEqual((await graph(at)).lanScopes, []);
      await send(replay(original, world.clock.now(), laterMembership));
      await send(replay(source, world.clock.now(), laterMembership));
      assert.equal((await graph()).probeLinks[0]?.targetId, owner.nodeId);
      const current = await (
        await request("/api/probes/appliance/result")
      ).json();
      assert.equal(current.verdict?.state, "up");
    });
  }
});

void it("does not retarget an unobserved LAN endpoint through newly reported memberships", async () => {
  const { source, original, alternate, targetAddress, replay } =
    lanBindingSamples();
  const at = source.observedAt;
  await (
    await createTestWorld({ now: at })
  ).run(async (world) => {
    const send = archivedObserver(world);
    const request = centerRequest(world);
    const graph = async () =>
      topologyWithStatusAndProbeLinksSchema.parse(
        await (await request("/api/topology?include=status,probeLinks")).json(),
      );
    await send(replay(source, at));
    const first = (await graph()).nodes.find(
      ({ title }) => title === source.observerId,
    )!;
    await publishLanProbe(request, targetAddress, first.lanScopes[0]!);
    assert.equal((await graph()).probeLinks.length, 1);
    await send(replay(source, at + 1000, "alpha"));
    await send(replay(original, at + 1000, "alpha"));
    const owner = (await graph()).nodes.find(
      ({ title }) => title === original.observerId,
    )!;
    assert.equal((await graph()).probeLinks[0]?.targetId, owner.nodeId);
    await send(replay(source, at + 2000, "beta"));
    await send(replay(alternate, at + 2000, "beta"));
    assert.deepEqual((await graph()).probeLinks, []);
    const current = await (
      await request("/api/probes/appliance/result")
    ).json();
    assert.equal(current.verdict?.state, "unknown");
  });
});

void it("discovers the earliest verified LAN as recovery slices reach its observation", async () => {
  const { source, original, targetAddress, replay } = lanBindingSamples();
  const at = source.observedAt;
  const slices = new Set<() => void>();
  await (
    await createTestWorld({
      now: at,
      scheduleCatchupSlice(slice) {
        slices.add(slice);
        return () => {
          slices.delete(slice);
        };
      },
    })
  ).run(async (world) => {
    const request = centerRequest(world);
    const send = archivedObserver(world);
    const client = createScenarioClient(world);
    const { edgeToken } = await client.issueEdgeToken(source.observerId);
    const graph = async () =>
      topologyWithStatusAndProbeLinksSchema.parse(
        await (await request("/api/topology?include=status,probeLinks")).json(),
      );
    await client.ingest(edgeToken, replay(source, at));
    await send(replay(original, at));
    const initial = await graph();
    const first = initial.nodes.find(
      ({ title }) => title === source.observerId,
    )!;
    const owner = initial.nodes.find(
      ({ title }) => title === original.observerId,
    )!;
    await publishLanProbe(request, targetAddress, first.lanScopes[0]!);

    await send(replay(original, at + 200, "alpha"));
    world.clock.advance(200);
    const response = await fetch(new URL("/api/ingest", world.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        envelopes: [
          ...Array.from({ length: 16 }, (_, index) =>
            replay(source, at + 100 + index),
          ),
          replay(source, at + 200, "alpha"),
          replay(source, at + 300, "beta"),
        ],
        disconnectionRecord: {
          startedAt: at + 100,
          recoveredAt: at + 300,
          frozenSnapshot: {},
        },
      }),
    });
    assert.equal(response.status, 202, await response.clone().text());
    const accepted = await graph();
    assert.notDeepEqual(
      accepted.nodes.find(({ nodeId }) => nodeId === first.nodeId)?.lanScopes,
      accepted.nodes.find(({ nodeId }) => nodeId === owner.nodeId)?.lanScopes,
    );
    assert.deepEqual(accepted.probeLinks, []);
    const [firstSlice] = slices;
    assert.ok(firstSlice);
    slices.delete(firstSlice);
    firstSlice();
    assert.deepEqual((await graph()).probeLinks, []);
    for (const slice of slices) {
      slices.delete(slice);
      slice();
    }
    await world.waitForCatchupIdle();
    assert.equal((await graph()).probeLinks[0]?.targetId, owner.nodeId);
  });
});

void it("keeps a late LAN contradiction after retention unless a winning observation supersedes it", async () => {
  const { source, original, targetAddress, replay } = lanBindingSamples();
  const at = source.observedAt;
  for (const superseded of [false, true]) {
    await (
      await createTestWorld({ now: at })
    ).run(async (world) => {
      const send = archivedObserver(world);
      const request = centerRequest(world);
      const graph = async (time = world.clock.now()) =>
        topologyWithStatusAndProbeLinksSchema.parse(
          await (
            await request(`/api/topology?at=${time}&include=status,probeLinks`)
          ).json(),
        );
      await send(replay(source, at));
      await send(replay(original, at));
      const initial = await graph();
      const first = initial.nodes.find(
        ({ title }) => title === source.observerId,
      )!;
      const owner = initial.nodes.find(
        ({ title }) => title === original.observerId,
      )!;
      await publishLanProbe(request, targetAddress, first.lanScopes[0]!);
      await send(replay(source, at + 1000, "alpha"));
      await send(replay(original, at + 1000, "alpha"));
      assert.equal((await graph()).probeLinks[0]?.targetId, owner.nodeId);

      await send({ ...replay(source, at + 500, "beta"), envelopeId: "late-a" });
      await world.waitForCatchupIdle();
      assert.deepEqual((await graph()).probeLinks, []);
      assert.equal((await graph(at)).probeLinks[0]?.targetId, owner.nodeId);
      if (superseded) {
        await send({
          ...replay(source, at + 500, "alpha"),
          envelopeId: "late-z",
        });
        await world.waitForCatchupIdle();
        assert.equal((await graph()).probeLinks[0]?.targetId, owner.nodeId);
      }

      world.clock.advance(rawRetentionMs + source.leaseMs + 1);
      await world.restart();
      await send(replay(source, world.clock.now(), "alpha"));
      await send(replay(original, world.clock.now(), "alpha"));
      assert.equal(
        (await graph()).probeLinks[0]?.targetId,
        superseded ? owner.nodeId : undefined,
      );
    });
  }
});

void it("confirms the winning LAN membership when reports supersede a confirmation at the same time", async () => {
  const { source, original, targetAddress, replay } = lanBindingSamples();
  const at = source.observedAt;
  await (
    await createTestWorld({ now: at })
  ).run(async (world) => {
    const send = archivedObserver(world);
    const request = centerRequest(world);
    const graph = async () =>
      topologyWithStatusAndProbeLinksSchema.parse(
        await (await request("/api/topology?include=status,probeLinks")).json(),
      );
    await send(replay(source, at));
    await send(replay(original, at));
    const initial = await graph();
    const first = initial.nodes.find(
      ({ title }) => title === source.observerId,
    )!;
    const owner = initial.nodes.find(
      ({ title }) => title === original.observerId,
    )!;
    await publishLanProbe(request, targetAddress, first.lanScopes[0]!);

    for (const sample of [source, original]) {
      await send({
        ...replay(sample, at + 200, "alpha"),
        envelopeId: "first-a",
      });
    }
    assert.equal((await graph()).probeLinks[0]?.targetId, owner.nodeId);
    await send({
      ...replay(source, at + 200, "beta"),
      envelopeId: "winning-z",
    });
    assert.deepEqual((await graph()).probeLinks, []);
    await send({
      ...replay(original, at + 200, "beta"),
      envelopeId: "winning-z",
    });
    assert.equal((await graph()).probeLinks[0]?.targetId, owner.nodeId);
  });
});

void it("revalidates a LAN confirmation when an unmarked successor arrives late", async () => {
  const { source, original, alternate, targetAddress, replay } =
    lanBindingSamples();
  const at = source.observedAt;
  await (
    await createTestWorld({ now: at })
  ).run(async (world) => {
    const send = archivedObserver(world);
    const request = centerRequest(world);
    const graph = async () =>
      topologyWithStatusAndProbeLinksSchema.parse(
        await (await request("/api/topology?include=status,probeLinks")).json(),
      );
    await send(replay(source, at));
    await send({ ...replay(original, at), leaseMs: 100 });
    const initial = await graph();
    const first = initial.nodes.find(
      ({ title }) => title === source.observerId,
    )!;
    await publishLanProbe(request, targetAddress, first.lanScopes[0]!);
    await send(replay(source, at + 200, "alpha"));
    await send(replay(alternate, at + 200, "alpha"));
    const owner = (await graph()).nodes.find(
      ({ title }) => title === alternate.observerId,
    )!;
    assert.equal((await graph()).probeLinks[0]?.targetId, owner.nodeId);

    await send(replay(original, at + 175));
    await world.waitForCatchupIdle();
    assert.deepEqual((await graph()).probeLinks, []);

    world.clock.advance(rawRetentionMs + source.leaseMs + 1);
    await world.restart();
    await send(replay(source, world.clock.now(), "alpha"));
    await send(replay(alternate, world.clock.now(), "alpha"));
    assert.deepEqual((await graph()).probeLinks, []);
  });
});

void it("keeps the original LAN probe owner through agreeing memberships and rejects a conflicting successor", async () => {
  const { source, original, alternate, targetAddress, replay } =
    lanBindingSamples();
  const at = source.observedAt;
  await (
    await createTestWorld({ now: at })
  ).run(async (world) => {
    const send = archivedObserver(world);
    const request = centerRequest(world);
    const graph = async () =>
      topologyWithStatusAndProbeLinksSchema.parse(
        await (await request("/api/topology?include=status,probeLinks")).json(),
      );
    await send(replay(source, at));
    await send(replay(original, at));
    const initial = await graph();
    const first = initial.nodes.find(
      ({ title }) => title === source.observerId,
    )!;
    const owner = initial.nodes.find(
      ({ title }) => title === original.observerId,
    )!;
    await publishLanProbe(request, targetAddress, first.lanScopes[0]!);
    assert.equal((await graph()).probeLinks[0]?.targetId, owner.nodeId);
    await send(replay(source, at + 1000, "alpha"));
    await send(replay(original, at + 1000, "alpha"));
    assert.equal((await graph()).probeLinks[0]?.targetId, owner.nodeId);

    await send(replay(source, at + 1400, "beta"));
    assert.equal((await graph()).probeLinks[0]?.targetId, owner.nodeId);
    await send(replay(source, at + 1500, "alpha"));
    await send(replay(original, at + 2000, "beta"));
    await send({
      ...replay(original, at + 2000, "gamma"),
      collectorId: "another-network",
    });
    await send(replay(alternate, at + 2000, "alpha"));
    assert.deepEqual((await graph()).probeLinks, []);
    const current = await (
      await request("/api/probes/appliance/result")
    ).json();
    assert.equal(current.verdict?.state, "unknown");
  });
});

void it("keeps a bound probe and its guardrail on the surviving bridge when a LAN representative expires", async () => {
  const samples = (id: string) =>
    readScenarioSamples("all-in-one", {
      observerId: id,
      collectorId: "builtin:network",
    })[0]!;
  const guest = samples("router");
  const host = samples("hypervisor");
  const at = host.observedAt;
  const port = (sample: typeof host) =>
    sample.output.topology!.lanInterfaces!.find(
      (p) => p.cidr === "10.8.10.0/24",
    );
  const guestPort = port(guest);
  const hostPort = port(host);
  assert.ok(guestPort && hostPort?.bridge);
  const bridge = { ...hostPort };
  // Replay the real shared port pair without a default route. The reference
  // must retain the surviving bridge after its other member expires.
  delete bridge.gatewayIp;
  await (
    await createTestWorld({ now: at })
  ).run(async (world) => {
    const send = archivedObserver(world);
    const request = centerRequest(world);
    const graph = async (time = world.clock.now()) =>
      (await (
        await request(`/api/topology?at=${time}&include=status,probeLinks`)
      ).json()) as import("@enoki/core").TopologyWithStatusAndProbeLinks;
    await send({
      ...guest,
      observedAt: at,
      leaseMs: 10,
      output: { topology: { lanInterfaces: [guestPort] } },
    });
    await send({
      ...host,
      observedAt: at + 1,
      leaseMs: 100,
      output: { topology: { lanInterfaces: [bridge] } },
    });
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const source =
      'import type { ProbeDefinition } from "@enoki/sdk"; export default {name:"Appliance",source:"hypervisor",target:{address:"10.8.10.24"},ttlSeconds:90,evaluate(ctx){return ctx.up();}} satisfies ProbeDefinition;';
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files: { ...files, "probes/appliance.ts": source },
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    const initial = await graph();
    const target = initial.probeLinks[0]!.targetId;
    const guardrail = { pointer: ["Management port"], taboo: [] };
    assert.equal(
      (await request(`/api/nodes/${target}/guardrail`, "PUT", guardrail))
        .status,
      200,
    );
    world.clock.advance(10);
    // Another local VLAN uses the same prefix without evidence joining its broadcast domain.
    const other = {
      ...bridge,
      interface: "vlan22",
      address: "10.8.10.4",
      mac: "02:00:00:00:00:22",
      neighbors: [],
    };
    await send({
      ...host,
      observedAt: world.clock.now(),
      envelopeId: crypto.randomUUID(),
      leaseMs: 100,
      output: { topology: { lanInterfaces: [bridge, other] } },
    });
    for (const active of [true, false]) {
      if (!active) {
        world.clock.advance(1);
        const current = await (await request("/api/workspace/pull")).json();
        assert.equal(
          (
            await request("/api/workspace/push", "POST", {
              state: current.state,
              files,
            })
          ).status,
          200,
        );
      }
      const surface = await graph();
      assert.equal(
        surface.probeLinks[0]?.targetId,
        active ? target : undefined,
      );
      const device = surface.nodes.find((n) => n.nodeId === target)!;
      const deviceDetail = (await (
        await request(`/api/nodes/${target}`)
      ).json()) as import("@enoki/core").NodeSurface;
      assert.deepEqual(deviceDetail.guardrail, guardrail);
      const addresses = (
        (await (
          await request(`/api/nodes/${initial.probeLinks[0]!.sourceId}`)
        ).json()) as import("@enoki/core").NodeSurface
      ).addresses;
      const shared = addresses.find((a) => a.address === bridge.address)!;
      assert.equal(shared.scope, "lan");
      assert.deepEqual(device.lanScopes, [shared.scopeKey]);
      assert.deepEqual(
        surface.lanScopes.map((s) => s.scopeKey),
        [shared.scopeKey],
      );
      assert.equal(
        addresses.find((a) => a.address === other.address)?.scope,
        "host",
      );
    }
    const historical = await graph(at + 1);
    assert.deepEqual(historical.lanScopes, initial.lanScopes);
    assert.equal(historical.probeLinks[0]?.targetId, target);
  });
});

void it("keeps recorded unknown counts when a late normal observation makes historical re-evaluation pass", async () => {
  const { initial, beforeSweep, backfill, sweepAt } =
    splitClientBackfillSamples();

  // The manual clock jumps across captured gaps. Exercise recorded expiry
  // separately from the grace applied to a stalled center.
  await (
    await createTestWorld({ now: initial.observedAt, leaseExpiryGraceMs: 0 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const { edgeToken } = await client.issueEdgeToken(initial.observerId);
    await client.ingest(edgeToken, initial);
    world.clock.advance(beforeSweep.observedAt - world.clock.now());
    await client.ingest(edgeToken, beforeSweep);
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const push = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "probes/fresh.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Fresh",
  source: "Bypass client",
  ttlSeconds: 10,
  evaluate(ctx) {
    return ctx.self.metric("sys.uptime_seconds") >= 0 ? ctx.up({ value: "fresh" }) : ctx.down({ value: "neg" });
  },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    // At the sweep, the last received reading is older than the probe TTL.
    world.clock.advance(sweepAt - world.clock.now());
    const beforeBackfill = await (
      await request(`/api/probes/fresh/result?at=${sweepAt}`)
    ).json();
    assert.equal(beforeBackfill.status, "evaluated");
    assert.equal(beforeBackfill.verdict.state, "unknown");
    const countsBefore = probeResultsCollectionSchema.parse(
      await (await request("/api/probe-results?include=availability")).json(),
    ).items[0]!.availability!.counts;
    assert.equal(countsBefore.unknown, 1);

    // Ten minutes later, the reading observed one second before the sweep arrives.
    world.clock.advance(600_000);
    await client.ingest(edgeToken, backfill);

    // Re-evaluating at sweepAt now passes, while the recorded sweep heartbeat remains unknown.
    const afterBackfill = await (
      await request(`/api/probes/fresh/result?at=${sweepAt}`)
    ).json();
    assert.equal(afterBackfill.status, "evaluated");
    assert.equal(afterBackfill.verdict.state, "up");
    assert.deepEqual(afterBackfill.verdict.reading, { value: "fresh" });

    const countsAfter = probeResultsCollectionSchema.parse(
      await (
        await request(`/api/probe-results?at=${sweepAt}&include=availability`)
      ).json(),
    ).items[0]!.availability!.counts;
    assert.equal(countsAfter.unknown, 1);
  });
});

void it("keeps workspace push dryRun=true free of database writes, write locks, and expired-metric deletion", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "enoki-workspace-dryrun-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const databasePath = join(dir, "center.db");

  const [sample] = readScenarioSamples("bypass-gateway", {
    observerId: "split",
    collectorId: "builtin:system",
  });
  assert.ok(sample);
  let now = sample.observedAt;
  const adminToken = "dryrun-admin";
  const center = await startCenter({
    adminToken,
    databasePath,
    port: 0,
    clock: { now: () => now },
    log() {},
  });
  try {
    const client = createScenarioClient({
      ...center,
      adminToken,
      clock: { now: () => now },
    });
    const { edgeToken } = await client.issueEdgeToken(sample.observerId);
    await client.ingest(edgeToken, sample);

    const request = centerRequest({ ...center, adminToken });
    const pull1 = await (await request("/api/workspace/pull")).json();
    const pushInitial = await request("/api/workspace/push", "POST", {
      state: pull1.state,
      files: {
        ...pull1.files,
        "probes/uptime-probe.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Uptime probe",
  source: "${sample.observerId}",
  ttlSeconds: 300,
  evaluate(ctx) { return ctx.self.metric("${uptime}") >= 0 ? ctx.up({ value: "v1" }) : ctx.down({ value: "neg" }); }
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(pushInitial.status, 200, await pushInitial.clone().text());

    // Advance past 365-day metric retention boundary without ingesting new samples.
    now = sample.observedAt + rawRetentionMs + 10_000;
    const reader = new DatabaseSync(databasePath, { readOnly: true });
    const beforeSamples = (
      reader.prepare("SELECT count(*) AS count FROM metric_samples").get() as {
        count: number;
      }
    ).count;
    const beforeRevisions = (
      reader.prepare("SELECT count(*) AS count FROM rule_revisions").get() as {
        count: number;
      }
    ).count;
    assert.ok(beforeSamples > 0);
    reader.close();

    const pull2 = await (await request("/api/workspace/pull")).json();
    const dryPush = await request("/api/workspace/push", "POST", {
      state: pull2.state,
      dryRun: true,
      files: {
        ...pull2.files,
        "probes/uptime-probe.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Uptime probe v2",
  source: "${sample.observerId}",
  ttlSeconds: 300,
  evaluate(ctx) { return ctx.up({ value: "v2" }); }
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(dryPush.status, 200, await dryPush.clone().text());

    const verifyReader = new DatabaseSync(databasePath, { readOnly: true });
    const afterSamples = (
      verifyReader
        .prepare("SELECT count(*) AS count FROM metric_samples")
        .get() as { count: number }
    ).count;
    const afterRevisions = (
      verifyReader
        .prepare("SELECT count(*) AS count FROM rule_revisions")
        .get() as { count: number }
    ).count;
    verifyReader.close();
    assert.equal(
      afterSamples,
      beforeSamples,
      "dryRun=true must not delete expired metric_samples rows",
    );
    assert.equal(afterRevisions, beforeRevisions);
  } finally {
    await center.close();
  }
});

void it("evaluates candidate probes and alerts during combined workspace push previews and handles node vs cross-node alert read relativity", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken: alphaToken } = await client.issueEdgeToken("alpha");
    const { edgeToken: betaToken } = await client.issueEdgeToken("beta");

    const t0 = world.clock.now();
    await client.ingest(alphaToken, {
      observerId: "alpha",
      collectorId: "builtin:system",
      collectorVersion: "1",
      envelopeId: "a-0",
      observedAt: t0,
      leaseMs: 60_000,
      output: {
        topology: { anchors: ["wg:alpha"] },
        attributes: { "sys.hostname": "alpha" },
        metrics: [{ key: "sys.load", kind: "gauge", unit: "count", value: 15 }],
      },
    });
    await client.ingest(betaToken, {
      observerId: "beta",
      collectorId: "builtin:system",
      collectorVersion: "1",
      envelopeId: "b-0",
      observedAt: t0,
      leaseMs: 60_000,
      output: {
        topology: { anchors: ["wg:beta"] },
        attributes: { "sys.hostname": "beta" },
        metrics: [
          { key: "sys.load", kind: "gauge", unit: "count", value: 15 },
          { key: "beta.only_pct", kind: "gauge", unit: "pct", value: 95 },
        ],
      },
    });

    assert.equal(
      (
        await request("/api/notification-sinks/ops-hook", "PUT", {
          kind: "webhook",
          url: "http://127.0.0.1:18088/hook",
        })
      ).status,
      200,
    );

    const pull = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const combinedFiles = {
      ...pull.files,
      "probes/beta-pct.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Beta Pct",
  source: "beta",
  ttlSeconds: 300,
  evaluate(ctx) {
    return (ctx.self.metric("beta.only_pct") ?? 0) >= 90
      ? ctx.down({ value: "high" })
      : ctx.up();
  }
} satisfies ProbeDefinition;`,
      "alerts/beta-critical.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Beta Critical",
  ttlSeconds: 300,
  evaluate(ctx) {
    if (ctx.self.title !== "beta") return ctx.notApplicable();
    return ctx.probe("beta-pct")?.state === "down"
      ? ctx.critical({ value: "beta high" })
      : ctx.ok();
  }
} satisfies AlertDefinition;`,
      "alerts/relativity-self.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Relativity Self",
  ttlSeconds: 300,
  evaluate(ctx) {
    // Self-read of a metric observed on beta is relative and must NOT warn on alpha.
    return ctx.self.metric("beta.only_pct") === undefined
      ? ctx.notApplicable()
      : ctx.ok();
  }
} satisfies AlertDefinition;`,
      "alerts/relativity-cross.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Relativity Cross",
  ttlSeconds: 300,
  evaluate(ctx) {
    // Explicit cross-node read of alpha for a metric unobserved on alpha MUST warn.
    return ctx.node("alpha").metric("beta.only_pct") === undefined
      ? ctx.notApplicable()
      : ctx.ok();
  }
} satisfies AlertDefinition;`,
      "lenses/critical-summary.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "stat",
  id: "critical-summary",
  title: "Critical Candidate Nodes",
  project(ctx) {
    const count = ctx.nodes().filter(
      (n) =>
        n.nodeIndicator === "critical" &&
        n.alerts().some((a) => a.alertId === "beta-critical"),
    ).length;
    const probeDown = ctx.probe("beta-pct")?.state === "down" ? 1 : 0;
    return ctx.stat({ value: count + ":" + probeDown });
  }
} satisfies LensDefinition;`,
      "notifications.ts": `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    const beta = ctx.node("beta");
    const hasProbe = ctx.probe("beta-pct")?.state === "down";
    const hasAlert =
      beta.nodeIndicator === "critical" &&
      beta.alerts().some(
        (a) => a.alertId === "beta-critical" && a.severity === "critical",
      );
    if (hasProbe && hasAlert) return { sinks: ["ops-hook"] };
    return ctx.suppress("missing-candidate-layers");
  }
} satisfies NotificationPolicyDefinition;`,
    };

    for (const dryRun of [true, false]) {
      const res = await request("/api/workspace/push", "POST", {
        state: pull.state,
        dryRun,
        ignoreWarnings: true,
        files: combinedFiles,
      });
      assert.equal(res.status, 200, await res.clone().text());
      const body = workspacePushResultSchema.parse(await res.json());

      const lensChange = body.changes.find(
        (c) => c.path === "lenses/critical-summary.ts",
      );
      const afterLens = lensPreviewSchema.parse(lensChange?.after);
      assert.equal(afterLens.scope, "global");
      if (
        afterLens.scope === "global" &&
        afterLens.outcome.status === "available" &&
        afterLens.outcome.block.kind === "stat"
      ) {
        assert.equal(afterLens.outcome.block.value, "1:1");
      } else {
        assert.fail(
          `Expected available global stat outcome, got ${JSON.stringify(afterLens)}`,
        );
      }

      const policyChange = body.changes.find(
        (c) => c.path === "notifications.ts",
      );
      assert.ok(
        policyChange &&
          policyChange.after !== null &&
          "decision" in policyChange.after,
      );
      assert.deepEqual(policyChange.after.decision, {
        kind: "route",
        sinks: ["ops-hook"],
      });

      assert.equal(
        body.warnings.some((w) => w.path === "alerts/relativity-self.ts"),
        false,
        "Relative self metric read observed on another node must not warn",
      );
      const crossWarnings = body.warnings.filter(
        (w) => w.path === "alerts/relativity-cross.ts",
      );
      assert.equal(crossWarnings.length, 1);
      assert.match(crossWarnings[0]!.message, /on 1 node/u);
      assert.match(crossWarnings[0]!.message, /beta\.only_pct/u);
    }
  });
});

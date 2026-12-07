import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import { startCenter, type CenterLogEvent } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import { checkResultsCollectionSchema } from "@enoki/core";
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

void it("logs timed check evaluations with safe success and failure codes", async () => {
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
          "checks/telemetry.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "${sourceMarker}", source: "Bypass client", ttlSeconds: 90,
  evaluate(ctx) {
    if (ctx.self.metric("sys.uptime_seconds") > ${metric(initial, uptime)}) throw new Error("${secret}");
    return ctx.up("${secret}");
  }
} satisfies CheckDefinition;`,
        },
      }),
    });
    assert.equal(push.status, 200, await push.clone().text());
    await send(changed);
    const failedAt = changed.observedAt;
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
    await archivedObserver(world)(sample);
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
    assert.match(String(sdk), /"Bypass client"/u);
    assert.match(String(sdk), /"sys.uptime_seconds"/u);
    const source = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Load", source: "Bypass client", ttlSeconds: 60,
  evaluate(ctx) {
    return ctx.self.metric("sys.uptime_seconds") >= 0 ? ctx.down("Uptime recorded") : ctx.up();
  }
} satisfies CheckDefinition;`;
    const invalid = {
      state,
      files: {
        ...files,
        "checks/load.ts": source,
        "checks/bad.ts": source.replace('ctx.down("Uptime recorded")', "42"),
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
          path: "checks/load.ts",
          before: null,
          after: { state: "down", detail: "Uptime recorded" },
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
        "checks/load.ts": source.replace(
          'ctx.down("Uptime recorded")',
          'ctx.degraded("Uptime recorded")',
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
    ) => `import type { CheckDefinition } from "@enoki/sdk";
export default { name: "Load", source: "Bypass client", ttlSeconds: 60, debounce: ${debounce},
  evaluate(ctx) { const load = ctx.self.metric("sys.uptime_seconds"); ${body} }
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
        `return load > ${base} ? ctx.down("Busy") : ctx.up();`,
        1,
      ),
      "checks/both.ts": source(
        `return load > ${base} ? ctx.degraded("Elevated") : ctx.up();`,
        2,
      ),
    };
    await push(original);
    const start = world.clock.now();
    world.clock.advance(1);
    const preview = await push({
      "checks/standard.ts": source(
        'return load >= 0 ? ctx.down("Busy") : ctx.up();',
        1,
      ),
      "checks/both.ts": source(
        `return load >= ${changed} ? ctx.down("Busy") : ctx.degraded("Elevated");`,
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
    await sample(first);
    await sample(second);
    const events = (await read("/api/timeline")).events.filter(
      (event: { kind: string; checkId?: string }) =>
        event.kind === "transitionEvent" && typeof event.checkId === "string",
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
    files["checks/uptime.ts"] =
      `import type { CheckDefinition } from "@enoki/sdk";
export default {name:"Uptime", source:"Bypass client", ttlSeconds:60, debounce:2,
 evaluate(ctx) { const uptime=ctx.self.metric("sys.uptime_seconds");
 return uptime > ${metric(initial, uptime)} && uptime < ${metric(recovery1, uptime)} ? ctx.down("In test window") : ctx.up(); }
} satisfies CheckDefinition;`;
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
    const transitions = async () =>
      (await (await request("/api/timeline")).json()).events.filter(
        (e: { kind: string; checkId?: string }) =>
          e.kind === "transitionEvent" && typeof e.checkId === "string",
      );
    assert.deepEqual(await transitions(), []);
    const bufferedView = checkResultsCollectionSchema.parse(
      await (
        await request(`/api/check-results?at=${buffered1.observedAt}`)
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
        transitionCause: "realityChange",
        before: { state: "down" },
        after: { state: "up" },
      },
      {
        observedAt: live.observedAt,
        transitionCause: "realityChange",
        before: { state: "up" },
        after: { state: "down" },
      },
    ]);
  });
});

void it("records an unknown heartbeat and transition when the sweep passes the reading TTL without uploads", async () => {
  const [sample] = uptimeSamples();
  assert.ok(sample);
  await (
    await createTestWorld({ now: sample.observedAt })
  ).run(async (world) => {
    await archivedObserver(world)(sample);
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    files["checks/fresh.ts"] =
      `import type { CheckDefinition } from "@enoki/sdk";
export default {name:"Fresh", source:"Bypass client", ttlSeconds:30,
 evaluate(ctx){ctx.self.metric("sys.uptime_seconds");return ctx.up();}
} satisfies CheckDefinition;`;
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    world.clock.advance(30_000);
    const fresh = checkResultsCollectionSchema.parse(
      await (await request("/api/check-results?include=availability")).json(),
    ).items[0]!;
    assert.ok(fresh.status === "evaluated");
    assert.equal(fresh.verdict.state, "up");
    const betweenSweeps = world.clock.advance(1);
    for (const query of ["", `?at=${betweenSweeps}`]) {
      const view = checkResultsCollectionSchema.parse(
        await (
          await request(
            `/api/check-results${query ? `${query}&` : "?"}include=availability`,
          )
        ).json(),
      );
      assert.equal(view.at, betweenSweeps);
      const viewItem = view.items[0]!;
      assert.ok(viewItem.status === "evaluated");
      assert.equal(viewItem.verdict.state, "unknown");
      assert.deepEqual(
        viewItem.availability?.counts,
        fresh.availability?.counts,
      );

      const single = await (
        await request(`/api/checks/fresh/result${query}`)
      ).json();
      assert.equal(single.at, betweenSweeps);
      assert.equal(single.status, "evaluated");
      assert.deepEqual(single.verdict, viewItem.verdict);

      const nodeDetail = await (
        await request(`/api/nodes/${fresh.sourceId}${query}`)
      ).json();
      assert.deepEqual(nodeDetail.checks[0].verdict, single.verdict);

      const brief = await (await request(`/api/brief${query}`)).json();
      assert.equal(brief.at, betweenSweeps);
      const briefNode = brief.nodes.find(
        (n: { nodeId: string }) => n.nodeId === fresh.sourceId,
      );
      assert.deepEqual(briefNode.checks[0].verdict, single.verdict);
    }
    const betweenTimeline = await (await request("/api/timeline")).json();
    assert.deepEqual(
      betweenTimeline.events.filter(
        (e: { kind: string; checkId?: string }) =>
          e.kind === "transitionEvent" && typeof e.checkId === "string",
      ),
      [],
    );
    assert.deepEqual(
      checkResultsCollectionSchema.parse(
        await (await request("/api/check-results?include=availability")).json(),
      ).items[0]?.availability?.counts,
      fresh.availability?.counts,
    );
    const expiredAt = world.clock.advance(29_999);
    const timeline = await (await request("/api/timeline")).json();
    assert.partialDeepStrictEqual(
      timeline.events.filter(
        (e: { kind: string; checkId?: string }) =>
          e.kind === "transitionEvent" && typeof e.checkId === "string",
      ),
      [
        {
          checkId: "fresh",
          observedAt: expiredAt,
          before: { state: "up" },
          after: { state: "unknown" },
        },
      ],
    );
    assert.equal(
      checkResultsCollectionSchema.parse(
        await (await request("/api/check-results?include=availability")).json(),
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
    files["checks/vip.ts"] = `import type { CheckDefinition } from "@enoki/sdk";
export default {name:"VIP",source:"Primary client",target:{address:"192.168.2.254",scope:"lan"},ttlSeconds:60,
 evaluate(ctx){return ctx.up(ctx.target?.id);}
} satisfies CheckDefinition;`;
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    for (const title of ["Primary router", "Bypass router"]) {
      if (title === "Bypass router") await scenario.advance();
      const graph = await (
        await request("/api/topology?include=status,checkLinks")
      ).json();
      const owner = graph.nodes.find(
        (n: { title: string }) => n.title === title,
      );
      assert.ok(owner);
      assert.partialDeepStrictEqual(graph.checkLinks, [
        { targetId: owner.nodeId, verdict: { detail: owner.nodeId } },
      ]);
    }
  });
});

void it("reattaches unscoped global and LAN checks to new owners while keeping the old black-box guardrail", async () => {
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
      await (await request("/api/topology?include=status,checkLinks")).json();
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
      files[`checks/${name}.ts`] =
        `import type {CheckDefinition} from "@enoki/sdk";
export default {name:"${name}",source:"${sourceId}",target:{address:"${address}"},ttlSeconds:90,evaluate(ctx){return ctx.down("Unavailable");}} satisfies CheckDefinition;`;
    }
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    const before = await graph();
    const blackbox = before.checkLinks.find(
      (l: { name: string }) => l.name === "global",
    ).targetId;
    const temporary = before.checkLinks.find(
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
      const target = after.checkLinks.find(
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
      assert.equal(owner.nodeIndicator, "healthy");
      assert.equal(ownerDetail.checks[0]?.status, "evaluated");
      if (ownerDetail.checks[0]?.status === "evaluated") {
        assert.equal(ownerDetail.checks[0].verdict.state, "down");
      }
      assert.equal(ownerDetail.guardrail, undefined);
    }
    assert.partialDeepStrictEqual(
      await (await request(`/api/nodes/${blackbox}`)).json(),
      { guardrail, onlineState: "unmanaged", checks: [] },
    );
    assert.equal((await request(`/api/nodes/${temporary}`)).status, 404);
  });
});

void it("replays a first-seen old attribute heartbeat once when only retained history can support the check", async () => {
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
      files[`checks/${name}.ts`] =
        `import type {CheckDefinition} from "@enoki/sdk";
export default {name:"${name}",source:"Bypass client",ttlSeconds:2_000_000,evaluate(ctx){${read};return ctx.at === "${new Date(late.observedAt).toISOString()}" ? ctx.down("Maintenance window") : ctx.up();}} satisfies CheckDefinition;`;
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
      checkResultsCollectionSchema.parse(
        await (
          await request(`/api/check-results?at=${end}&include=availability`)
        ).json(),
      ).items;
    const before = await history();
    for (const check of before)
      assert.equal(check.availability?.counts.down, 0);
    for (let i = 0; i < 2; i++) {
      await send(late);
      const after = await history();
      assert.partialDeepStrictEqual(after, [
        {
          checkId: "attribute",
          availability: {
            counts: { ...before[0]!.availability!.counts, down: 1 },
          },
        },
        {
          checkId: "gauge",
          availability: {
            counts: { ...before[1]!.availability!.counts, down: 1 },
          },
        },
      ]);
    }
  });
});

void it("rejects an unscoped check target that matches two of the source's broadcast domains", async () => {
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
    await archivedObserver(world)(sample);
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    files["checks/unscoped.ts"] =
      `import type {CheckDefinition} from "@enoki/sdk";
export default {name:"Unscoped",source:"router",target:{address:"192.168.10.250"},ttlSeconds:90,
 evaluate(ctx){return ctx.up();}} satisfies CheckDefinition;`;
    const rejected = await request("/api/workspace/push", "POST", {
      state,
      files,
    });
    assert.equal(rejected.status, 422, await rejected.clone().text());
    assert.match(
      (await rejected.json()).diagnostics[0].message,
      /Ambiguous check target address/u,
    );
  });
});

void it("validates check history queries after authentication", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    for (const [query, status, code] of [
      ["?node=unused", 400, "invalid_query"],
      ["?at=0&at=0", 400, "invalid_query"],
      ["?at=0.5", 400, "invalid_observation_time"],
      ["?at=0", 404, "check_not_found"],
    ] as const) {
      const path = `/api/checks/absent${query}`;
      const response = await request(path);
      assert.equal(response.status, status, path);
      assert.deepEqual(await response.json(), { code });
    }
    const unauthorized = await fetch(
      new URL("/api/checks/absent?typo=1", world.url),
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
      await archivedObserver(world)(sample);
      const request = centerRequest(world);
      const graph = async (at?: number) =>
        await (
          await request(
            at === undefined
              ? "/api/topology?include=status,checkLinks"
              : `/api/topology?at=${at}&include=status,checkLinks`,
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
      const path = "checks/appliance.ts";
      const source = `import type {CheckDefinition} from "@enoki/sdk";
export default {name:"Appliance",source:"hypervisor",target:{address:"172.18.0.24"},ttlSeconds:90,evaluate(ctx){return ctx.up();}} satisfies CheckDefinition;`;
      const push = await request("/api/workspace/push", "POST", {
        state,
        files: { ...files, [path]: source },
      });
      assert.equal(push.status, 200, await push.clone().text());
      const shared = await graph();
      const sharedAddr = await hostAddress();
      assert.equal(sharedAddr?.scope, "lan");
      const target = shared.checkLinks[0].targetId;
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
      assert.equal((await graph()).checkLinks[0].targetId, target);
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
      assert.equal(retained.checkLinks.length, 0);
      assert.equal((await hostAddress())?.scope, "lan");
      assert.equal((await hostAddress(sample.observedAt))?.scope, "host");
      assert.equal((await hostAddress(gap))?.scope, "host");
    });
  }
});

void it("keeps a bound check and its guardrail on the surviving bridge when a LAN representative expires", async () => {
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
        await request(`/api/topology?at=${time}&include=status,checkLinks`)
      ).json()) as import("@enoki/core").TopologyWithStatusAndCheckLinks;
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
      'import type { CheckDefinition } from "@enoki/sdk"; export default {name:"Appliance",source:"hypervisor",target:{address:"10.8.10.24"},ttlSeconds:90,evaluate(ctx){return ctx.up();}} satisfies CheckDefinition;';
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files: { ...files, "checks/appliance.ts": source },
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    const initial = await graph();
    const target = initial.checkLinks[0]!.targetId;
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
        surface.checkLinks[0]?.targetId,
        active ? target : undefined,
      );
      const device = surface.nodes.find((n) => n.nodeId === target)!;
      const deviceDetail = (await (
        await request(`/api/nodes/${target}`)
      ).json()) as import("@enoki/core").NodeSurface;
      assert.deepEqual(deviceDetail.guardrail, guardrail);
      const addresses = (
        (await (
          await request(`/api/nodes/${initial.checkLinks[0]!.sourceId}`)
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
    assert.equal(historical.checkLinks[0]?.targetId, target);
  });
});

void it("keeps recorded unknown counts when a late normal observation makes historical re-evaluation pass", async () => {
  const { initial, beforeSweep, backfill, sweepAt } =
    splitClientBackfillSamples();

  await (
    await createTestWorld({ now: initial.observedAt })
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
        "checks/fresh.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Fresh",
  source: "Bypass client",
  ttlSeconds: 10,
  evaluate(ctx) {
    return ctx.self.metric("sys.uptime_seconds") >= 0 ? ctx.up("fresh") : ctx.down("neg");
  },
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    // At the sweep, the last received reading is older than the check TTL.
    world.clock.advance(sweepAt - world.clock.now());
    const beforeBackfill = await (
      await request(`/api/checks/fresh/result?at=${sweepAt}`)
    ).json();
    assert.equal(beforeBackfill.status, "evaluated");
    assert.equal(beforeBackfill.verdict.state, "unknown");
    const countsBefore = checkResultsCollectionSchema.parse(
      await (await request("/api/check-results?include=availability")).json(),
    ).items[0]!.availability!.counts;
    assert.equal(countsBefore.unknown, 1);

    // Ten minutes later, the reading observed one second before the sweep arrives.
    world.clock.advance(600_000);
    await client.ingest(edgeToken, backfill);

    // Re-evaluating at sweepAt now passes, while the recorded sweep heartbeat remains unknown.
    const afterBackfill = await (
      await request(`/api/checks/fresh/result?at=${sweepAt}`)
    ).json();
    assert.equal(afterBackfill.status, "evaluated");
    assert.equal(afterBackfill.verdict.state, "up");
    assert.equal(afterBackfill.verdict.detail, "fresh");

    const countsAfter = checkResultsCollectionSchema.parse(
      await (
        await request(`/api/check-results?at=${sweepAt}&include=availability`)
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
        "checks/uptime-check.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Uptime check",
  source: "${sample.observerId}",
  ttlSeconds: 300,
  evaluate(ctx) { return ctx.self.metric("${uptime}") >= 0 ? ctx.up("v1") : ctx.down("neg"); }
} satisfies CheckDefinition;`,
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
        "checks/uptime-check.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Uptime check v2",
  source: "${sample.observerId}",
  ttlSeconds: 300,
  evaluate(ctx) { return ctx.up("v2"); }
} satisfies CheckDefinition;`,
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

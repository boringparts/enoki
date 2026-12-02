import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  readScenarioSamples,
  loadNetworkScenario,
} from "@enoki/test-scenarios";

import { archivedObserver, centerRequest, metric } from "./center.ts";

void it("reads distinct global and fleet surfaces at a single observation time", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    for (const resource of ["global", "nodes"]) {
      const path = `/api/${resource}`;
      const replay = await request(`${path}?at=0`);
      assert.equal(replay.status, 200);
      const surface = await replay.json();
      assert.equal(surface.at, 0);
      assert.deepEqual(surface.nodes, []);
      if (resource === "global") assert.deepEqual(surface.blocks, []);
      else assert.equal("blocks" in surface, false);
      for (const query of ["time=0", "at=0&at=0"]) {
        const url = `${path}?${query}`;
        assert.equal((await fetch(new URL(url, world.url))).status, 401);
        const invalid = await request(url);
        assert.equal(invalid.status, 400, url);
        assert.deepEqual(await invalid.json(), { code: "invalid_query" });
      }
      const invalidTime = await request(`${path}?at=now`);
      assert.equal(invalidTime.status, 400);
      assert.deepEqual(await invalidTime.json(), {
        code: "invalid_observation_time",
      });
    }
  });
});

void it("previews a node lens across the live fleet before its blocks appear on every surface", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const send = archivedObserver(world);
    for (const observerId of ["dns", "router"]) {
      const [system] = readScenarioSamples("hybrid-home", {
        observerId,
        collectorId: "builtin:system",
      });
      assert.ok(system);
      await send(system);
    }
    const [routerNetwork] = readScenarioSamples("hybrid-home", {
      observerId: "router",
      collectorId: "builtin:network",
    });
    assert.ok(routerNetwork);
    await send(routerNetwork);
    const probe = readScenarioSamples("hybrid-home", {
      observerId: "router",
      collectorId: "home-probes",
    }).find((s) => s.output.attributes?.["probe.switch_http_status"] === 200);
    assert.ok(probe);
    await send(probe);
    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const request = (path: string, body?: unknown) =>
      fetch(new URL(path, world.url), {
        headers,
        ...(body === undefined
          ? {}
          : { method: "POST", body: JSON.stringify(body) }),
      });
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const path = "lenses/limit.ts";
    const source = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  project(ctx) {
    const limit = ctx.self.attr("probe.switch_http_status");
    return limit === undefined ? [] : [ctx.stat({ id: "limit", title: "Limit", value: String(limit) })];
  }
} satisfies LensDefinition;`;
    const draft = { state, files: { ...files, [path]: source } };
    const preview = await request("/api/workspace/push", {
      ...draft,
      dryRun: true,
    });
    assert.equal(preview.status, 200, await preview.clone().text());
    const changes = (await preview.json()).changes;
    assert.partialDeepStrictEqual(changes, [
      {
        path,
        before: null,
        after: {
          scope: "node",
          nodes: [
            { title: "dns", blocks: [] },
            { title: "router", blocks: [{ title: "Limit", value: "200" }] },
          ],
        },
      },
    ]);
    const fleet = await (await request("/api/nodes")).json();
    assert.equal(
      fleet.nodes[0].blocks.some(
        ({ title }: { title: string }) => title === "Limit",
      ),
      false,
    );
    const published = await request("/api/workspace/push", draft);
    assert.equal(published.status, 200, await published.clone().text());
    assert.deepEqual((await published.json()).changes, changes);
    const routerId = fleet.nodes.find(
      ({ title }: { title: string }) => title === "router",
    ).nodeId;
    const router = await (await request(`/api/nodes/${routerId}`)).json();
    const topology = await (await request("/api/topology")).json();
    const projected = topology.nodes.find(
      ({ nodeId }: { nodeId: string }) => nodeId === routerId,
    );
    assert.deepEqual(projected.blocks, router.blocks);
    assert.partialDeepStrictEqual(router.blocks, [
      { title: "Limit", value: "200", stale: false },
    ]);
  });
});

void it("hydrates global series, hides consumed fallback metrics and replays stale inputs with current lens code", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const [, first, last] = readScenarioSamples("bypass-gateway", {
      observerId: "split",
      collectorId: "builtin:system",
    });
    assert.ok(first && last);
    const send = archivedObserver(world);
    await send(
      readScenarioSamples("bypass-gateway", {
        observerId: "split",
        collectorId: "builtin:network",
      })[0]!,
    );
    await send(first);
    await send(last);
    const start = first.observedAt;
    const key = "sys.uptime_seconds";
    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const request = (path: string, body?: unknown) =>
      fetch(new URL(path, world.url), {
        headers,
        ...(body === undefined
          ? {}
          : { method: "POST", body: JSON.stringify(body) }),
      });
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const path = "lenses/overview.ts";
    const source = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  project(ctx) {
    const value = ctx.nodes().find(n=>n.title==="Bypass client")?.metric("sys.uptime_seconds");
    if (value === undefined) return [];
    return [
      ctx.meter({ id: "limit", title: "Limit", current: value, max: 0 }),
      ctx.series({ id: "load", title: "Load history", unit: "count", lines: [
        { label: "Working", node: "Bypass client", metricKey: "sys.uptime_seconds" },
      ] }),
      ctx.table({ id: "load-table", title: "Load detail", columns: [{ key: "load", label: "Load" }], rows: [{ load: value }] }),
    ];
  }
} satisfies LensDefinition;`;
    const push = (file: string, options: object = {}) =>
      request("/api/workspace/push", {
        state,
        files: { ...files, [path]: file },
        ...options,
      });
    const typo = await push(
      source.replace(
        'metric("sys.uptime_seconds")',
        'metric("sys.uptime_secondss")',
      ),
      { dryRun: true },
    );
    assert.equal(typo.status, 422);
    assert.match(
      (await typo.json()).diagnostics[0].message,
      /Closest keys: sys\.uptime_seconds/u,
    );
    const unknownNode = await push(
      source.replace('node: "Bypass client"', 'node: "Other" as never'),
      { dryRun: true },
    );
    assert.equal(unknownNode.status, 422);
    assert.match(
      (await unknownNode.json()).diagnostics[0].message,
      /Unknown or ambiguous node reference/u,
    );
    const badMeter = await push(source.replace("max: 0", "max: NaN"));
    assert.equal(badMeter.status, 422);
    assert.equal((await badMeter.json()).code, "preview_failed");
    const preview = await push(source, { dryRun: true });
    assert.equal(preview.status, 200, await preview.clone().text());
    const change = (await preview.json()).changes[0].after;
    assert.partialDeepStrictEqual(change, {
      scope: "global",
      blocks: [
        { kind: "meter", ratio: 0, current: metric(last, key), stale: false },
        {
          kind: "series",
          lines: [{ label: "Working", metricKey: "sys.uptime_seconds" }],
        },
        { kind: "table", rows: [{ load: metric(last, key) }] },
      ],
    });
    assert.equal("points" in change.blocks[1].lines[0], false);
    assert.equal((await push(source)).status, 200);
    const surface = await (await request("/api/global")).json();
    assert.deepEqual(surface.blocks, change.blocks);
    assert.deepEqual(surface.series[0].lines[0].points, [
      [start, metric(first, key)],
      [last.observedAt, metric(last, key)],
    ]);
    const fallback = surface.fallbackMetrics.flatMap(
      (group: { series: { title: string }[] }) =>
        group.series.map((s) => s.title),
    );
    assert.ok(!fallback.includes(key));
    assert.ok(fallback.includes("sys.cpu_count"));
    world.clock.advance(300_001);
    const current = await (await request("/api/global")).json();
    assert.partialDeepStrictEqual(current.blocks[0], {
      current: metric(last, key),
      stale: true,
      blockId: surface.blocks[0].blockId,
    });
    const past = await (await request(`/api/global?at=${start}`)).json();
    assert.partialDeepStrictEqual(past.blocks[0], {
      current: metric(first, key),
      stale: false,
      blockId: surface.blocks[0].blockId,
    });
    const timeline = await (await request("/api/timeline")).json();
    assert.equal(
      timeline.events.some(
        ({ kind }: { kind: string }) => kind === "transitionEvent",
      ),
      false,
    );
  });
});

void it("drops retired lines from published lenses while preserving historical charts", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const send = archivedObserver(world);
    const [first, second] = ["router", "nas"].map(
      (observerId) =>
        readScenarioSamples("all-in-one", {
          observerId,
          collectorId: "builtin:system",
        })[0],
    );
    assert.ok(first && second);
    await send(first);
    await send(second);
    const request = (path: string, body?: object) =>
      fetch(new URL(path, world.url), {
        headers: {
          Authorization: `Bearer ${world.adminToken}`,
          "Content-Type": "application/json",
        },
        ...(body === undefined
          ? {}
          : { method: "POST", body: JSON.stringify(body) }),
      });
    const { nodes } = await (await request("/api/nodes")).json();
    const guest = nodes.find(
      (node: { title: string }) => node.title === "Virtual NAS",
    );
    const router = nodes.find(
      (node: { title: string }) => node.title === "Virtual router",
    );
    assert.ok(guest);
    assert.ok(router);
    const { files, state } = await (
      await request("/api/workspace/pull")
    ).json();
    const source = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  project(ctx) {
    const guest = {label: "Guest", node: "${guest.nodeId}", metricKey: "sys.uptime_seconds"} as const;
    const router = {label: "Router", node: "${router.nodeId}", metricKey: "sys.uptime_seconds"} as const;
    return [
      ctx.series({ id: "uptime", title: "Uptime", unit: "s", lines: [guest] }),
      ctx.series({ id: "mixed", title: "Mixed", unit: "s", lines: [guest, router] }),
    ];
  }
} satisfies LensDefinition;`;
    const pushed = await request("/api/workspace/push", {
      state,
      files: { ...files, "lenses/uptime.ts": source },
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    const before = world.clock.now();
    world.clock.advance(1);
    assert.equal((await request(`/api${guest.href}/retire`, {})).status, 200);
    const past = await (await request(`/api/global?at=${before}`)).json();
    const current = await (await request("/api/global")).json();
    assert.partialDeepStrictEqual(past.series, [
      {
        title: "Uptime",
        lines: [
          {
            nodeId: guest.nodeId,
            points: [[second.observedAt, metric(second, "sys.uptime_seconds")]],
          },
        ],
      },
      {
        title: "Mixed",
        lines: [{ nodeId: guest.nodeId }, { nodeId: router.nodeId }],
      },
    ]);
    assert.deepEqual(
      current.series.map((series: { title: string }) => series.title),
      ["Mixed"],
    );
    assert.deepEqual(
      current.series[0].lines.map((line: { nodeId: string }) => line.nodeId),
      [router.nodeId],
    );
  });
});

void it("ships editable default lenses and keeps a deleted default disabled after restart", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const scenario = await loadNetworkScenario(world, "all-in-one");
    await scenario.advance();
    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const pull = async () =>
      (
        await fetch(new URL("/api/workspace/pull", world.url), { headers })
      ).json();
    const fleet = async () =>
      (await fetch(new URL("/api/nodes", world.url), { headers })).json();
    const { files, state } = await pull();
    assert.match(files["lenses/system.ts"], /satisfies LensDefinition/u);
    assert.match(files["lenses/network.ts"], /ctx\.table/u);
    assert.match(files["lenses/billing.ts"], /monthlyResetDayAttr/u);
    const first = (await fleet()).nodes.find(
      (n: { title: string }) => n.title === "Virtual NAS",
    );
    const latest = readScenarioSamples(
      "all-in-one",
      { observerId: "nas", collectorId: "builtin:system" },
      scenario.startAt,
    )
      .filter((s) => s.observedAt <= world.clock.now())
      .at(-1);
    assert.ok(latest);
    assert.partialDeepStrictEqual(first.blocks, [
      { kind: "table", title: "网卡吞吐" },
      {
        kind: "meter",
        title: "根分区",
        current: metric(latest, "sys.disk_used_bytes"),
        max: metric(latest, "sys.disk_total_bytes"),
      },
      {
        kind: "meter",
        title: "内存",
        current:
          metric(latest, "sys.mem_total_bytes") -
          metric(latest, "sys.mem_avail_bytes"),
        max: metric(latest, "sys.mem_total_bytes"),
      },
      {
        kind: "stat",
        title: "负载",
        value: metric(latest, "sys.load_1m").toFixed(2),
      },
    ]);
    delete files["lenses/system.ts"];
    const deleted = await fetch(new URL("/api/workspace/push", world.url), {
      method: "POST",
      headers,
      body: JSON.stringify({ state, files }),
    });
    assert.equal(deleted.status, 200, await deleted.clone().text());
    await world.restart();
    assert.equal((await pull()).files["lenses/system.ts"], undefined);
    const restarted = (await fleet()).nodes.find(
      (n: { nodeId: string }) => n.nodeId === first.nodeId,
    );
    assert.equal(restarted.nodeId, first.nodeId);
    assert.deepEqual(
      restarted.blocks.map(({ title }: { title: string }) => title),
      ["网卡吞吐"],
    );
  });
});

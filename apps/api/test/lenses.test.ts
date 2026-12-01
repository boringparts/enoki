import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  createScenarioClient,
  loadNetworkScenario,
} from "@enoki/test-scenarios";

void it("previews a node lens across the live fleet before its blocks appear on every surface", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const scenario = createScenarioClient(world);
    for (const [observerId, attributes] of [
      ["cloud", { "sys.name": "Cloud", "billing.limit": 40 }],
      ["home", { "sys.name": "Home" }],
    ] as const) {
      const { edgeToken } = await scenario.issueEdgeToken(observerId);
      await scenario.ingest(edgeToken, {
        observerId,
        envelopeId: "first",
        collectorId: "builtin:system",
        collectorVersion: "v1",
        leaseMs: 600_000,
        output: {
          topology: { anchors: [`machine:${observerId}`] },
          attributes,
        },
      });
    }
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
    const limit = ctx.self.attr("billing.limit");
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
            { title: "Cloud", blocks: [{ title: "Limit", value: "40" }] },
            { title: "Home", blocks: [] },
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
    const cloudId = fleet.nodes.find(
      ({ title }: { title: string }) => title === "Cloud",
    ).nodeId;
    const cloud = await (await request(`/api/nodes/${cloudId}`)).json();
    const topology = await (await request("/api/topology")).json();
    const projected = topology.nodes.find(
      ({ nodeId }: { nodeId: string }) => nodeId === cloudId,
    );
    assert.deepEqual(projected.blocks, cloud.blocks);
    assert.partialDeepStrictEqual(cloud.blocks, [
      { title: "Limit", value: "40", stale: false },
    ]);
  });
});

void it("hydrates global series, hides consumed fallback metrics and replays stale inputs with current lens code", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const scenario = createScenarioClient(world);
    const { edgeToken } = await scenario.issueEdgeToken("box");
    const start = world.clock.now();
    for (const [offset, load] of [
      [0, 12],
      [60_000, 15],
    ] as const) {
      world.clock.advance(offset);
      await scenario.ingest(edgeToken, {
        observerId: "box",
        envelopeId: String(offset),
        collectorId: "builtin:system",
        collectorVersion: "v1",
        leaseMs: 600_000,
        output: {
          topology: { anchors: ["machine:box"] },
          attributes: { "sys.name": "Box" },
          metrics: [
            { key: "app.load", kind: "gauge", unit: "count", value: load },
            { key: "app.queue", kind: "gauge", unit: "count", value: 3 },
          ],
        },
      });
    }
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
    const value = ctx.nodes()[0]?.metric("app.load");
    if (value === undefined) return [];
    return [
      ctx.meter({ id: "limit", title: "Limit", current: value, max: 0 }),
      ctx.series({ id: "load", title: "Load history", unit: "count", lines: [
        { label: "Working", node: "Box", metricKey: "app.load" },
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
      source.replace('metric("app.load")', 'metric("app.loadd")'),
      { dryRun: true },
    );
    assert.equal(typo.status, 422);
    assert.match(
      (await typo.json()).diagnostics[0].message,
      /Closest keys: app\.load/u,
    );
    const unknownNode = await push(
      source.replace('node: "Box"', 'node: "Other" as never'),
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
        { kind: "meter", ratio: 0, current: 15, stale: false },
        {
          kind: "series",
          lines: [{ label: "Working", metricKey: "app.load" }],
        },
        { kind: "table", rows: [{ load: 15 }] },
      ],
    });
    assert.equal("points" in change.blocks[1].lines[0], false);
    assert.equal((await push(source)).status, 200);
    const surface = await (await request("/api/global")).json();
    assert.deepEqual(surface.blocks, change.blocks);
    assert.deepEqual(surface.series[0].lines[0].points, [
      [start, 12],
      [start + 60_000, 15],
    ]);
    assert.deepEqual(
      surface.fallbackMetrics.flatMap(
        (group: { series: Array<{ title: string }> }) =>
          group.series.map(({ title }) => title),
      ),
      ["app.queue"],
    );

    world.clock.advance(300_001);
    const current = await (await request("/api/global")).json();
    assert.partialDeepStrictEqual(current.blocks[0], {
      current: 15,
      stale: true,
      blockId: surface.blocks[0].blockId,
    });
    const past = await (await request(`/api/global?at=${start}`)).json();
    assert.partialDeepStrictEqual(past.blocks[0], {
      current: 12,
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
    const scenario = await loadNetworkScenario(world, "standard-home");
    await scenario.ingest({
      observerId: "home-router",
      envelopeId: "ups-battery",
      collectorId: "fixture:battery",
      collectorVersion: "fixture-v1",
      output: {
        metrics: [
          { key: "battery.charge_pct", kind: "gauge", unit: "pct", value: 90 },
        ],
      },
    });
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
    const phone = nodes.find(
      (node: { title: string }) => node.title === "Roaming phone",
    );
    const router = nodes.find(
      (node: { title: string }) => node.title === "Home router",
    );
    assert.ok(phone);
    assert.ok(router);
    const { files, state } = await (
      await request("/api/workspace/pull")
    ).json();
    const source = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  project(ctx) {
    const phone = {label: "Phone", node: "${phone.nodeId}", metricKey: "battery.charge_pct"} as const;
    const router = {label: "Router", node: "${router.nodeId}", metricKey: "battery.charge_pct"} as const;
    return [
      ctx.series({ id: "battery", title: "Battery", unit: "pct", lines: [phone] }),
      ctx.series({ id: "mixed", title: "Mixed", unit: "pct", lines: [phone, router] }),
    ];
  }
} satisfies LensDefinition;`;
    const pushed = await request("/api/workspace/push", {
      state,
      files: { ...files, "lenses/battery.ts": source },
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    const before = world.clock.now();
    world.clock.advance(1);
    assert.equal((await request(`/api${phone.href}/retire`, {})).status, 200);
    const past = await (await request(`/api/global?at=${before}`)).json();
    const current = await (await request("/api/global")).json();
    assert.partialDeepStrictEqual(past.series, [
      {
        title: "Battery",
        lines: [{ nodeId: phone.nodeId, points: [[before, 75]] }],
      },
      {
        title: "Mixed",
        lines: [{ nodeId: phone.nodeId }, { nodeId: router.nodeId }],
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
    const scenario = createScenarioClient(world);
    const { edgeToken } = await scenario.issueEdgeToken("vps");
    for (const offset of [0, 60_000]) {
      world.clock.advance(offset);
      await scenario.ingest(edgeToken, {
        observerId: "vps",
        envelopeId: String(offset),
        collectorId: "builtin:system",
        collectorVersion: "v1",
        leaseMs: 600_000,
        output: {
          topology: { anchors: ["machine:vps"] },
          attributes: {
            "sys.name": "VPS",
            "billing.reset_day": 1,
            "billing.quota_bytes": 1000,
            "billing.expires_at": "2025-01-04T00:00:00Z",
            "billing.traffic_interface": "eth0",
          },
          metrics: [
            {
              key: "sys.disk_total_bytes",
              kind: "gauge",
              unit: "bytes",
              value: 500,
            },
            {
              key: "sys.disk_used_bytes",
              kind: "gauge",
              unit: "bytes",
              value: 300,
            },
            {
              key: "sys.disk_avail_bytes",
              kind: "gauge",
              unit: "bytes",
              value: 150,
            },
            {
              key: "sys.mem_total_bytes",
              kind: "gauge",
              unit: "bytes",
              value: 600,
            },
            {
              key: "sys.mem_avail_bytes",
              kind: "gauge",
              unit: "bytes",
              value: 400,
            },
            { key: "sys.load_1m", kind: "gauge", unit: "count", value: 0.42 },
            {
              key: "sys.uptime_seconds",
              kind: "gauge",
              unit: "s",
              value: 7_200,
            },
            {
              key: "net.eth0.rx_bytes",
              kind: "counter",
              unit: "bytes",
              value: offset === 0 ? 100 : 220,
            },
            {
              key: "net.eth0.tx_bytes",
              kind: "counter",
              unit: "bytes",
              value: offset === 0 ? 10 : 70,
            },
            {
              key: "net.eth1.rx_bytes",
              kind: "counter",
              unit: "bytes",
              value: offset === 0 ? 50 : 80,
            },
            {
              key: "net.eth1.tx_bytes",
              kind: "counter",
              unit: "bytes",
              value: offset === 0 ? 0 : 0,
            },
          ],
        },
      });
    }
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
    const first = (await fleet()).nodes[0];
    assert.partialDeepStrictEqual(first.blocks, [
      { kind: "meter", title: "月度流量", current: 180, max: 1000 },
      { kind: "stat", title: "实例到期", value: "3 天" },
      {
        kind: "table",
        title: "网卡吞吐",
        rows: [
          { device: "eth0", rx: 16, tx: 8 },
          { device: "eth1", rx: 4, tx: 0 },
        ],
      },
      {
        kind: "meter",
        title: "根分区",
        current: 300,
        max: 500,
        displayCurrent: "300 B 已用 · 150 B 可用",
      },
      { kind: "meter", title: "内存", current: 200, max: 600 },
      { kind: "stat", title: "负载", value: "0.42" },
      { kind: "stat", title: "运行时长", value: "2 小时" },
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
    const restarted = (await fleet()).nodes[0];
    assert.equal(restarted.nodeId, first.nodeId);
    assert.deepEqual(
      restarted.blocks.map(({ title }: { title: string }) => title),
      ["月度流量", "实例到期", "网卡吞吐"],
    );
  });
});

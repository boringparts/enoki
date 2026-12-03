import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import { startCenter } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import {
  lensCatalogResponseSchema,
  lensDefinitionResponseSchema,
  lensResultResponseSchema,
} from "@enoki/core";
import {
  readScenarioSamples,
  loadNetworkScenario,
} from "@enoki/test-scenarios";

import { archivedObserver, centerRequest, metric } from "./center.ts";

const v1DefaultHashes = {
  "lenses/system.ts":
    "485621e6ca967f0f7540c2c3a60e385687241818552be9f55b6819b2d4fa364e",
  "lenses/network.ts":
    "cdebf737d2208f53f88716dc58fd353acaeded6d8e9067bf74cb4d6639258b91",
  "lenses/billing.ts":
    "d9febb6454fb99590c0a0e7f3cd1a76ff382764ea58a3a15d612b4b05af7379a",
} as const;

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
  kind: "stat",
  id: "limit",
  title: "Limit",
  project(ctx) {
    const limit = ctx.self.attr("probe.switch_http_status");
    return limit === undefined ? ctx.notApplicable() : ctx.stat({ value: String(limit) });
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
            { title: "dns", outcome: { status: "not_applicable" } },
            {
              title: "router",
              outcome: {
                status: "available",
                block: { title: "Limit", value: "200" },
              },
            },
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
      { lensId: "limit", title: "Limit", value: "200", stale: false },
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
    const limitPath = "lenses/overview-limit.ts";
    const loadPath = "lenses/overview-load.ts";
    const tablePath = "lenses/overview-table.ts";
    const limitSource = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "meter",
  id: "limit",
  title: "Limit",
  project(ctx) {
    const value = ctx.nodes().find(n=>n.title==="Bypass client")?.metric("sys.uptime_seconds");
    if (value === undefined) return ctx.insufficient();
    return ctx.meter({ current: value, max: 0 });
  }
} satisfies LensDefinition;`;
    const loadSource = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  id: "load",
  title: "Load history",
  project(ctx) {
    const value = ctx.nodes().find(n=>n.title==="Bypass client")?.metric("sys.uptime_seconds");
    if (value === undefined) return ctx.insufficient();
    return ctx.series({
      unit: "count",
      lines: [{ label: "Working", node: "Bypass client", metricKey: "sys.uptime_seconds" }],
    });
  }
} satisfies LensDefinition;`;
    const tableSource = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "table",
  id: "load-table",
  title: "Load detail",
  project(ctx) {
    const value = ctx.nodes().find(n=>n.title==="Bypass client")?.metric("sys.uptime_seconds");
    if (value === undefined) return ctx.insufficient();
    return ctx.table({ columns: [{ key: "load", label: "Load" }], rows: [{ load: value }] });
  }
} satisfies LensDefinition;`;
    const push = (
      updates: Record<string, string>,
      options: object = {},
      baseState = state,
      baseFiles = files,
    ) =>
      request("/api/workspace/push", {
        state: baseState,
        files: { ...baseFiles, ...updates },
        ...options,
      });
    const typo = await push(
      {
        [limitPath]: limitSource.replace(
          'metric("sys.uptime_seconds")',
          'metric("sys.uptime_secondss")',
        ),
      },
      { dryRun: true },
    );
    assert.equal(typo.status, 422);
    assert.match(
      (await typo.json()).diagnostics[0].message,
      /Closest keys: sys\.uptime_seconds/u,
    );
    const unknownNode = await push(
      {
        [loadPath]: loadSource.replace(
          'node: "Bypass client"',
          'node: "Other" as never',
        ),
      },
      { dryRun: true },
    );
    assert.equal(unknownNode.status, 422);
    assert.match(
      (await unknownNode.json()).diagnostics[0].message,
      /Unknown or ambiguous node reference/u,
    );
    const badMeter = await push({
      [limitPath]: limitSource.replace("max: 0", "max: NaN"),
    });
    assert.equal(badMeter.status, 422);
    assert.equal((await badMeter.json()).code, "preview_failed");
    const preview = await push(
      {
        [limitPath]: limitSource,
        [loadPath]: loadSource,
        [tablePath]: tableSource,
      },
      { dryRun: true },
    );
    assert.equal(preview.status, 200, await preview.clone().text());
    const previewChanges = (await preview.json()).changes;
    assert.partialDeepStrictEqual(
      previewChanges.map((c: { after: unknown }) => c.after),
      [
        {
          scope: "global",
          outcome: {
            status: "available",
            block: {
              kind: "meter",
              ratio: 0,
              current: metric(last, key),
              stale: false,
            },
          },
        },
        {
          scope: "global",
          outcome: {
            status: "available",
            block: {
              kind: "series",
              lines: [{ label: "Working", metricKey: "sys.uptime_seconds" }],
            },
          },
        },
        {
          scope: "global",
          outcome: {
            status: "available",
            block: { kind: "table", rows: [{ load: metric(last, key) }] },
          },
        },
      ],
    );
    assert.equal(
      "points" in previewChanges[1].after.outcome.block.lines[0],
      false,
    );
    assert.equal(
      (
        await push({
          [limitPath]: limitSource,
          [loadPath]: loadSource,
          [tablePath]: tableSource,
        })
      ).status,
      200,
    );
    const surface = await (await request("/api/global")).json();
    assert.deepEqual(
      surface.blocks,
      previewChanges.map(
        (c: { after: { outcome: { block: unknown } } }) =>
          c.after.outcome.block,
      ),
    );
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

    // Editing a lens title keeps its blockId and replays old readings under the new title.
    const nextPull = await (await request("/api/workspace/pull")).json();
    const renamedSource = limitSource.replace(
      'title: "Limit"',
      'title: "Uptime limit"',
    );
    const renamed = await push(
      { [limitPath]: renamedSource },
      {},
      nextPull.state,
      nextPull.files,
    );
    assert.equal(renamed.status, 200, await renamed.clone().text());
    const replayedRenamed = await (
      await request(`/api/global?at=${start}`)
    ).json();
    assert.partialDeepStrictEqual(replayedRenamed.blocks[0], {
      lensId: "overview-limit",
      blockId: surface.blocks[0].blockId,
      title: "Uptime limit",
      current: metric(first, key),
      stale: false,
    });
    const singleReplay = lensResultResponseSchema.parse(
      await (
        await request(`/api/lenses/overview-limit/result?at=${start}`)
      ).json(),
    );
    assert.equal(singleReplay.versionScope, "current");
    assert.equal(singleReplay.item.status, "available");
    assert.equal(singleReplay.item.title, "Uptime limit");
    assert.equal(singleReplay.item.blockId, surface.blocks[0].blockId);
    if (singleReplay.item.block.kind === "meter") {
      assert.equal(singleReplay.item.block.current, metric(first, key));
    }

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
    const uptimeSource = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  id: "uptime",
  title: "Uptime",
  project(ctx) {
    const guest = {label: "Guest", node: "${guest.nodeId}", metricKey: "sys.uptime_seconds"} as const;
    return ctx.series({ unit: "s", lines: [guest] });
  }
} satisfies LensDefinition;`;
    const mixedSource = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  id: "mixed",
  title: "Mixed",
  project(ctx) {
    const guest = {label: "Guest", node: "${guest.nodeId}", metricKey: "sys.uptime_seconds"} as const;
    const router = {label: "Router", node: "${router.nodeId}", metricKey: "sys.uptime_seconds"} as const;
    return ctx.series({ unit: "s", lines: [guest, router] });
  }
} satisfies LensDefinition;`;
    const pushed = await request("/api/workspace/push", {
      state,
      files: {
        ...files,
        "lenses/uptime.ts": uptimeSource,
        "lenses/mixed.ts": mixedSource,
      },
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    const before = world.clock.now();
    world.clock.advance(1);
    assert.equal((await request(`/api${guest.href}/retire`, {})).status, 200);
    const past = await (await request(`/api/global?at=${before}`)).json();
    const current = await (await request("/api/global")).json();
    assert.partialDeepStrictEqual(past.series, [
      {
        title: "Mixed",
        lines: [{ nodeId: guest.nodeId }, { nodeId: router.nodeId }],
      },
      {
        title: "Uptime",
        lines: [
          {
            nodeId: guest.nodeId,
            points: [[second.observedAt, metric(second, "sys.uptime_seconds")]],
          },
        ],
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
    const retiredSingle = lensResultResponseSchema.parse(
      await (await request("/api/lenses/uptime/result")).json(),
    );
    assert.equal(retiredSingle.item.status, "not_applicable");
    assert.equal(retiredSingle.item.title, "Uptime");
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
    assert.match(files["lenses/system-disk.ts"], /satisfies LensDefinition/u);
    assert.match(files["lenses/system-memory.ts"], /satisfies LensDefinition/u);
    assert.match(files["lenses/system-load.ts"], /satisfies LensDefinition/u);
    assert.match(files["lenses/system-uptime.ts"], /satisfies LensDefinition/u);
    assert.match(files["lenses/network.ts"], /ctx\.table/u);
    assert.match(files["lenses/billing-traffic.ts"], /monthlyResetDayAttr/u);
    assert.match(files["lenses/billing-expiry.ts"], /untilDays/u);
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
        kind: "stat",
        title: "负载",
        value: metric(latest, "sys.load_1m").toFixed(2),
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
        title: "运行时长",
      },
    ]);
    for (const path of [
      "lenses/system-disk.ts",
      "lenses/system-memory.ts",
      "lenses/system-load.ts",
      "lenses/system-uptime.ts",
    ]) {
      delete files[path];
    }
    const deleted = await fetch(new URL("/api/workspace/push", world.url), {
      method: "POST",
      headers,
      body: JSON.stringify({ state, files }),
    });
    assert.equal(deleted.status, 200, await deleted.clone().text());
    await world.restart();
    const afterPull = await pull();
    for (const path of [
      "lenses/system-disk.ts",
      "lenses/system-memory.ts",
      "lenses/system-load.ts",
      "lenses/system-uptime.ts",
    ]) {
      assert.equal(afterPull.files[path], undefined);
    }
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

void it("rejects static and dynamic multi-card arrays atomically without replacing previously active rules", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const [sample] = readScenarioSamples("bypass-gateway", {
      observerId: "split",
      collectorId: "builtin:system",
    });
    assert.ok(sample);
    await archivedObserver(world)(sample);
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const validCheck = `import type { CheckDefinition } from "@enoki/sdk";
export default { name: "Original check", source: "Bypass client", ttlSeconds: 60, evaluate(ctx) { return ctx.up("Initial"); } } satisfies CheckDefinition;`;
    const validLens = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "stat",
  id: "valid",
  title: "Original lens",
  project(ctx) {
    const up = ctx.nodes().find(n => n.title === "Bypass client")?.metric("sys.uptime_seconds");
    return up === undefined ? ctx.insufficient() : ctx.stat({ value: String(up) });
  }
} satisfies LensDefinition;`;
    const seed = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "checks/guard.ts": validCheck,
        "lenses/valid.ts": validLens,
      },
    });
    assert.equal(seed.status, 200, await seed.clone().text());
    const pulled = await (await request("/api/workspace/pull")).json();

    // Static multi-card array fails typecheck_failed atomically alongside a check edit.
    const staticMulti = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "stat",
  id: "valid",
  title: "Original lens",
  project(ctx) {
    return [ctx.stat({ value: "1" }), ctx.stat({ value: "2" })];
  }
} satisfies LensDefinition;`;
    const staticRejected = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "checks/guard.ts": validCheck.replace("Initial", "Should not activate"),
        "lenses/valid.ts": staticMulti,
      },
    });
    assert.equal(staticRejected.status, 422);
    const staticBody = await staticRejected.json();
    assert.equal(staticBody.code, "typecheck_failed");
    assert.equal(staticBody.diagnostics[0].path, "lenses/valid.ts");

    // Dynamic `as any` multi-card array fails preview_failed atomically alongside a check edit.
    const dynamicMulti = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "stat",
  id: "valid",
  title: "Original lens",
  project(ctx) {
    return [ctx.stat({ value: "1" })] as any;
  }
} satisfies LensDefinition;`;
    const dynamicRejected = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "checks/guard.ts": validCheck.replace("Initial", "Should not activate"),
        "lenses/valid.ts": dynamicMulti,
      },
    });
    assert.equal(dynamicRejected.status, 422);
    const dynamicBody = await dynamicRejected.json();
    assert.equal(dynamicBody.code, "preview_failed");
    assert.equal(dynamicBody.diagnostics[0].path, "lenses/valid.ts");
    assert.match(dynamicBody.diagnostics[0].message, /single result/u);

    // Previously active check and lens remain untouched.
    const afterPull = await (await request("/api/workspace/pull")).json();
    assert.equal(afterPull.files["checks/guard.ts"], validCheck);
    assert.equal(afterPull.files["lenses/valid.ts"], validLens);
    const globalSurface = await (await request("/api/global")).json();
    assert.equal(
      globalSurface.uptime.find(
        (c: { checkId: string }) => c.checkId === "guard",
      ).verdict.detail,
      "Initial",
    );
  });
});

void it("lists lenses, returns current source definitions, and projects single lens results including insufficient and failed outcomes", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const [network] = readScenarioSamples("bypass-gateway", {
      observerId: "split",
      collectorId: "builtin:network",
    });
    const [sample] = readScenarioSamples("bypass-gateway", {
      observerId: "split",
      collectorId: "builtin:system",
    });
    const [upstream] = readScenarioSamples("bypass-gateway", {
      observerId: "split",
      collectorId: "upstream",
    });
    assert.ok(
      network && sample && upstream && sample.observedAt < upstream.observedAt,
    );
    const send = archivedObserver(world);
    await send(network);
    await send(sample);
    await send(upstream);
    const request = centerRequest(world);

    const catalog = lensCatalogResponseSchema.parse(
      await (await request("/api/lenses")).json(),
    );
    assert.equal(catalog.versionScope, "current");
    assert.ok(catalog.lenses.some((l) => l.lensId === "system-disk"));
    const globalOnly = lensCatalogResponseSchema.parse(
      await (await request("/api/lenses?scope=global")).json(),
    );
    assert.deepEqual(globalOnly.lenses, []);
    assert.equal((await request("/api/lenses?scope=invalid")).status, 400);
    assert.equal((await request("/api/lenses/missing")).status, 404);
    assert.equal((await request("/api/lenses/system-disk?at=0")).status, 400);

    const diskDef = lensDefinitionResponseSchema.parse(
      await (await request("/api/lenses/system-disk")).json(),
    );
    assert.equal(diskDef.versionScope, "current");
    assert.equal(diskDef.title, "根分区");
    assert.match(diskDef.source, /sys\.disk_total_bytes/u);

    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const brokenNode = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "boom",
  title: "Broken card",
  project(ctx) {
    if (ctx.self.metric("lan.upstream_connected") !== undefined) throw new Error("Card calculation crashed");
    return ctx.insufficient();
  }
} satisfies LensDefinition;`;
    const globalSeries = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  id: "uptime-chart",
  title: "Split uptime",
  project(ctx) {
    const split = ctx.nodes().find((n) => n.title === "Bypass client");
    if (!split) return ctx.insufficient();
    return ctx.series({
      unit: "s",
      lines: [{ label: "Uptime", node: split.id, metricKey: "sys.uptime_seconds" }],
    });
  }
} satisfies LensDefinition;`;
    const push = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "lenses/boom.ts": brokenNode,
        "lenses/uptime-chart.ts": globalSeries,
      },
      at: new Date(sample.observedAt).toISOString(),
    });
    assert.equal(push.status, 200, await push.clone().text());

    const splitNode = (await (await request("/api/nodes")).json()).nodes.find(
      (n: { title: string }) => n.title === "Bypass client",
    );
    assert.ok(splitNode);
    const splitId = splitNode.nodeId as string;

    // Node lens requires ?node= and rejects global lens with ?node=.
    assert.equal((await request("/api/lenses/boom/result")).status, 400);
    assert.equal(
      (await request("/api/lenses/boom/result?node=missing")).status,
      404,
    );
    assert.equal(
      (
        await request(
          `/api/lenses/uptime-chart/result?node=${encodeURIComponent(splitId)}`,
        )
      ).status,
      400,
    );
    assert.equal(
      (await request("/api/lenses/uptime-chart/result?include=unknown")).status,
      400,
    );

    // At earlier time before upstream arrived, brokenNode returns insufficient with stable header info.
    const earlier = lensResultResponseSchema.parse(
      await (
        await request(
          `/api/lenses/boom/result?node=${encodeURIComponent(splitId)}&at=${sample.observedAt}`,
        )
      ).json(),
    );
    assert.equal(earlier.item.status, "insufficient");
    assert.equal(earlier.item.kind, "stat");
    assert.equal(earlier.item.title, "Broken card");

    // At upstream time, brokenNode throws -> 200 with status: "failed" and identical blockId/title/kind.
    const failed = lensResultResponseSchema.parse(
      await (
        await request(
          `/api/lenses/boom/result?node=${encodeURIComponent(splitId)}`,
        )
      ).json(),
    );
    assert.equal(failed.item.status, "failed");
    assert.equal(failed.item.blockId, earlier.item.blockId);
    assert.equal(failed.item.title, "Broken card");
    if (failed.item.status === "failed") {
      assert.equal(failed.item.errorCode, "lens_evaluation_failed");
      assert.match(failed.item.error, /Card calculation crashed/u);
    }

    // Global series lens returns hydrated points when ?include=series is requested.
    const chart = lensResultResponseSchema.parse(
      await (
        await request("/api/lenses/uptime-chart/result?include=series")
      ).json(),
    );
    assert.equal(chart.item.status, "available");
    assert.equal(chart.series?.title, "Split uptime");
    assert.deepEqual(chart.series?.lines[0]?.points, [
      [sample.observedAt, metric(sample, "sys.uptime_seconds")],
    ]);
  });
});

void it("migrates unmodified v1 default lenses on markLensSeed(2) while keeping user deletions and edits intact", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-lens-migrate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, "center.db");
  const legacy = new DatabaseSync(databasePath);
  try {
    legacy.exec(`
      PRAGMA user_version = 1;
      CREATE TABLE active_lenses (
        path TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        hash TEXT NOT NULL,
        javascript TEXT NOT NULL,
        binding TEXT NOT NULL
      ) STRICT;
      CREATE TABLE lens_seeds (
        version INTEGER PRIMARY KEY
      ) STRICT;
      INSERT INTO lens_seeds VALUES (1);
    `);
    const customNetwork = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "net",
  title: "Custom net",
  project(ctx) { return ctx.stat({ value: "ok" }); }
} satisfies LensDefinition;`;
    const insert = legacy.prepare(
      "INSERT INTO active_lenses VALUES (?, ?, ?, ?, ?)",
    );
    insert.run(
      "lenses/system.ts",
      "// v1 default system",
      v1DefaultHashes["lenses/system.ts"],
      "exports.default = {};",
      JSON.stringify({ kind: "lens", scope: "node", refs: {} }),
    );
    insert.run(
      "lenses/network.ts",
      customNetwork,
      createHash("sha256").update(customNetwork).digest("hex"),
      'exports.default = { scope: "node", kind: "stat", id: "net", title: "Custom net", project(ctx) { return ctx.stat({ value: "ok" }); } };',
      JSON.stringify({ kind: "lens", scope: "node", refs: {} }),
    );
    // Note: lenses/billing.ts was deleted by the user before upgrade.
  } finally {
    legacy.close();
  }

  for (let boot = 0; boot < 2; boot++) {
    const center = await startCenter({
      adminToken: "lens-migrate-token",
      databasePath,
      port: 0,
      log() {},
    });
    try {
      const request = centerRequest({
        ...center,
        adminToken: "lens-migrate-token",
      });
      const catalog = lensCatalogResponseSchema.parse(
        await (await request("/api/lenses")).json(),
      );
      const ids = catalog.lenses.map((l) => l.lensId).sort();
      assert.deepEqual(ids, [
        "network",
        "system-disk",
        "system-load",
        "system-memory",
        "system-uptime",
      ]);
      const net = lensDefinitionResponseSchema.parse(
        await (await request("/api/lenses/network")).json(),
      );
      assert.equal(net.title, "Custom net");
    } finally {
      await center.close();
    }
  }

  const checkDb = new DatabaseSync(databasePath);
  try {
    assert.equal(
      (checkDb.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version,
      1,
    );
  } finally {
    checkDb.close();
  }
});

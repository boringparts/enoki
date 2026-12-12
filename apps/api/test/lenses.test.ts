import assert from "node:assert/strict";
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
  lensResultsCollectionSchema,
  lensUnits,
  probeResultsCollectionSchema,
} from "@enoki/core";
import {
  readScenarioSamples,
  loadNetworkScenario,
} from "@enoki/test-scenarios";

import { archivedObserver, centerRequest, metric } from "./center.ts";

void it("reads explicit empty global collections and node directory at a single observation time", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);

    const probeCollection = probeResultsCollectionSchema.parse(
      await (
        await request("/api/probe-results?at=0&include=recent,availability")
      ).json(),
    );
    assert.deepEqual(probeCollection, { at: 0, items: [] });

    const lensCollection = lensResultsCollectionSchema.parse(
      await (await request("/api/lens-results?at=0&scope=global")).json(),
    );
    assert.deepEqual(lensCollection, {
      at: 0,
      scope: "global",
      versionScope: "current",
      items: [],
    });

    const path = "/api/nodes";
    const replay = await request(`${path}?at=0`);
    assert.equal(replay.status, 200);
    const surface = await replay.json();
    assert.equal(surface.at, 0);
    assert.deepEqual(surface.nodes, []);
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
  });
});

void it("previews a node lens across the live node directory before its blocks appear on every surface", async () => {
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
    const directory = await (await request("/api/nodes")).json();
    const previewRouter = await (
      await request(`/api/nodes/${directory.nodes[0].nodeId}`)
    ).json();
    assert.equal(
      (previewRouter.lensOutcomes ?? []).some(
        ({ title }: { title: string }) => title === "Limit",
      ),
      false,
    );
    const published = await request("/api/workspace/push", draft);
    assert.equal(published.status, 200, await published.clone().text());
    const publishedChanges = (await published.json()).changes;
    assert.deepEqual(
      publishedChanges.map(
        ({ measurement: _measurement, ...change }: { measurement: unknown }) =>
          change,
      ),
      changes.map(
        ({ measurement: _measurement, ...change }: { measurement: unknown }) =>
          change,
      ),
    );
    const routerId = directory.nodes.find(
      ({ title }: { title: string }) => title === "router",
    ).nodeId;
    const router = await (await request(`/api/nodes/${routerId}`)).json();
    const lensCards = lensResultsCollectionSchema.parse(
      await (
        await request(`/api/lens-results?scope=node&node=${routerId}`)
      ).json(),
    );
    assert.partialDeepStrictEqual(router.lensOutcomes, [
      {
        status: "available",
        lensId: "limit",
        title: "Limit",
        block: { value: "200", stale: false },
      },
    ]);
    assert.deepEqual(lensCards.items, router.lensOutcomes);
  });
});

void it("hydrates single-track global series and replays stale inputs with current lens code", async () => {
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
    const typoBody = (await typo.json()) as {
      code: string;
      diagnostics: Array<{ path?: string; message: string }>;
    };
    assert.equal(typoBody.code, "workspace_warnings");
    const typoWarning = typoBody.diagnostics.find(
      ({ path }) => path === limitPath,
    );
    assert.ok(typoWarning, JSON.stringify(typoBody.diagnostics));
    assert.match(typoWarning.message, /Closest keys: sys\.uptime_seconds/u);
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
      true,
    );
    assert.equal(
      previewChanges[1].after.outcome.block.lines[0].status,
      "available",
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
    const collection = lensResultsCollectionSchema.parse(
      await (await request("/api/lens-results?scope=global")).json(),
    );
    const collectionBlocks = collection.items.map((item) =>
      item.status === "available" ? item.block : null,
    );
    assert.deepEqual(
      collectionBlocks,
      previewChanges.map(
        (c: { after: { outcome: { block: unknown } } }) =>
          c.after.outcome.block,
      ),
    );
    const seriesBlock = collectionBlocks[1];
    assert.ok(seriesBlock?.kind === "series");
    assert.deepEqual(seriesBlock.lines[0]?.points, [
      [start, metric(first, key)],
      [last.observedAt, metric(last, key)],
    ]);
    world.clock.advance(300_001);
    const current = lensResultsCollectionSchema.parse(
      await (await request("/api/lens-results?scope=global")).json(),
    );
    const currentMeter = current.items[0];
    assert.ok(currentMeter?.status === "available");
    assert.partialDeepStrictEqual(currentMeter.block, {
      current: metric(last, key),
      stale: true,
      blockId: collectionBlocks[0]?.blockId,
    });
    const past = lensResultsCollectionSchema.parse(
      await (
        await request(`/api/lens-results?at=${start}&scope=global`)
      ).json(),
    );
    const pastMeter = past.items[0];
    assert.ok(pastMeter?.status === "available");
    assert.partialDeepStrictEqual(pastMeter.block, {
      current: metric(first, key),
      stale: false,
      blockId: collectionBlocks[0]?.blockId,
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
    const replayedRenamed = lensResultsCollectionSchema.parse(
      await (
        await request(`/api/lens-results?at=${start}&scope=global`)
      ).json(),
    );
    const replayedMeter = replayedRenamed.items[0];
    assert.ok(replayedMeter?.status === "available");
    assert.partialDeepStrictEqual(replayedMeter.block, {
      lensId: "overview-limit",
      blockId: collectionBlocks[0]?.blockId,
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
    assert.equal(singleReplay.item.blockId, collectionBlocks[0]?.blockId);
    if (singleReplay.item.block.kind === "meter") {
      assert.equal(singleReplay.item.block.current, metric(first, key));
    }

    const timeline = await (await request("/api/timeline")).json();
    assert.equal(
      timeline.events.some(
        ({ kind, alertKind }: { kind: string; alertKind?: string }) =>
          kind === "transitionEvent" && alertKind === "custom",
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
    return ctx.series({ lines: [guest] });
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
    return ctx.series({ lines: [guest, router] });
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
    const past = lensResultsCollectionSchema.parse(
      await (
        await request(`/api/lens-results?at=${before}&scope=global`)
      ).json(),
    );
    const current = lensResultsCollectionSchema.parse(
      await (await request("/api/lens-results?scope=global")).json(),
    );
    const pastSeries = past.items.flatMap((item) =>
      item.status === "available" && item.block.kind === "series"
        ? [item.block]
        : [],
    );
    const currentSeries = current.items.flatMap((item) =>
      item.status === "available" && item.block.kind === "series"
        ? [item.block]
        : [],
    );
    assert.partialDeepStrictEqual(pastSeries, [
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
      currentSeries.map((series) => series.title),
      ["Mixed"],
    );
    assert.deepEqual(
      currentSeries[0]?.lines.map((line) => line.nodeId),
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
    const directory = async () =>
      (await fetch(new URL("/api/nodes", world.url), { headers })).json();
    const { files, state } = await pull();
    const request = centerRequest(world);
    const description = "过去 1 分钟平均系统负载";
    const catalog = lensCatalogResponseSchema.parse(
      await (await request("/api/lenses")).json(),
    );
    assert.partialDeepStrictEqual(
      catalog.lenses.find(({ lensId }) => lensId === "system-load"),
      { description },
    );
    const load = lensDefinitionResponseSchema.parse(
      await (await request("/api/lenses/system-load")).json(),
    );
    assert.partialDeepStrictEqual(load, {
      description,
      source: files["lenses/system-load.ts"],
    });
    const first = (await directory()).nodes.find(
      (n: { title: string }) => n.title === "Virtual NAS",
    );
    assert.ok(first);
    const firstDetail = (await (
      await fetch(new URL(`/api/nodes/${first.nodeId}`, world.url), {
        headers,
      })
    ).json()) as {
      nodeId: string;
      lensOutcomes: Array<{ status: string; block?: Record<string, unknown> }>;
    };
    const latest = readScenarioSamples(
      "all-in-one",
      { observerId: "nas", collectorId: "builtin:system" },
      scenario.startAt,
    )
      .filter((s) => s.observedAt <= world.clock.now())
      .at(-1);
    assert.ok(latest);
    const firstBlocks = firstDetail.lensOutcomes.flatMap((item) =>
      item.status === "available" && item.block ? [item.block] : [],
    );
    assert.partialDeepStrictEqual(firstBlocks, [
      { kind: "series", title: "网卡吞吐", relation: "bidirectional" },
      {
        kind: "meter",
        title: "根分区",
        current: metric(latest, "sys.disk_used_bytes"),
        max: metric(latest, "sys.disk_total_bytes"),
        unit: lensUnits.bytes,
      },
      {
        kind: "stat",
        title: "负载",
        value: metric(latest, "sys.load_1m"),
      },
      {
        kind: "meter",
        title: "内存",
        current:
          metric(latest, "sys.mem_total_bytes") -
          metric(latest, "sys.mem_avail_bytes"),
        max: metric(latest, "sys.mem_total_bytes"),
        unit: lensUnits.bytes,
      },
      {
        kind: "stat",
        title: "运行时长",
        value: metric(latest, "sys.uptime_seconds") * 1000,
        unit: lensUnits.duration,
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
    const restartedEntry = (await directory()).nodes.find(
      (n: { nodeId: string }) => n.nodeId === first.nodeId,
    );
    assert.equal(restartedEntry.nodeId, first.nodeId);
    const restarted = (await (
      await fetch(new URL(`/api/nodes/${first.nodeId}`, world.url), {
        headers,
      })
    ).json()) as { nodeId: string; lensOutcomes: Array<{ title: string }> };
    assert.deepEqual(
      restarted.lensOutcomes.map(({ title }) => title),
      ["网卡吞吐"],
    );
    // Verify bidirectional throughput lens hydrates cohesive rate points and provenance.
    const networkSingle = lensResultResponseSchema.parse(
      await (
        await fetch(
          new URL(
            `/api/lenses/network/result?node=${encodeURIComponent(first.nodeId)}`,
            world.url,
          ),
          { headers },
        )
      ).json(),
    );
    assert.equal(networkSingle.item.status, "available");
    if (networkSingle.item.status === "available") {
      assert.equal(networkSingle.item.block.kind, "series");
      if (networkSingle.item.block.kind === "series") {
        assert.equal(networkSingle.item.block.relation, "bidirectional");
        assert.deepEqual(networkSingle.item.block.unit, lensUnits.bitsPerSec);
        assert.ok(
          networkSingle.item.block.lines.some(
            (line) =>
              line.direction === "in" &&
              line.transform === "rate" &&
              line.scale === 8 &&
              line.status === "available" &&
              (line.points?.some(([, val]) => val !== null) ?? false),
          ),
        );
        assert.ok(
          networkSingle.item.block.lines.some(
            (line) =>
              line.direction === "out" &&
              line.transform === "rate" &&
              line.scale === 8,
          ),
        );
      }
      assert.ok(
        networkSingle.item.inputs.some(
          (input) =>
            input.window !== undefined &&
            input.provenance?.collectorId === "builtin:network",
        ),
      );
    }

    // Deleting all remaining lenses leaves global and node surfaces free of fallback series.
    const nextFiles = { ...afterPull.files };
    for (const path of Object.keys(nextFiles)) {
      if (path.startsWith("lenses/")) delete nextFiles[path];
    }
    const cleared = await fetch(new URL("/api/workspace/push", world.url), {
      method: "POST",
      headers,
      body: JSON.stringify({ state: afterPull.state, files: nextFiles }),
    });
    assert.equal(cleared.status, 200, await cleared.clone().text());
    const clearedDetail = (await (
      await fetch(new URL(`/api/nodes/${first.nodeId}`, world.url), {
        headers,
      })
    ).json()) as Record<string, unknown>;
    assert.equal(clearedDetail.lensOutcomes, undefined);
    const clearedGlobal = lensResultsCollectionSchema.parse(
      await (
        await fetch(new URL("/api/lens-results?scope=global", world.url), {
          headers,
        })
      ).json(),
    );
    assert.deepEqual(clearedGlobal.items, []);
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
    const validProbe = `import type { ProbeDefinition } from "@enoki/sdk";
export default { name: "Original probe", source: "Bypass client", ttlSeconds: 60, evaluate(ctx) { return ctx.up({ value: "Initial" }); } } satisfies ProbeDefinition;`;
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
        "probes/guard.ts": validProbe,
        "lenses/valid.ts": validLens,
      },
    });
    assert.equal(seed.status, 200, await seed.clone().text());
    const pulled = await (await request("/api/workspace/pull")).json();

    // Static multi-card array fails typecheck_failed atomically alongside a probe edit.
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
        "probes/guard.ts": validProbe.replace("Initial", "Should not activate"),
        "lenses/valid.ts": staticMulti,
      },
    });
    assert.equal(staticRejected.status, 422);
    const staticBody = await staticRejected.json();
    assert.equal(staticBody.code, "typecheck_failed");
    assert.equal(staticBody.diagnostics[0].path, "lenses/valid.ts");

    // Dynamic `as any` multi-card array fails preview_failed atomically alongside a probe edit.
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
        "probes/guard.ts": validProbe.replace("Initial", "Should not activate"),
        "lenses/valid.ts": dynamicMulti,
      },
    });
    assert.equal(dynamicRejected.status, 422);
    const dynamicBody = await dynamicRejected.json();
    assert.equal(dynamicBody.code, "preview_failed");
    assert.equal(dynamicBody.diagnostics[0].path, "lenses/valid.ts");
    assert.match(dynamicBody.diagnostics[0].message, /single result/u);

    // Previously active probe and lens remain untouched.
    const afterPull = await (await request("/api/workspace/pull")).json();
    assert.equal(afterPull.files["probes/guard.ts"], validProbe);
    assert.equal(afterPull.files["lenses/valid.ts"], validLens);
    const probeResults = probeResultsCollectionSchema.parse(
      await (await request("/api/probe-results")).json(),
    );
    const guardItem = probeResults.items.find((c) => c.probeId === "guard");
    assert.ok(
      guardItem?.status === "evaluated" && guardItem.verdict.state === "up",
    );
    assert.deepEqual(guardItem.verdict.reading, { value: "Initial" });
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

    // Global series lens returns cohesive hydrated points inside the outcome.
    const chart = lensResultResponseSchema.parse(
      await (await request("/api/lenses/uptime-chart/result")).json(),
    );
    assert.equal(chart.item.status, "available");
    if (
      chart.item.status === "available" &&
      chart.item.block.kind === "series"
    ) {
      assert.equal(chart.item.block.title, "Split uptime");
      assert.deepEqual(chart.item.block.lines[0]?.points, [
        [sample.observedAt, metric(sample, "sys.uptime_seconds")],
      ]);
    }
  });
});

void it("seeds default lenses only once on an empty database and preserves user edits and deletions across center restarts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-lens-seed-once-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, "center.db");

  // Boot 1: fresh empty DB seeds all 7 default lenses once.
  const firstBoot = await startCenter({
    adminToken: "lens-seed-token",
    databasePath,
    port: 0,
    log() {},
  });
  try {
    const request = centerRequest({
      ...firstBoot,
      adminToken: "lens-seed-token",
    });
    const pulled = await (await request("/api/workspace/pull")).json();
    assert.equal(Object.keys(pulled.files).length, 7);
    const editedNetwork = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "interfaces",
  title: "Custom net",
  project(ctx) { return ctx.stat({ value: "ok" }); }
} satisfies LensDefinition;`;
    const nextFiles = { ...pulled.files, "lenses/network.ts": editedNetwork };
    delete nextFiles["lenses/system-disk.ts"];
    const pushed = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: nextFiles,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
  } finally {
    await firstBoot.close();
  }

  // Boot 2: restarting must NOT re-seed deleted defaults or overwrite edited defaults.
  const secondBoot = await startCenter({
    adminToken: "lens-seed-token",
    databasePath,
    port: 0,
    log() {},
  });
  try {
    const request = centerRequest({
      ...secondBoot,
      adminToken: "lens-seed-token",
    });
    const catalog = lensCatalogResponseSchema.parse(
      await (await request("/api/lenses")).json(),
    );
    assert.deepEqual(catalog.lenses.map((l) => l.lensId).sort(), [
      "billing-expiry",
      "billing-traffic",
      "network",
      "system-load",
      "system-memory",
      "system-uptime",
    ]);
    const net = lensDefinitionResponseSchema.parse(
      await (await request("/api/lenses/network")).json(),
    );
    assert.equal(net.title, "Custom net");
  } finally {
    await secondBoot.close();
  }

  const checkDb = new DatabaseSync(databasePath);
  try {
    assert.equal(
      (checkDb.prepare("PRAGMA user_version").get() as { user_version: number })
        .user_version,
      1,
    );
    const seeds = (
      checkDb
        .prepare("SELECT version FROM lens_seeds ORDER BY version")
        .all() as Array<{ version: number }>
    ).map((row) => row.version);
    assert.deepEqual(seeds, [1]);
  } finally {
    checkDb.close();
  }
});

void it("validates lens query parameters and rejects malformed scopes, targets, kinds, and observation times", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    for (const [path, status, code] of [
      ["/api/lens-results", 400, "invalid_query"],
      ["/api/lens-results?scope=other", 400, "invalid_query"],
      ["/api/lens-results?scope=global&node=n1", 400, "invalid_lens_target"],
      ["/api/lens-results?scope=node&node=", 400, "invalid_lens_target"],
      ["/api/lens-results?scope=node&node=missing", 404, "node_not_found"],
      ["/api/lens-results?scope=global&kinds=", 400, "invalid_query"],
      ["/api/lens-results?scope=global&kinds=bad", 400, "invalid_query"],
      ["/api/lens-results?scope=global&kinds=stat,stat", 400, "invalid_query"],
      [
        "/api/lens-results?scope=global&at=bad",
        400,
        "invalid_observation_time",
      ],
    ] as const) {
      assert.equal((await fetch(new URL(path, world.url))).status, 401, path);
      const response = await request(path);
      assert.equal(response.status, status, path);
      assert.deepEqual(await response.json(), { code });
    }
  });
});

void it("keeps per-card freshness, provenance, partial series hydration, and failure isolation on single-track results", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const [network] = readScenarioSamples("bypass-gateway", {
      observerId: "split",
      collectorId: "builtin:network",
    });
    const [system] = readScenarioSamples("bypass-gateway", {
      observerId: "split",
      collectorId: "builtin:system",
    });
    const [upstream] = readScenarioSamples("bypass-gateway", {
      observerId: "split",
      collectorId: "upstream",
    });
    assert.ok(network && system && upstream);
    assert.ok(upstream.observedAt - system.observedAt > 0);

    const send = archivedObserver(world);
    await send(network);
    await send(system);

    const request = centerRequest(world);
    const { nodes } = await (await request("/api/nodes")).json();
    const split = nodes.find(
      (n: { title: string }) => n.title === "Bypass client",
    );
    assert.ok(split);
    const splitId = split.nodeId as string;

    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const push = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        // Card A reads fresh upstream + stale system load -> stale: true.
        "lenses/shared-stale.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "shared-stale",
  title: "Shared stale",
  project(ctx) {
    if (ctx.self.id !== "${splitId}") return ctx.notApplicable();
    const up = ctx.self.metric("lan.upstream_connected");
    const staleLoad = ctx.self.metric("sys.load_1m");
    if (up === undefined || staleLoad === undefined) return ctx.insufficient();
    return ctx.stat({ value: String(up + staleLoad) });
  }
} satisfies LensDefinition;`,
        // Card B reads ONLY fresh upstream -> stale: false (must not be polluted by Card A or C!).
        "lenses/shared-fresh.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "shared-fresh",
  title: "Shared fresh",
  project(ctx) {
    if (ctx.self.id !== "${splitId}") return ctx.notApplicable();
    const up = ctx.self.metric("lan.upstream_connected");
    if (up === undefined) return ctx.insufficient();
    return ctx.stat({ value: String(up) });
  }
} satisfies LensDefinition;`,
        // Card C reads fresh upstream AND crashes -> failed (must not pollute Card B!).
        "lenses/shared-crash.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "shared-crash",
  title: "Shared crash",
  project(ctx) {
    if (ctx.self.id !== "${splitId}") return ctx.notApplicable();
    const up = ctx.self.metric("lan.upstream_connected");
    if (up !== undefined) throw new Error("Card C crashed");
    return ctx.insufficient();
  }
} satisfies LensDefinition;`,
        // Card D reads sys.cpu_count to check applicability, then presents a series ONLY for lan.upstream_connected + missing line.
        "lenses/series-partial.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  id: "series-partial",
  title: "Partial series",
  project(ctx) {
    const target = ctx.nodes().find((n) => n.id === "${splitId}");
    if (!target) return ctx.insufficient();
    const cpus = target.metric("sys.cpu_count");
    if (cpus === undefined) return ctx.notApplicable();
    return ctx.series({
      lines: [
        { label: "Upstream", node: target.id, metricKey: "lan.upstream_connected" },
        { label: "Missing", node: target.id, metricKey: "nonexistent.metric" },
      ],
    });
  }
} satisfies LensDefinition;`,
        // Card E returns an available empty table and zero value stat.
        "lenses/empty-table.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "table",
  id: "empty-table",
  title: "Empty table",
  project(ctx) {
    return ctx.table({
      columns: [{ key: "item", label: "Item" }],
      rows: [],
    });
  }
} satisfies LensDefinition;`,
        "lenses/zero-stat.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "stat",
  id: "zero-stat",
  title: "Zero stat",
  project(ctx) {
    const uptime = ctx.nodes().find((n) => n.id === "${splitId}")?.metric("sys.uptime_seconds");
    if (uptime === undefined) return ctx.insufficient();
    return ctx.stat({ value: "0" });
  }
} satisfies LensDefinition;`,
      },
      ignoreWarnings: true,
    });
    assert.equal(push.status, 200, await push.clone().text());

    // Advance clock > 300s after system so system metrics are stale while refreshing network lease + upstream.
    world.clock.advance(400_000);
    await send({
      ...network,
      envelopeId: `${network.envelopeId}-fresh`,
      observedAt: world.clock.now(),
    });
    const freshUpstream = {
      ...upstream,
      envelopeId: `${upstream.envelopeId}-fresh`,
      observedAt: world.clock.now(),
    };
    await send(freshUpstream);

    const at = world.clock.now();
    const nodeBatch = lensResultsCollectionSchema.parse(
      await (
        await request(
          `/api/lens-results?at=${at}&scope=node&node=${encodeURIComponent(splitId)}&kinds=stat`,
        )
      ).json(),
    );
    const staleCard = nodeBatch.items.find((i) => i.lensId === "shared-stale");
    const freshCard = nodeBatch.items.find((i) => i.lensId === "shared-fresh");
    const crashCard = nodeBatch.items.find((i) => i.lensId === "shared-crash");
    assert.ok(staleCard?.status === "available");
    assert.equal(staleCard.block.stale, true);
    assert.ok(freshCard?.status === "available");
    assert.equal(freshCard.block.stale, false);
    assert.equal(freshCard.inputs.length, 1);
    assert.equal(freshCard.inputs[0]?.key, "lan.upstream_connected");
    assert.equal(freshCard.inputs[0]?.stale, false);
    assert.equal(freshCard.inputs[0]?.provenance?.observerId, "split");
    assert.equal(freshCard.inputs[0]?.provenance?.collectorId, "upstream");
    assert.ok(crashCard?.status === "failed");
    assert.equal(crashCard.errorCode, "lens_evaluation_failed");
    assert.equal(crashCard.nodeId, splitId);

    // Single-card result matches batch item identically (available, failed, and insufficient).
    const singleFresh = lensResultResponseSchema.parse(
      await (
        await request(
          `/api/lenses/shared-fresh/result?at=${at}&node=${encodeURIComponent(splitId)}`,
        )
      ).json(),
    );
    assert.deepEqual(singleFresh.item, freshCard);

    const singleCrash = lensResultResponseSchema.parse(
      await (
        await request(
          `/api/lenses/shared-crash/result?at=${at}&node=${encodeURIComponent(splitId)}`,
        )
      ).json(),
    );
    assert.deepEqual(singleCrash.item, crashCard);

    // Directory-wide scope=node (without node filter) works consistently without fallback track.
    const directoryBatch = lensResultsCollectionSchema.parse(
      await (
        await request(`/api/lens-results?at=${at}&scope=node&kinds=stat,meter`)
      ).json(),
    );
    assert.ok(directoryBatch.items.some((i) => i.lensId === "shared-fresh"));
    assert.ok(
      directoryBatch.items.every(
        (i) => i.kind === "stat" || i.kind === "meter",
      ),
    );

    // Compact filter excludes tables/meters/series while global collection returns empty table, zero stat, and partial series.
    const globalBatch = lensResultsCollectionSchema.parse(
      await (await request(`/api/lens-results?at=${at}&scope=global`)).json(),
    );
    const emptyTable = globalBatch.items.find(
      (i) => i.lensId === "empty-table",
    );
    assert.ok(
      emptyTable?.status === "available" && emptyTable.block.kind === "table",
    );
    assert.deepEqual(emptyTable.block.rows, []);

    const zeroStat = globalBatch.items.find((i) => i.lensId === "zero-stat");
    assert.ok(
      zeroStat?.status === "available" && zeroStat.block.kind === "stat",
    );
    assert.equal(zeroStat.block.value, "0");

    const partialSeries = globalBatch.items.find(
      (i) => i.lensId === "series-partial",
    );
    assert.equal(partialSeries?.status, "insufficient");
    if (partialSeries?.status === "insufficient") {
      assert.equal(partialSeries.partial?.lines?.[0]?.status, "available");
      assert.ok(
        partialSeries.partial?.lines?.[0]?.points?.some(([, v]) => v !== null),
      );
      assert.equal(partialSeries.partial?.lines?.[1]?.status, "insufficient");
      assert.deepEqual(partialSeries.partial?.lines?.[1]?.points, []);
    }

    // Metric catalog & window endpoints remain independently readable for raw inspection.
    assert.equal(
      (await request(`/api/nodes/${splitId}/metrics?at=${at}`)).status,
      200,
    );
    assert.equal(
      (
        await request(
          `/api/nodes/${splitId}/metrics/lan.upstream_connected?at=${at}&windowSeconds=3600`,
        )
      ).status,
      200,
    );
  });
});

void it("projects multiple node lenses sharing one metric cleanly over HTTP without cross-card pollution", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const send = archivedObserver(world);
    const [sample] = readScenarioSamples("bypass-gateway", {
      observerId: "split",
      collectorId: "builtin:system",
    });
    assert.ok(sample);
    await send(sample);

    const request = centerRequest(world);
    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const push = await fetch(new URL("/api/workspace/push", world.url), {
      method: "POST",
      headers,
      body: JSON.stringify({
        state,
        files: {
          ...files,
          "lenses/card-a.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "card-a",
  title: "Card A",
  project(ctx) {
    return ctx.stat({ value: String(ctx.self.metric("sys.load_1m")) });
  }
} satisfies LensDefinition;`,
          "lenses/card-b.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "series",
  id: "card-b",
  title: "Card B",
  project(ctx) {
    ctx.self.metric("sys.load_1m");
    return ctx.series({
      lines: [{ label: "Load", node: ctx.self.id, metricKey: "sys.load_1m" }],
    });
  }
} satisfies LensDefinition;`,
        },
      }),
    });
    assert.equal(push.status, 200, await push.clone().text());

    const at = sample.observedAt + 1000;
    const directory = await (await request(`/api/nodes?at=${at}`)).json();
    const nodeId = directory.nodes[0].nodeId;
    const result = lensResultsCollectionSchema.parse(
      await (
        await request(
          `/api/lens-results?scope=node&node=${encodeURIComponent(nodeId)}&at=${at}`,
        )
      ).json(),
    );
    const outA = result.items.find((item) => item.lensId === "card-a");
    const outB = result.items.find((item) => item.lensId === "card-b");
    assert.equal(outA?.status, "available");
    assert.equal(outB?.status, "available");
    if (outA?.status === "available") {
      assert.equal(outA.inputs[0]?.provenance?.collectorId, "builtin:system");
      assert.equal(outA.inputs[0]?.window, undefined);
    }
    if (outB?.status === "available") {
      assert.deepEqual(outB.inputs[0]?.window, {
        from: at - 86_400_000,
        to: at,
      });
    }
  });
});

void it("does not execute scope=node lenses when reading global probe or lens collections", async () => {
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
    const pushAt = world.clock.now();
    const push = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "lenses/exploding-node.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "exploding-node",
  title: "Exploding node lens",
  project(ctx) {
    if (Date.parse(ctx.at) > ${pushAt}) {
      throw new Error("Node lens must not run on global collections");
    }
    return ctx.stat({ value: "0" });
  }
} satisfies LensDefinition;`,
        "lenses/global-ok.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "stat",
  id: "global-ok",
  title: "Global ok",
  project(ctx) {
    return ctx.stat({ value: String(ctx.nodes().length) });
  }
} satisfies LensDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    const after = world.clock.advance(1000);
    const probes = probeResultsCollectionSchema.parse(
      await (
        await request(
          `/api/probe-results?at=${after}&include=recent,availability`,
        )
      ).json(),
    );
    assert.deepEqual(probes, { at: after, items: [] });

    const lenses = lensResultsCollectionSchema.parse(
      await (
        await request(`/api/lens-results?at=${after}&scope=global`)
      ).json(),
    );
    assert.equal(lenses.scope, "global");
    assert.equal(lenses.items.length, 1);
    assert.equal(lenses.items[0]?.lensId, "global-ok");
    assert.ok(lenses.items.every((item) => item.scope === "global"));

    // Confirm the node lens genuinely fails when queried directly for a node.
    const { nodes } = await (await request("/api/nodes")).json();
    const singleNode = lensResultResponseSchema.parse(
      await (
        await request(
          `/api/lenses/exploding-node/result?at=${after}&node=${encodeURIComponent(nodes[0].nodeId)}`,
        )
      ).json(),
    );
    assert.equal(singleNode.item.status, "failed");
    if (singleNode.item.status === "failed") {
      assert.match(
        singleNode.item.error,
        /Node lens must not run on global collections/u,
      );
    }
  });
});

void it("defers probe evaluation on lens-results unless a lens reads probes, alerts, or nodeIndicator", async () => {
  let probeEvals = 0;
  const [routerSys] = readScenarioSamples("hybrid-home", {
    observerId: "router",
    collectorId: "builtin:system",
  });
  const [routerNet] = readScenarioSamples("hybrid-home", {
    observerId: "router",
    collectorId: "builtin:network",
  });
  const [nasSys] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:system",
  });
  const [nasNet] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:network",
  });
  assert.ok(routerSys && routerNet && nasSys && nasNet);
  const startAt = Math.min(
    routerSys.observedAt,
    routerNet.observedAt,
    nasSys.observedAt,
    nasNet.observedAt,
  );
  await (
    await createTestWorld({
      now: startAt,
      log(event) {
        if (event.event === "probe_evaluation") probeEvals++;
      },
    })
  ).run(async (world) => {
    const send = archivedObserver(world);
    await send(routerSys);
    await send(routerNet);
    await send(nasSys);
    await send(nasNet);

    const request = centerRequest(world);
    const { nodes } = await (await request("/api/nodes")).json();
    const routerNode = nodes.find(
      (n: { title: string }) => n.title === "router",
    );
    const nasNode = nodes.find((n: { title: string }) => n.title === "nas");
    assert.ok(routerNode && nasNode);

    const pulled = await (await request("/api/workspace/pull")).json();
    const baseFiles = {
      ...pulled.files,
      "probes/router-up.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Router up", source: ${JSON.stringify(routerNode.title)}, ttlSeconds: 300,
  evaluate(ctx) {
    const uptime = ctx.self.metric("sys.uptime_seconds");
    return uptime !== undefined && uptime >= 0 ? ctx.up() : ctx.down({ value: "missing" });
  }
} satisfies ProbeDefinition;`,
      "alerts/nas-down.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node", title: "NAS down",
  evaluate(ctx) { return ctx.self.id === ${JSON.stringify(nasNode.nodeId)} ? ctx.critical({ value: "fault" }) : ctx.ok(); }
} satisfies AlertDefinition;`,
      "lenses/node-metric.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node", kind: "stat", id: "node-metric", title: "Node metric",
  project(ctx) {
    const uptime = ctx.self.metric("sys.uptime_seconds");
    return uptime === undefined ? ctx.insufficient() : ctx.stat({ value: String(Math.round(uptime)) });
  }
} satisfies LensDefinition;`,
      "lenses/global-count.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global", kind: "stat", id: "global-count", title: "Global count",
  project(ctx) {
    return ctx.stat({ value: String(ctx.nodes().filter((n) => n.onlineState === "up").length) });
  }
} satisfies LensDefinition;`,
    };
    const pushRes = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: baseFiles,
    });
    assert.equal(pushRes.status, 200, await pushRes.clone().text());

    const at = world.clock.now();
    probeEvals = 0;
    for (const path of [
      `/api/lens-results?at=${at}&scope=global`,
      `/api/lenses/global-count/result?at=${at}`,
      `/api/lens-results?at=${at}&scope=node&kinds=meter,stat`,
      `/api/lens-results?at=${at}&scope=node&node=${encodeURIComponent(routerNode.nodeId)}`,
      `/api/lenses/node-metric/result?at=${at}&node=${encodeURIComponent(routerNode.nodeId)}`,
    ]) {
      const res = await request(path);
      assert.equal(res.status, 200, path);
    }
    assert.equal(
      probeEvals,
      0,
      "Expected 0 probe evaluations when active lenses do not access probes, alerts, or nodeIndicator",
    );

    // Install both node and global lenses that DO read nodeIndicator / alerts / probe.
    const nextPull = await (await request("/api/workspace/pull")).json();
    assert.equal(
      (
        await request("/api/workspace/push", "POST", {
          state: nextPull.state,
          files: {
            ...nextPull.files,
            "lenses/node-indicator-badge.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node", kind: "stat", id: "node-indicator-badge", title: "Node indicator badge",
  project(ctx) {
    return ctx.stat({ value: ctx.self.nodeIndicator });
  }
} satisfies LensDefinition;`,
            "lenses/global-alert-summary.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global", kind: "stat", id: "global-alert-summary", title: "Global alert summary",
  project(ctx) {
    const criticals = ctx.nodes().filter((n) => n.nodeIndicator === "critical" && n.alerts().some((a) => a.severity === "critical")).length;
    const healthy = ctx.nodes().filter((n) => n.nodeIndicator === "healthy").length;
    const probeState = ctx.probe("router-up")?.state ?? "none";
    return ctx.stat({ value: healthy + "/" + criticals + ":" + probeState });
  }
} satisfies LensDefinition;`,
          },
        })
      ).status,
      200,
    );

    // Filtered out stat lenses must still skip probe evaluation.
    probeEvals = 0;
    assert.equal(
      (await request(`/api/lens-results?at=${at}&scope=node&kinds=series`))
        .status,
      200,
    );
    assert.equal(probeEvals, 0);

    // Single node lens reading nodeIndicator evaluates probes at most once via SnapshotCache.
    probeEvals = 0;
    const nasBadge = lensResultResponseSchema.parse(
      await (
        await request(
          `/api/lenses/node-indicator-badge/result?at=${at}&node=${encodeURIComponent(nasNode.nodeId)}`,
        )
      ).json(),
    );
    assert.equal(probeEvals, 1);
    assert.equal(nasBadge.item.status, "available");
    if (
      nasBadge.item.status === "available" &&
      nasBadge.item.block.kind === "stat"
    ) {
      assert.equal(nasBadge.item.block.value, "critical");
    }

    // Global lens reading nodeIndicator, alerts(), and probe() computes accurate summary.
    const globalSummary = lensResultResponseSchema.parse(
      await (
        await request(`/api/lenses/global-alert-summary/result?at=${at}`)
      ).json(),
    );
    assert.equal(globalSummary.item.status, "available");
    if (
      globalSummary.item.status === "available" &&
      globalSummary.item.block.kind === "stat"
    ) {
      assert.equal(globalSummary.item.block.value, "1/1:up");
    }

    // Mutate nas-down alert to ctx.ok() and confirm re-querying fixed `at` reflects updated nodeIndicator immediately.
    const thirdPull = await (await request("/api/workspace/pull")).json();
    assert.equal(
      (
        await request("/api/workspace/push", "POST", {
          state: thirdPull.state,
          files: {
            ...thirdPull.files,
            "alerts/nas-down.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node", title: "NAS recovered",
  evaluate(ctx) { return ctx.ok(); }
} satisfies AlertDefinition;`,
          },
        })
      ).status,
      200,
    );
    const updatedGlobal = lensResultResponseSchema.parse(
      await (
        await request(`/api/lenses/global-alert-summary/result?at=${at}`)
      ).json(),
    );
    assert.equal(updatedGlobal.item.status, "available");
    if (
      updatedGlobal.item.status === "available" &&
      updatedGlobal.item.block.kind === "stat"
    ) {
      assert.equal(updatedGlobal.item.block.value, "2/0:up");
    }

    // Backfilling a newer reading at fixed `at` reflects immediately in metric-reading lenses.
    const metricAfterFix = lensResultResponseSchema.parse(
      await (
        await request(
          `/api/lenses/node-metric/result?at=${at}&node=${encodeURIComponent(routerNode.nodeId)}`,
        )
      ).json(),
    );
    assert.equal(metricAfterFix.item.status, "available");
    const updatedRouterSample = structuredClone(routerSys);
    updatedRouterSample.observedAt = at;
    updatedRouterSample.envelopeId = "backfill-at-fixed-ms";
    const metricEntry = updatedRouterSample.output.metrics?.find(
      (m) => m.key === "sys.uptime_seconds",
    );
    assert.ok(metricEntry);
    metricEntry.value = metricEntry.value + 123;
    await send(updatedRouterSample);
    const metricAfterBackfill = lensResultResponseSchema.parse(
      await (
        await request(
          `/api/lenses/node-metric/result?at=${at}&node=${encodeURIComponent(routerNode.nodeId)}`,
        )
      ).json(),
    );
    assert.equal(metricAfterBackfill.item.status, "available");
    if (
      metricAfterBackfill.item.status === "available" &&
      metricAfterBackfill.item.block.kind === "stat"
    ) {
      assert.equal(
        metricAfterBackfill.item.block.value,
        String(Math.round(metricEntry.value)),
      );
    }

    // Advancing the clock past the 365-day retention boundary clears raw metrics at old `at` cleanly.
    world.clock.advance(366 * 24 * 3_600_000);
    const afterRetention = lensResultResponseSchema.parse(
      await (
        await request(
          `/api/lenses/node-metric/result?at=${at}&node=${encodeURIComponent(routerNode.nodeId)}`,
        )
      ).json(),
    );
    assert.equal(afterRetention.item.status, "insufficient");
  });
});

void it("pre-evaluates peer alert indicators on single-node detail when a node lens reads peer nodeIndicator", async () => {
  const [routerSys] = readScenarioSamples("hybrid-home", {
    observerId: "router",
    collectorId: "builtin:system",
  });
  const [routerNet] = readScenarioSamples("hybrid-home", {
    observerId: "router",
    collectorId: "builtin:network",
  });
  const [nasSys] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:system",
  });
  const [nasNet] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:network",
  });
  assert.ok(routerSys && routerNet && nasSys && nasNet);
  await (
    await createTestWorld({
      now: Math.min(routerSys.observedAt, routerNet.observedAt),
    })
  ).run(async (world) => {
    const send = archivedObserver(world);
    await send(routerSys);
    await send(routerNet);
    await send(nasSys);
    await send(nasNet);

    const request = centerRequest(world);
    const { nodes } = await (await request("/api/nodes")).json();
    const routerNode = nodes.find(
      (n: { title: string }) => n.title === "router",
    );
    const nasNode = nodes.find((n: { title: string }) => n.title === "nas");
    assert.ok(routerNode && nasNode);

    const pulled = await (await request("/api/workspace/pull")).json();
    const pushRes = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "alerts/nas-critical.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node", title: "NAS critical",
  evaluate(ctx) {
    return ctx.self.id === ${JSON.stringify(nasNode.nodeId)}
      ? ctx.critical({ value: "fault" })
      : ctx.ok();
  }
} satisfies AlertDefinition;`,
        "lenses/peer-down-count.ts": `import type { LensDefinition } from "@enoki/sdk";
function isCritical(self: { nodeIndicator: string }) {
  return self.nodeIndicator === "critical";
}
export default {
  scope: "node", kind: "stat", id: "peer-down-count", title: "Peer down count",
  project(ctx) {
    return ctx.stat({ value: ctx.nodes().filter(isCritical).length });
  }
} satisfies LensDefinition;`,
      },
    });
    assert.equal(pushRes.status, 200, await pushRes.clone().text());

    const at = world.clock.now();
    const singleResult = lensResultResponseSchema.parse(
      await (
        await request(
          `/api/lenses/peer-down-count/result?at=${at}&node=${encodeURIComponent(routerNode.nodeId)}`,
        )
      ).json(),
    );
    assert.equal(singleResult.item.status, "available");
    if (
      singleResult.item.status === "available" &&
      singleResult.item.block.kind === "stat"
    ) {
      assert.equal(singleResult.item.block.value, 1);
    }

    const nodeDetail = (await (
      await request(
        `/api/nodes/${encodeURIComponent(routerNode.nodeId)}?at=${at}`,
      )
    ).json()) as {
      lensOutcomes?: Array<{
        lensId: string;
        status: string;
        block?: { kind: string; value?: unknown };
      }>;
    };
    const detailOutcome = nodeDetail.lensOutcomes?.find(
      (outcome) => outcome.lensId === "peer-down-count",
    );
    assert.deepEqual(detailOutcome, singleResult.item);
  });
});

void it("keeps 1-sample raw counter series available, aligns workspace preview reconciliation, and keeps single-track uncertain-plus-raw series insufficient", async (t) => {
  const [nasNet1, nasNet2] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:network",
  });
  assert.ok(nasNet1 && nasNet2 && nasNet2.observedAt > nasNet1.observedAt);

  // Part 1: 1-sample raw counter series is available in both /result and dryRun preview, while 1-sample delta is insufficient in both.
  await (
    await createTestWorld({ now: nasNet1.observedAt })
  ).run(async (world) => {
    await archivedObserver(world)(nasNet1);
    const request = centerRequest(world);
    const { nodes } = await (await request("/api/nodes")).json();
    const nas = nodes[0]!;
    const pull = await (await request("/api/workspace/pull")).json();
    const rawSource = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "series",
  id: "raw-counter",
  title: "Raw counter",
  project(ctx) {
    return ctx.series({
      unit: ctx.units.bytes,
      lines: [{ label: "rx", node: ctx.self.id, metricKey: "net.lan0.rx_bytes", transform: "raw" }],
    });
  }
} satisfies LensDefinition;`;
    const deltaSource = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "series",
  id: "delta-counter",
  title: "Delta counter",
  project(ctx) {
    return ctx.series({
      unit: ctx.units.bytes,
      lines: [{ label: "rx", node: ctx.self.id, metricKey: "net.lan0.rx_bytes", transform: "cumulative_delta" }],
    });
  }
} satisfies LensDefinition;`;

    const dry = await request("/api/workspace/push", "POST", {
      state: pull.state,
      dryRun: true,
      files: {
        ...pull.files,
        "lenses/raw-counter.ts": rawSource,
        "lenses/delta-counter.ts": deltaSource,
      },
    });
    assert.equal(dry.status, 200, await dry.clone().text());
    const dryBody = await dry.json();
    const rawPreview = dryBody.changes.find(
      (c: { path: string }) => c.path === "lenses/raw-counter.ts",
    )?.after;
    const deltaPreview = dryBody.changes.find(
      (c: { path: string }) => c.path === "lenses/delta-counter.ts",
    )?.after;
    const rawPreviewNode = rawPreview?.nodes.find(
      (n: { nodeId: string }) => n.nodeId === nas.nodeId,
    );
    const deltaPreviewNode = deltaPreview?.nodes.find(
      (n: { nodeId: string }) => n.nodeId === nas.nodeId,
    );
    assert.equal(rawPreviewNode?.outcome.status, "available");
    assert.equal(deltaPreviewNode?.outcome.status, "insufficient");

    const push = await request("/api/workspace/push", "POST", {
      state: pull.state,
      files: {
        ...pull.files,
        "lenses/raw-counter.ts": rawSource,
        "lenses/delta-counter.ts": deltaSource,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    const rawResult = lensResultResponseSchema.parse(
      await (
        await request(
          `/api/lenses/raw-counter/result?node=${encodeURIComponent(nas.nodeId)}`,
        )
      ).json(),
    );
    assert.equal(rawResult.item.status, "available");
    assert.ok(
      rawResult.item.status === "available" &&
        rawResult.item.block.kind === "series" &&
        rawResult.item.block.lines[0]?.points?.length === 1,
    );
  });

  // Part 2: legacy uncertain counter hour + recent raw samples yields insufficient outcome without fallback or legacy series fields.
  const dir = mkdtempSync(join(tmpdir(), "enoki-uncertain-series-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const databasePath = join(dir, "center.db");
  const start = Date.UTC(2025, 0, 1);
  const hour = 3_600_000;
  const old = new DatabaseSync(databasePath);
  old.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE edge_tokens (observer_id TEXT NOT NULL PRIMARY KEY, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL) STRICT;
    CREATE TABLE observations (observer_id TEXT NOT NULL, envelope_id TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY (observer_id, envelope_id)) STRICT;
    CREATE TABLE topology_nodes (id INTEGER PRIMARY KEY, alias_of INTEGER REFERENCES topology_nodes(id)) STRICT;
    CREATE TABLE topology_identities (identity TEXT PRIMARY KEY NOT NULL, node_id INTEGER NOT NULL REFERENCES topology_nodes(id)) STRICT;
    CREATE TABLE self_observations (observer_id TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY (observer_id, observed_at)) STRICT;
    CREATE TABLE attribute_confirmations (node_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, observer_id TEXT NOT NULL, collector_id TEXT NOT NULL, collector_version TEXT NOT NULL, envelope_id TEXT NOT NULL, observed_at INTEGER NOT NULL) STRICT;
    CREATE TABLE attribute_revisions (node_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, previous_value TEXT, first_ms INTEGER NOT NULL, last_confirmed_ms INTEGER NOT NULL, PRIMARY KEY (node_id, key, first_ms)) STRICT;
    CREATE TABLE metric_series (id INTEGER PRIMARY KEY, observer_id TEXT NOT NULL, collector_id TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, unit TEXT NOT NULL, first_at INTEGER NOT NULL, UNIQUE (observer_id, collector_id, key, kind, unit)) STRICT;
    CREATE TABLE metric_samples (series_id INTEGER NOT NULL REFERENCES metric_series(id), observed_at INTEGER NOT NULL, envelope_id TEXT NOT NULL, sample_index INTEGER NOT NULL, value REAL NOT NULL, previous_value REAL, PRIMARY KEY (series_id, observed_at, envelope_id, sample_index)) STRICT;
    CREATE INDEX metric_samples_by_age ON metric_samples(observed_at);
    CREATE TABLE metric_hours (series_id INTEGER NOT NULL REFERENCES metric_series(id), hour_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (series_id, hour_at)) STRICT;
    CREATE INDEX metric_hours_by_age ON metric_hours(hour_at);

    INSERT INTO topology_nodes VALUES (1, NULL);
    INSERT INTO topology_identities VALUES ('observer:nas', 1);
    INSERT INTO self_observations VALUES ('nas', ${start + 2 * hour});
    INSERT INTO observations VALUES ('nas', 'e1', ${start + 2 * hour});
    INSERT INTO attribute_confirmations VALUES (1, 'sys.name', '"nas"', 'nas', 'network', '0.8.0', 'e1', ${start + 2 * hour});
    INSERT INTO attribute_revisions VALUES (1, 'sys.name', '"nas"', NULL, ${start + 2 * hour}, ${start + 2 * hour});
    INSERT INTO metric_series VALUES (1, 'nas', 'network', 'net.lan0.rx_bytes', 'counter', 'bytes', ${start});
    INSERT INTO metric_hours VALUES (1, ${start}, '${JSON.stringify({ kind: "counter", first: { observedAt: start, envelopeId: "h0", sampleIndex: 0, value: 10 }, last: { observedAt: start + 1000, envelopeId: "h1", sampleIndex: 0, value: 50 }, delta: 40, uncertain: true })}');
    INSERT INTO metric_samples VALUES (1, ${start + hour + 10_000}, 'e-raw-1', 0, 100, 50);
    INSERT INTO metric_samples VALUES (1, ${start + 2 * hour}, 'e-raw-2', 0, 250, 100);
  `);
  old.close();

  const at = start + 2 * hour;
  const center = await startCenter({
    adminToken: "uncertain-admin",
    databasePath,
    port: 0,
    clock: { now: () => at },
    log() {},
  });
  try {
    const request = centerRequest({ ...center, adminToken: "uncertain-admin" });
    const pull = await (await request("/api/workspace/pull")).json();
    const push = await request("/api/workspace/push", "POST", {
      state: pull.state,
      files: {
        ...pull.files,
        "lenses/mixed-delta.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "series",
  id: "mixed-delta",
  title: "Mixed delta",
  project(ctx) {
    return ctx.series({
      unit: ctx.units.bytes,
      lines: [{ label: "rx", node: ctx.self.id, metricKey: "net.lan0.rx_bytes", transform: "cumulative_delta" }],
    });
  }
} satisfies LensDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    const collection = lensResultsCollectionSchema.parse(
      await (
        await request(`/api/lens-results?scope=node&node=n00000001&at=${at}`)
      ).json(),
    );
    const mixed = collection.items.find((i) => i.lensId === "mixed-delta");
    assert.equal(mixed?.status, "insufficient");
    if (mixed?.status === "insufficient") {
      assert.equal(mixed.partial?.lines?.[0]?.status, "insufficient");
      assert.ok(mixed.partial?.lines?.[0]?.points?.length);
    }
  } finally {
    await center.close();
  }
});

void it("hydrates cohesive bucketed series and evaluates comparison lenses with provenance, stale status, and partial data", async () => {
  const start = Date.UTC(2025, 0, 1);
  const hour = 3_600_000;
  await (
    await createTestWorld({ now: start })
  ).run(async (world) => {
    const send = archivedObserver(world);
    const [baseSys] = readScenarioSamples("hybrid-home", {
      observerId: "nas",
      collectorId: "builtin:system",
    });
    const [baseNet] = readScenarioSamples("hybrid-home", {
      observerId: "nas",
      collectorId: "builtin:network",
    });
    assert.ok(baseSys && baseNet);

    // Send hourly counter samples across 3 hours (skipping hour 2 as a gap) + gauge samples.
    for (const [offsetHours, rx, tx, memAvail] of [
      [0, 1000, 500, 3_000_000],
      [1, 1900, 950, 2_000_000],
      // hour 2 intentionally skipped -> null gap bucket!
      [3, 3700, 1850, 1_000_000],
    ] as const) {
      const t = start + offsetHours * hour;
      world.clock.advance(Math.max(0, t - world.clock.now()));
      const sysEnv = structuredClone(baseSys);
      sysEnv.observedAt = t;
      sysEnv.envelopeId = `sys-${offsetHours}`;
      sysEnv.output.metrics = [
        {
          key: "sys.mem_total_bytes",
          kind: "gauge",
          unit: "bytes",
          value: 4_000_000,
        },
        {
          key: "sys.mem_avail_bytes",
          kind: "gauge",
          unit: "bytes",
          value: memAvail,
        },
      ];
      await send(sysEnv);

      const netEnv = structuredClone(baseNet);
      netEnv.observedAt = t;
      netEnv.envelopeId = `net-${offsetHours}`;
      netEnv.output.metrics = [
        { key: "net.lan0.rx_bytes", kind: "counter", unit: "bytes", value: rx },
        { key: "net.lan0.tx_bytes", kind: "counter", unit: "bytes", value: tx },
      ];
      await send(netEnv);
    }

    const at = world.clock.now();
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();

    // Reject legacy mode field and invalid bidirectional / bucket configurations via push.
    for (const [label, badSource] of [
      [
        "mode",
        `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node", kind: "series", title: "Bad mode",
  project(ctx) {
    return ctx.series({ mode: "area" as never, lines: [{ label: "x", node: ctx.self.id, metricKey: "sys.mem_avail_bytes" }] });
  }
} satisfies LensDefinition;`,
      ],
      [
        "bucket > window",
        `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node", kind: "series", title: "Bad bucket",
  project(ctx) {
    return ctx.series({ windowSeconds: 60, bucketSeconds: 120, lines: [{ label: "x", node: ctx.self.id, metricKey: "sys.mem_avail_bytes" }] });
  }
} satisfies LensDefinition;`,
      ],
      [
        "bidirectional without direction",
        `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node", kind: "series", title: "Bad bi",
  project(ctx) {
    return ctx.series({ unit: ctx.units.bitsPerSec, relation: "bidirectional", lines: [{ label: "x", node: ctx.self.id, metricKey: "net.lan0.rx_bytes" } as never] });
  }
} satisfies LensDefinition;`,
      ],
    ] as const) {
      const badPush = await request("/api/workspace/push", "POST", {
        state,
        files: { ...files, "lenses/bad.ts": badSource },
      });
      assert.equal(badPush.status, 422, `Expected 422 for ${label}`);
    }

    const push = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "lenses/hourly-traffic.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "series",
  id: "hourly-traffic",
  title: "Hourly traffic",
  project(ctx) {
    return ctx.series({
      unit: ctx.units.bitsPerSec,
      windowSeconds: 3 * 3600,
      bucketSeconds: 3600,
      relation: "bidirectional",
      capacity: 1000,
      lines: [
        { label: "RX", node: ctx.self.id, metricKey: "net.lan0.rx_bytes", transform: "delta", scale: 8, direction: "in" },
        { label: "TX", node: ctx.self.id, metricKey: "net.lan0.tx_bytes", transform: "delta", scale: 8, direction: "out" },
      ],
    });
  }
} satisfies LensDefinition;`,
        "lenses/mem-parts.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "comparison",
  id: "mem-parts",
  title: "Memory parts",
  project(ctx) {
    const nas = ctx.nodes().find((n) => n.title === "nas");
    if (!nas) return ctx.insufficient();
    const total = nas.metric("sys.mem_total_bytes");
    const avail = nas.metric("sys.mem_avail_bytes");
    const missing = nas.metric("sys.mem_cached_bytes");
    if (total !== undefined && avail !== undefined && missing === undefined) {
      return ctx.comparison({
        unit: ctx.units.bytes,
        composition: "parts",
        total,
        items: [
          { label: "Used", value: total - avail },
          { label: "Available", value: avail },
        ],
      });
    }
    return ctx.insufficient();
  }
} satisfies LensDefinition;`,
        "lenses/partial-comp.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "comparison",
  id: "partial-comp",
  title: "Partial comparison",
  project(ctx) {
    const nas = ctx.nodes().find((n) => n.title === "nas");
    if (!nas) return ctx.insufficient();
    const total = nas.metric("sys.mem_total_bytes");
    const missing = nas.metric("nonexistent.mem_cache");
    if (missing === undefined && total !== undefined) {
      return ctx.insufficient({
        unit: ctx.units.bytes,
        composition: "parts",
        total,
        items: [{ label: "Known free", value: nas.metric("sys.mem_avail_bytes") ?? 0 }],
      });
    }
    return ctx.insufficient();
  }
} satisfies LensDefinition;`,
      },
      ignoreWarnings: true,
    });
    assert.equal(push.status, 200, await push.clone().text());

    const { nodes } = await (await request("/api/nodes")).json();
    const nasId = nodes[0]!.nodeId as string;

    // Cohesive bucketed series directly in LensBlockOutcome without extra query or top-level series.
    const seriesRes = lensResultResponseSchema.parse(
      await (
        await request(
          `/api/lenses/hourly-traffic/result?node=${encodeURIComponent(nasId)}&at=${at}`,
        )
      ).json(),
    );
    assert.equal(seriesRes.item.status, "available");
    if (
      seriesRes.item.status === "available" &&
      seriesRes.item.block.kind === "series"
    ) {
      assert.equal(seriesRes.item.block.from, at - 3 * hour);
      assert.equal(seriesRes.item.block.to, at);
      assert.equal(seriesRes.item.block.bucketSeconds, 3600);
      assert.equal(seriesRes.item.block.capacity, 1000);
      assert.deepEqual(seriesRes.item.block.lines[0]?.buckets, [
        [start, start + hour, 7200],
        [start + hour, start + 2 * hour, null],
        [start + 2 * hour, start + 3 * hour, 14400],
      ]);
      assert.deepEqual(seriesRes.item.block.lines[1]?.buckets, [
        [start, start + hour, 3600],
        [start + hour, start + 2 * hour, null],
        [start + 2 * hour, start + 3 * hour, 7200],
      ]);
    }

    const globalFresh = lensResultsCollectionSchema.parse(
      await (await request(`/api/lens-results?scope=global&at=${at}`)).json(),
    );
    const memParts = globalFresh.items.find((i) => i.lensId === "mem-parts");
    assert.equal(memParts?.status, "available");
    if (
      memParts?.status === "available" &&
      memParts.block.kind === "comparison"
    ) {
      assert.equal(memParts.block.stale, false);
      assert.equal(memParts.block.total, 4_000_000);
      assert.deepEqual(memParts.block.items, [
        { label: "Used", value: 3_000_000 },
        { label: "Available", value: 1_000_000 },
      ]);
      assert.ok(
        memParts.inputs.some(
          (inp) =>
            inp.key === "sys.mem_total_bytes" &&
            inp.provenance?.observerId === "nas",
        ),
      );
    }

    const partialComp = globalFresh.items.find(
      (i) => i.lensId === "partial-comp",
    );
    assert.equal(partialComp?.status, "insufficient");
    if (partialComp?.status === "insufficient") {
      assert.equal(partialComp.partial?.total, 4_000_000);
      assert.deepEqual(partialComp.partial?.items, [
        { label: "Known free", value: 1_000_000 },
      ]);
    }

    // Advancing clock beyond 300s makes comparison lens inherit stale: true from scalar reads.
    world.clock.advance(301_000);
    const globalStale = lensResultsCollectionSchema.parse(
      await (await request("/api/lens-results?scope=global")).json(),
    );
    const staleComp = globalStale.items.find((i) => i.lensId === "mem-parts");
    assert.equal(staleComp?.status, "available");
    if (staleComp?.status === "available") {
      assert.equal(staleComp.block.stale, true);
    }
  });
});

void it("projects default billing lenses for the external cloud hosts from the hybrid-home archive", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const scenario = await loadNetworkScenario(world, "hybrid-home");
    while ((await scenario.advance()) !== undefined) {}
    const request = centerRequest(world);
    const at = world.clock.now();
    const { nodes } = await (await request("/api/nodes")).json();
    for (const [title, lensId, kind] of [
      ["relay-cn", "billing-expiry", "stat"],
      ["proxy-1", "billing-expiry", "stat"],
      ["proxy-2", "billing-expiry", "stat"],
      ["proxy-2", "billing-traffic", "meter"],
    ] as const) {
      const nodeId = nodes.find(
        (node: { title: string }) => node.title === title,
      )?.nodeId;
      assert.ok(nodeId, title);
      const result = lensResultResponseSchema.parse(
        await (
          await request(`/api/lenses/${lensId}/result?node=${title}&at=${at}`)
        ).json(),
      );
      assert.equal(result.item.status, "available", title + " " + lensId);
      if (result.item.status === "available") {
        assert.equal(result.item.block.kind, kind, title + " " + lensId);
        if (result.item.block.kind === "stat") {
          assert.deepEqual(result.item.block.unit, { kind: "countdown" });
          assert.ok(
            typeof result.item.block.value === "number" &&
              result.item.block.value > at,
            title + " expiry is in the future",
          );
        }
        if (result.item.block.kind === "meter") {
          assert.deepEqual(result.item.block.unit, { kind: "bytes" });
          assert.ok(
            result.item.block.current >= 0 && result.item.block.max > 0,
            title + " traffic stays within its quota",
          );
        }
        assert.ok(
          result.item.inputs?.some((input) => input.nodeId === nodeId),
          title + " " + lensId + " records its node inputs",
        );
      }
    }
  });
});

void it("exposes converged scoped addresses on LensNodeReader for node and global lenses across live and historical replay without polluting inputs or stale", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    const send = archivedObserver(world);
    const t1 = world.clock.now();

    await send({
      observerId: "nas",
      envelopeId: "env-nas-net-1",
      collectorId: "builtin:network",
      collectorVersion: "1.0.0",
      observedAt: t1,
      leaseMs: 300_000,
      output: {
        topology: {
          globalAddresses: [
            {
              address: "100.75.214.123",
              role: "owned",
              interface: "tailscale0",
            },
            { address: "198.51.100.10", role: "egress" },
          ],
          hostAddresses: [{ address: "172.17.0.1", interface: "docker0" }],
          lanInterfaces: [
            {
              interface: "eth0",
              address: "192.168.10.20",
              cidr: "192.168.10.0/24",
              mac: "aa:bb:cc:dd:ee:01",
            },
          ],
          neighbors: [
            {
              anchors: ["tailscale:peer-laptop"],
              name: "laptop",
              globalAddresses: ["100.64.0.99"],
              contact: { active: true, lastSeenAt: t1 },
            },
          ],
        },
      },
    });

    const t2 = t1 + 120_000;
    await send({
      observerId: "nas",
      envelopeId: "env-nas-net-2",
      collectorId: "builtin:network",
      collectorVersion: "1.0.0",
      observedAt: t2,
      leaseMs: 300_000,
      output: {
        topology: {
          globalAddresses: [
            {
              address: "100.75.214.123",
              role: "owned",
              interface: "tailscale0",
            },
            { address: "203.0.113.42", role: "egress" },
          ],
          hostAddresses: [{ address: "172.17.0.1", interface: "docker0" }],
          lanInterfaces: [
            {
              interface: "eth0",
              address: "192.168.10.20",
              cidr: "192.168.10.0/24",
              mac: "aa:bb:cc:dd:ee:01",
            },
          ],
        },
      },
    });

    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const nodeLensSource = `import type { LensDefinition, LensScopedAddress } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "table",
  id: "selected-addresses",
  title: "Selected Addresses",
  project(ctx) {
    const entries: readonly LensScopedAddress[] = ctx.self.addresses();
    if (entries.length === 0) return ctx.notApplicable();
    const rows = [...entries]
      .sort((a, b) => a.address.localeCompare(b.address))
      .map((entry) => ({
        address: entry.address,
        scope: entry.scope,
        role: entry.addressRole,
        authority: entry.claimAuthority,
        hasScopeKey: entry.scopeKey.length > 0,
      }));
    return ctx.table({
      columns: [
        { key: "address", label: "Address" },
        { key: "scope", label: "Scope" },
        { key: "role", label: "Role" },
        { key: "authority", label: "Authority" },
        { key: "hasScopeKey", label: "Scoped" },
      ],
      rows,
    });
  },
} satisfies LensDefinition;`;
    const globalLensSource = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "table",
  id: "global-egress",
  title: "Global Egress",
  project(ctx) {
    const rows = ctx.nodes().flatMap((node) =>
      node
        .addresses()
        .filter((entry) => entry.scope === "global" && entry.addressRole === "egress")
        .map((entry) => ({ node: node.title, egress: entry.address })),
    );
    return ctx.table({
      columns: [
        { key: "node", label: "Node" },
        { key: "egress", label: "Egress" },
      ],
      rows,
    });
  },
} satisfies LensDefinition;`;

    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "lenses/selected-addresses.ts": nodeLensSource,
        "lenses/global-egress.ts": globalLensSource,
      },
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());

    const liveDirectory = await (await request(`/api/nodes?at=${t2}`)).json();
    const nasId = liveDirectory.nodes.find(
      (node: { title: string }) => node.title === "nas",
    )?.nodeId;
    assert.ok(nasId);

    // Live (t2) node lens reflects updated egress, owned global, lan, and host without inputs or stale.
    const liveNodeResult = lensResultResponseSchema.parse(
      await (
        await request(
          `/api/lenses/selected-addresses/result?node=${encodeURIComponent(nasId)}&at=${t2}`,
        )
      ).json(),
    );
    assert.equal(liveNodeResult.item.status, "available");
    if (
      liveNodeResult.item.status === "available" &&
      liveNodeResult.item.block.kind === "table"
    ) {
      assert.equal(liveNodeResult.item.block.stale, false);
      assert.deepEqual(liveNodeResult.item.inputs ?? [], []);
      assert.deepEqual(liveNodeResult.item.block.rows, [
        {
          address: "100.75.214.123",
          scope: "global",
          role: "owned",
          authority: "self",
          hasScopeKey: true,
        },
        {
          address: "172.17.0.1",
          scope: "host",
          role: "owned",
          authority: "self",
          hasScopeKey: true,
        },
        {
          address: "192.168.10.20",
          scope: "lan",
          role: "owned",
          authority: "self",
          hasScopeKey: true,
        },
        {
          address: "203.0.113.42",
          scope: "global",
          role: "egress",
          authority: "self",
          hasScopeKey: true,
        },
      ]);
    }

    // Historical replay (t1) returns the earlier egress IP and also projects neighbor-claimed peer.
    const replayGlobal = lensResultsCollectionSchema.parse(
      await (await request(`/api/lens-results?scope=global&at=${t1}`)).json(),
    );
    const replayEgress = replayGlobal.items.find(
      (item) => item.lensId === "global-egress",
    );
    assert.equal(replayEgress?.status, "available");
    if (
      replayEgress?.status === "available" &&
      replayEgress.block.kind === "table"
    ) {
      assert.equal(replayEgress.block.stale, false);
      assert.deepEqual(replayEgress.inputs ?? [], []);
      assert.deepEqual(replayEgress.block.rows, [
        { node: "nas", egress: "198.51.100.10" },
      ]);
    }

    const replayDirectory = await (await request(`/api/nodes?at=${t1}`)).json();
    const neighborPeer = replayDirectory.nodes.find(
      (node: { title: string }) => node.title === "laptop",
    );
    assert.ok(neighborPeer);
    const neighborResult = lensResultResponseSchema.parse(
      await (
        await request(
          `/api/lenses/selected-addresses/result?node=${encodeURIComponent(neighborPeer.nodeId)}&at=${t1}`,
        )
      ).json(),
    );
    assert.equal(neighborResult.item.status, "available");
    if (
      neighborResult.item.status === "available" &&
      neighborResult.item.block.kind === "table"
    ) {
      assert.deepEqual(neighborResult.item.block.rows, [
        {
          address: "100.64.0.99",
          scope: "global",
          role: "owned",
          authority: "neighbor",
          hasScopeKey: true,
        },
      ]);
    }

    // Live global lens reflects updated t2 egress IP.
    const liveGlobal = lensResultsCollectionSchema.parse(
      await (await request(`/api/lens-results?scope=global&at=${t2}`)).json(),
    );
    const liveEgress = liveGlobal.items.find(
      (item) => item.lensId === "global-egress",
    );
    assert.equal(liveEgress?.status, "available");
    if (
      liveEgress?.status === "available" &&
      liveEgress.block.kind === "table"
    ) {
      assert.deepEqual(liveEgress.block.rows, [
        { node: "nas", egress: "203.0.113.42" },
      ]);
    }
  });
});

void it("enforces readonly LensNodeReader.addresses() boundaries across SDK typecheck and sandbox freeze", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    const send = archivedObserver(world);
    const t0 = world.clock.now();

    // Seed a node with no addresses yet so mutation lenses can be pushed while returning notApplicable.
    await send({
      observerId: "nas",
      envelopeId: "env-nas-sys-0",
      collectorId: "builtin:system",
      collectorVersion: "1.0.0",
      observedAt: t0,
      leaseMs: 300_000,
      output: { attributes: { "sys.hostname": "nas" } },
    });

    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();

    // 1. ProbeNodeReader must not expose addresses().
    const probeRejected = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "probes/bad-addresses.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Bad probe",
  source: "nas",
  ttlSeconds: 60,
  evaluate(ctx) {
    return ctx.up({ value: ctx.self.addresses().length });
  },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(probeRejected.status, 422);
    assert.equal((await probeRejected.json()).code, "typecheck_failed");

    // 2. AlertNodeReader must not expose addresses().
    const alertRejected = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "alerts/bad-addresses.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Bad alert",
  evaluate(ctx) {
    return ctx.self.addresses().length > 0 ? ctx.warning() : ctx.ok();
  },
} satisfies AlertDefinition;`,
      },
    });
    assert.equal(alertRejected.status, 422);
    assert.equal((await alertRejected.json()).code, "typecheck_failed");

    // 3. LensNodeReader.addresses() array and element properties are readonly at compile time.
    const readonlyArrayRejected = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "lenses/mutate-array.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "mutate-array",
  title: "Mutate Array",
  project(ctx) {
    ctx.self.addresses().push({
      address: "1.1.1.1",
      scope: "global",
      scopeKey: "global",
      addressRole: "owned",
      claimAuthority: "self",
    });
    return ctx.stat({ value: "done" });
  },
} satisfies LensDefinition;`,
      },
    });
    assert.equal(readonlyArrayRejected.status, 422);
    assert.equal((await readonlyArrayRejected.json()).code, "typecheck_failed");

    const readonlyEntryRejected = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "lenses/mutate-entry.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "mutate-entry",
  title: "Mutate Entry",
  project(ctx) {
    const first = ctx.self.addresses()[0];
    if (first) first.address = "0.0.0.0";
    return ctx.stat({ value: "done" });
  },
} satisfies LensDefinition;`,
      },
    });
    assert.equal(readonlyEntryRejected.status, 422);
    assert.equal((await readonlyEntryRejected.json()).code, "typecheck_failed");

    // 4. Bypassing TypeScript at runtime hits Object.freeze on both array and entry without corrupting state.
    const pushMutators = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "lenses/runtime-array-mutate.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "runtime-array-mutate",
  title: "Runtime Array Mutate",
  project(ctx) {
    const list = ctx.self.addresses();
    if (list.length === 0) return ctx.notApplicable();
    (list as unknown as Array<unknown>).push({ address: "1.1.1.1" });
    return ctx.stat({ value: String(list.length) });
  },
} satisfies LensDefinition;`,
        "lenses/runtime-entry-mutate.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "runtime-entry-mutate",
  title: "Runtime Entry Mutate",
  project(ctx) {
    const first = ctx.self.addresses()[0];
    if (!first) return ctx.notApplicable();
    (first as unknown as { address: string }).address = "0.0.0.0";
    return ctx.stat({ value: first.address });
  },
} satisfies LensDefinition;`,
      },
    });
    assert.equal(pushMutators.status, 200, await pushMutators.clone().text());

    const t1 = t0 + 30_000;
    await send({
      observerId: "nas",
      envelopeId: "env-nas-net-1",
      collectorId: "builtin:network",
      collectorVersion: "1.0.0",
      observedAt: t1,
      leaseMs: 300_000,
      output: {
        topology: {
          globalAddresses: [
            {
              address: "100.75.214.123",
              role: "owned",
              interface: "tailscale0",
            },
          ],
        },
      },
    });

    const directory = await (await request(`/api/nodes?at=${t1}`)).json();
    const nasId = directory.nodes.find(
      (node: { title: string }) => node.title === "nas",
    )?.nodeId;
    assert.ok(nasId);

    for (const lensId of ["runtime-array-mutate", "runtime-entry-mutate"]) {
      const result = lensResultResponseSchema.parse(
        await (
          await request(
            `/api/lenses/${lensId}/result?node=${encodeURIComponent(nasId)}&at=${t1}`,
          )
        ).json(),
      );
      assert.equal(result.item.status, "failed", lensId);
      if (result.item.status === "failed") {
        assert.equal(result.item.errorCode, "lens_evaluation_failed");
      }
    }

    const nodeDetail = await (
      await request(`/api/nodes/${encodeURIComponent(nasId)}?at=${t1}`)
    ).json();
    assert.deepEqual(
      nodeDetail.addresses.map((entry: { address: string }) => entry.address),
      ["100.75.214.123"],
    );
  });
});

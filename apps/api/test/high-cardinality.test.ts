import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  checkResultsCollectionSchema,
  lensResultsCollectionSchema,
  metricSampleResponseSchema,
  metricWindowSchema,
  nodeDirectoryListSchema,
  nodeDirectoryWithStatusSchema,
  nodeSurfaceSchema,
  topologyGraphSchema,
  topologyWithStatusAndCheckLinksSchema,
} from "@enoki/core";
import { loadHighCardinalityNetwork } from "@enoki/test-scenarios";

void it(
  "projects complete cloned captures with all four online states and simultaneous conflicts",
  { timeout: 120000 },
  async (t) => {
    await (
      await createTestWorld()
    ).run(async (world) => {
      const setupStarted = performance.now();
      const at = await loadHighCardinalityNetwork(world);
      t.diagnostic(
        `Replayed the captures and billing cycle in ${Math.round(performance.now() - setupStarted)} ms`,
      );
      async function read(path: string) {
        const started = performance.now();
        const response = await fetch(new URL(path, world.url), {
          headers: { Authorization: "Bearer " + world.adminToken },
          signal: AbortSignal.timeout(5000),
        });
        assert.equal(response.status, 200, path);
        const data: unknown = await response.json();
        const elapsed = Math.round(performance.now() - started);
        assert.ok(elapsed < 5000, path);
        t.diagnostic(`${path} returned in ${elapsed} ms`);
        return data;
      }
      const graph = topologyGraphSchema.parse(await read("/api/topology"));
      const surface = topologyWithStatusAndCheckLinksSchema.parse(
        await read("/api/topology?include=status,checkLinks"),
      );
      assert.deepEqual(
        graph.nodes.map((n) => n.nodeId),
        surface.nodes.map((n) => n.nodeId),
      );
      assert.ok(surface.nodes.length >= 40);
      assert.deepEqual(
        new Set(surface.nodes.map((n) => n.onlineState)),
        new Set(["up", "asleep", "offline", "unmanaged"]),
      );
      assert.deepEqual(
        new Set(
          surface.nodes.flatMap((n) => n.topologyConflicts.map((c) => c.kind)),
        ),
        new Set(["address", "anchor", "parent"]),
      );
      assert.ok(surface.nodes.some((n) => n.parentId));
      assert.ok(surface.checkLinks.length >= 15);
      const allChecks = checkResultsCollectionSchema.parse(
        await read(`/api/check-results?at=${at}`),
      );
      const local = allChecks.items.filter((c) => c.targetId === undefined);
      assert.ok(local.length >= 15);
      for (const check of local) {
        assert.equal(check.status, "evaluated", check.name);
        if (check.status === "evaluated")
          assert.equal(check.verdict.state, "up", check.name);
      }
      const offline = surface.nodes.find((node) => node.title === "relay-cn-1");
      assert.ok(offline?.onlineState === "offline");
      assert.ok(
        surface.checkLinks.some((link) => link.targetId === offline.nodeId),
      );
      for (const link of surface.checkLinks) {
        assert.notEqual(link.sourceId, link.targetId);
        assert.equal(link.status, "evaluated", link.name);
        if (link.status === "evaluated") {
          assert.equal(
            link.verdict.state,
            link.targetId === offline.nodeId ? "down" : "up",
            link.name,
          );
        }
      }

      const meter = surface.nodes.find((n) => n.title === "proxy-2-9");
      assert.ok(meter);
      const hour = 3_600_000;
      const quarter = hour / 4;
      for (const [query, from, count, expected] of [
        [
          "monthlyResetDayAttr=billing.reset_day",
          Date.UTC(2025, 0, 20),
          2929,
          29278,
        ],
        ["windowSeconds=864000", at - 240 * hour, 961, 9598],
      ] as const) {
        const result = await read(
          `/api${meter.href}/metrics/net.lan0.rx_bytes?${query}`,
        );
        const w = metricWindowSchema.parse(result);
        assert.equal(w.status, "available");
        assert.deepEqual(w.gaps, []);
        assert.deepEqual([w.from, w.to, w.delta], [from, at, expected]);
        assert.equal(w.segments.length, 1);
        const [raw] = w.segments;
        assert.ok(raw?.granularity === "raw");
        assert.deepEqual(
          [raw.from, raw.to, raw.points.length],
          [from, at, count],
        );
        for (const [i, p] of raw.points.entries()) {
          assert.equal(p.observedAt, from + i * quarter);
          assert.equal(
            p.delta,
            p.observedAt === Date.UTC(2025, 1, 11)
              ? 5
              : p.observedAt === Date.UTC(2025, 1, 15)
                ? 3
                : 10,
          );
        }
      }
      const checkResults = checkResultsCollectionSchema.parse(
        await read("/api/check-results?include=recent,uptime"),
      );
      const heartbeatItem = checkResults.items.find(
        (c) => c.name === "Backup interface counter",
      );
      const heartbeat = heartbeatItem?.uptime;
      assert.ok(heartbeat && heartbeat.counts.up >= 2930);
      const globalLenses = lensResultsCollectionSchema.parse(
        await read("/api/lens-results?scope=global&include=series,fallback"),
      );
      assert.deepEqual(globalLenses.items, []);
      const directory = nodeDirectoryListSchema.parse(await read("/api/nodes"));
      assert.deepEqual(
        directory.nodes.map((n) => n.nodeId),
        surface.nodes.map((n) => n.nodeId),
      );
      const matrix = nodeDirectoryWithStatusSchema.parse(
        await read("/api/nodes?include=status"),
      );
      assert.deepEqual(matrix.nodes, surface.nodes);
      const offlineDetail = nodeSurfaceSchema.parse(
        await read(`/api${offline.href}?at=${at}`),
      );
      assert.equal(offlineDetail.onlineState, offline.onlineState);
      assert.equal(offlineDetail.nodeIndicator, offline.nodeIndicator);
      assert.deepEqual(
        checkResults.items.map((c) => c.checkId).sort(),
        allChecks.items.map((c) => c.checkId).sort(),
      );
      // On an ordinary full day, 96 quarter-hour observations and six
      // four-hour maintenance sweeps each produce a real rule evaluation.
      for (const day of [Date.UTC(2025, 0, 25), Date.UTC(2025, 1, 16)]) {
        assert.deepEqual(heartbeat.days.find((d) => d.from === day)?.counts, {
          up: 102,
          down: 0,
          degraded: 0,
          unknown: 0,
        });
      }
      // Exercise default node-scoped series lenses and push high-cardinality global
      // bucketed series, multi-series, and 40+ node comparison lenses before advancing the clock.
      const defaultNodeSeries = lensResultsCollectionSchema.parse(
        await read(`/api/lens-results?scope=node&at=${at}&kinds=series`),
      );
      assert.ok(defaultNodeSeries.items.length > 0);
      t.diagnostic(
        `defaultNodeSeries evaluated ${defaultNodeSeries.items.length} applicable node cards`,
      );
      const pullRes = await fetch(new URL("/api/workspace/pull", world.url), {
        headers: { Authorization: "Bearer " + world.adminToken },
      });
      assert.equal(pullRes.status, 200);
      const pulled = (await pullRes.json()) as {
        state: unknown;
        files: Record<string, string>;
      };
      const pushRes = await fetch(new URL("/api/workspace/push", world.url), {
        method: "POST",
        headers: {
          Authorization: "Bearer " + world.adminToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          state: pulled.state,
          allowUnobserved: true,
          files: {
            ...pulled.files,
            "lenses/hc-billing-daily.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  title: "High-cardinality 30d daily billing throughput",
  project(ctx) {
    return ctx.series({
      unit: ctx.units.bitsPerSec,
      windowSeconds: 30 * 86_400,
      bucketSeconds: 86_400,
      lines: [
        {
          label: ${JSON.stringify(meter.title)},
          node: ${JSON.stringify(meter.nodeId)},
          metricKey: "net.lan0.rx_bytes",
          transform: "delta",
          scale: 8,
        },
      ],
    });
  },
} satisfies LensDefinition;`,
            "lenses/hc-billing-hourly.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  title: "High-cardinality hourly multi-transform series",
  project(ctx) {
    return ctx.series({
      unit: ctx.units.bitsPerSec,
      windowSeconds: 86_400,
      bucketSeconds: 3600,
      lines: [
        {
          label: "Hourly RX delta",
          node: ${JSON.stringify(meter.nodeId)},
          metricKey: "net.lan0.rx_bytes",
          transform: "delta",
          scale: 8,
        },
        {
          label: "Hourly RX rate",
          node: ${JSON.stringify(meter.nodeId)},
          metricKey: "net.lan0.rx_bytes",
          transform: "rate",
          scale: 8,
        },
      ],
    });
  },
} satisfies LensDefinition;`,
            "lenses/hc-multi-series.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  title: "High-cardinality multi-node memory series",
  project(ctx) {
    const active = ctx
      .nodes()
      .filter(
        (node) =>
          node.onlineState === "up" &&
          node.metric("sys.mem_avail_bytes") !== undefined,
      );
    if (active.length === 0) return ctx.notApplicable();
    return ctx.series({
      unit: ctx.units.bytes,
      windowSeconds: 86_400,
      bucketSeconds: 3600,
      lines: active.map((node) => ({
        label: node.title,
        node: node.id,
        metricKey: "sys.mem_avail_bytes",
        transform: "raw",
      })),
    });
  },
} satisfies LensDefinition;`,
            "lenses/hc-fleet-comparison.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "comparison",
  title: "High-cardinality fleet memory comparison",
  project(ctx) {
    const missing = [];
    const items = [];
    for (const node of ctx.nodes()) {
      const val = node.metric("sys.mem_avail_bytes");
      if (val === undefined) {
        missing.push(node.id);
        items.push({ label: node.title });
      } else {
        items.push({ label: node.title, value: val });
      }
    }
    if (missing.length > 0) {
      return ctx.insufficient({
        unit: ctx.units.bytes,
        composition: "independent",
        items,
      });
    }
    return ctx.comparison({
      unit: ctx.units.bytes,
      composition: "independent",
      items: items.map((item) => ({
        label: item.label,
        value: item.value!,
      })),
    });
  },
} satisfies LensDefinition;`,
          },
        }),
      });
      assert.equal(pushRes.status, 200, await pushRes.clone().text());

      const hcGlobal = lensResultsCollectionSchema.parse(
        await read(`/api/lens-results?scope=global&at=${at}&include=series`),
      );
      const dailyCard = hcGlobal.items.find(
        (item) => item.lensId === "hc-billing-daily",
      );
      assert.ok(dailyCard && dailyCard.status === "available");
      assert.equal(dailyCard.block.kind, "series");
      if (dailyCard.block.kind === "series") {
        assert.equal(dailyCard.block.bucketSeconds, 86_400);
        assert.equal(dailyCard.block.lines.length, 1);
        const [line] = dailyCard.block.lines;
        assert.ok(line && line.status === "available" && line.buckets);
        assert.equal(line.buckets.length, 30);
        const dayMs = 86_400_000;
        const winFrom = at - 30 * dayMs;
        for (const [idx, bucket] of line.buckets.entries()) {
          const expected =
            idx === 21 ? 955 * 8 : idx === 25 ? 953 * 8 : 960 * 8;
          assert.deepEqual(bucket, [
            winFrom + idx * dayMs,
            winFrom + (idx + 1) * dayMs,
            expected,
          ]);
        }
      }
      const projectedDaily = hcGlobal.series?.find(
        (s) => s.lensId === "hc-billing-daily",
      );
      assert.ok(projectedDaily && projectedDaily.lines[0]);
      assert.equal(projectedDaily.lines[0].points.length, 30);
      assert.deepEqual(projectedDaily.lines[0].points[21], [
        at - 9 * 86_400_000,
        955 * 8,
      ]);
      assert.deepEqual(projectedDaily.lines[0].points[25], [
        at - 5 * 86_400_000,
        953 * 8,
      ]);

      const hourlyCard = hcGlobal.items.find(
        (item) => item.lensId === "hc-billing-hourly",
      );
      assert.ok(hourlyCard && hourlyCard.status === "available");
      assert.equal(hourlyCard.block.kind, "series");
      if (hourlyCard.block.kind === "series") {
        assert.equal(hourlyCard.block.lines.length, 2);
        const [deltaLine, rateLine] = hourlyCard.block.lines;
        assert.equal(deltaLine?.buckets?.length, 24);
        assert.equal(rateLine?.buckets?.length, 24);
        for (const bucket of deltaLine.buckets) {
          assert.equal(bucket[2], 40 * 8);
        }
        for (const bucket of rateLine.buckets) {
          assert.equal(bucket[2], (40 * 8) / 3600);
        }
      }

      const multiCard = hcGlobal.items.find(
        (item) => item.lensId === "hc-multi-series",
      );
      assert.ok(
        multiCard &&
          (multiCard.status === "available" ||
            multiCard.status === "insufficient"),
      );
      const multiLines =
        multiCard.status === "available"
          ? multiCard.block.kind === "series"
            ? multiCard.block.lines
            : []
          : (multiCard.partial?.lines ?? []);
      assert.ok(
        multiLines.length >= 10,
        `Expected >= 10 active memory lines, got ${multiLines.length}`,
      );
      for (const line of multiLines) {
        assert.equal(line.buckets?.length, 24);
      }
      t.diagnostic(
        `hc-multi-series hydrated ${multiLines.length} node lines x 24 hourly buckets (status=${multiCard.status})`,
      );

      const comparisonCard = hcGlobal.items.find(
        (item) => item.lensId === "hc-fleet-comparison",
      );
      assert.ok(comparisonCard);
      const fleetItems =
        comparisonCard.status === "available"
          ? comparisonCard.block.kind === "comparison"
            ? comparisonCard.block.items
            : []
          : comparisonCard.status === "insufficient"
            ? (comparisonCard.partial?.items ?? [])
            : [];
      assert.ok(
        fleetItems.length >= 40,
        `Expected >= 40 fleet comparison items, got ${fleetItems.length}`,
      );
      assert.ok(
        fleetItems.filter(
          (entry) => "value" in entry && typeof entry.value === "number",
        ).length >= 10,
      );
      t.diagnostic(
        `hc-fleet-comparison evaluated ${fleetItems.length} nodes (status=${comparisonCard.status})`,
      );
      // Run a maintenance sweep six days later with the full fleet and all checks installed.
      // All 30 days of billing samples remain lossless raw under the 365-day retention policy.
      const sweepStarted = performance.now();
      world.clock.advance(6 * 24 * hour);
      const sweepMs = Math.round(performance.now() - sweepStarted);
      assert.ok(sweepMs < 5000, "Fleet maintenance exceeded five seconds");
      t.diagnostic(
        `Fleet maintenance advanced the retention clock by six days in ${sweepMs} ms`,
      );
      const afterSweep = metricWindowSchema.parse(
        await read(
          `/api${meter.href}/metrics/net.lan0.rx_bytes?at=${at}&monthlyResetDayAttr=billing.reset_day`,
        ),
      );
      assert.equal(afterSweep.delta, 29278);
      assert.deepEqual(afterSweep.gaps, []);
      assert.equal(afterSweep.segments.length, 1);
      const [rawAfter] = afterSweep.segments;
      assert.ok(rawAfter?.granularity === "raw");
      assert.equal(rawAfter.points.length, 2929);
      const resetPoint = rawAfter.points.find(
        (p) => p.observedAt === Date.UTC(2025, 1, 15),
      );
      assert.ok(resetPoint);
      assert.equal(resetPoint.delta, 3);
      const resetSample = metricSampleResponseSchema.parse(
        await read(
          `/api${meter.href}/metrics/net.lan0.rx_bytes/samples/${resetPoint.sampleRef}`,
        ),
      );
      assert.equal(resetSample.value, 3);
      assert.equal(resetSample.delta, 3);
      const replayed = checkResultsCollectionSchema.parse(
        await read(`/api/check-results?at=${at}&include=recent,uptime`),
      );
      const retained = replayed.items.find(
        (c) => c.checkId === heartbeatItem?.checkId,
      )?.uptime;
      assert.deepEqual(retained, heartbeat);
      const expired = topologyWithStatusAndCheckLinksSchema.parse(
        await read("/api/topology?include=status,checkLinks"),
      );
      assert.ok(
        expired.nodes.filter((n) => n.onlineState === "up").length <
          surface.nodes.filter((n) => n.onlineState === "up").length,
      );
      const historical = topologyWithStatusAndCheckLinksSchema.parse(
        await read("/api/topology?at=" + at + "&include=status,checkLinks"),
      );
      assert.deepEqual(historical, surface);
      t.diagnostic(
        `${surface.nodes.length} nodes, ${surface.lanScopes.length} LAN domains, ${local.length} local checks, ${surface.checkLinks.length} cross-node checks, ${heartbeat.counts.up} passing counter evaluations`,
      );
    });
  },
);

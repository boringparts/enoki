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

import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  metricWindowSchema,
  globalSurfaceSchema,
  fleetSurfaceSchema,
  topologySurfaceSchema,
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
      const surface = topologySurfaceSchema.parse(await read("/api/topology"));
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
      const local = surface.nodes
        .flatMap((n) => n.checks)
        .filter((c) => c.targetId === undefined);
      assert.ok(local.length >= 15);
      for (const check of local)
        assert.equal(check.verdict.state, "up", check.name);
      const offline = surface.nodes.find((node) => node.title === "relay-cn-1");
      assert.ok(offline?.onlineState === "offline");
      assert.ok(
        surface.checkLinks.some((link) => link.targetId === offline.nodeId),
      );
      for (const link of surface.checkLinks) {
        assert.notEqual(link.sourceId, link.targetId);
        assert.equal(
          link.verdict.state,
          link.targetId === offline.nodeId ? "down" : "up",
          link.name,
        );
      }

      const meter = surface.nodes.find((n) => n.title === "proxy-2-9");
      assert.ok(meter);
      const hour = 3_600_000;
      const cutoff = at - 7 * 24 * hour;
      for (const [query, from, hours, expected] of [
        [
          "monthlyResetDayAttr=billing.reset_day",
          Date.UTC(2025, 0, 20),
          564,
          29278,
        ],
        ["windowSeconds=864000", at - 240 * hour, 72, 9598],
      ] as const) {
        const result = await read(
          `/api${meter.href}/metrics/net.lan0.rx_bytes?${query}`,
        );
        const w = metricWindowSchema.parse(result);
        assert.equal(w.status, "available");
        assert.deepEqual(w.gaps, []);
        assert.deepEqual([w.from, w.to, w.delta], [from, at, expected]);
        assert.equal(w.segments.length, 2);
        const [old, raw] = w.segments;
        assert.ok(old?.granularity === "hour" && raw?.granularity === "raw");
        assert.deepEqual(
          [old.from, old.to, old.points.length],
          [from, cutoff, hours],
        );
        assert.deepEqual(
          [raw.from, raw.to, raw.points.length],
          [cutoff, at, 673],
        );
        for (const [i, p] of old.points.entries()) {
          assert.equal(p.from, from + i * hour);
          assert.equal(p.delta, p.from === Date.UTC(2025, 1, 11) ? 35 : 40);
        }
        for (const [i, p] of raw.points.entries()) {
          assert.equal(p.observedAt, cutoff + (i * hour) / 4);
          assert.equal(
            p.delta,
            p.observedAt === Date.UTC(2025, 1, 15) ? 3 : 10,
          );
        }
      }
      const global = globalSurfaceSchema.parse(await read("/api/global"));
      assert.deepEqual(
        global.nodes.map((n) => n.nodeId),
        surface.nodes.map((n) => n.nodeId),
      );
      const heartbeat = global.uptime?.find(
        (c) => c.name === "Backup interface counter",
      );
      assert.ok(heartbeat && heartbeat.counts.up >= 2930);
      const matrix = fleetSurfaceSchema.parse(await read("/api/nodes"));
      assert.deepEqual(matrix.nodes, surface.nodes);
      assert.deepEqual(
        global.uptime?.map((c) => c.checkId).sort(),
        surface.nodes.flatMap((n) => n.checks.map((c) => c.checkId)).sort(),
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
      // Run a retention sweep with the full fleet and all checks installed.
      // Six more days, including the second counter reset, move into SQLite's hourly tier.
      const sweepStarted = performance.now();
      world.clock.advance(6 * 24 * hour);
      const sweepMs = Math.round(performance.now() - sweepStarted);
      assert.ok(sweepMs < 5000, "Fleet maintenance exceeded five seconds");
      t.diagnostic(
        `Fleet maintenance advanced the raw retention boundary by six days in ${sweepMs} ms`,
      );
      const afterSweep = metricWindowSchema.parse(
        await read(
          `/api${meter.href}/metrics/net.lan0.rx_bytes?at=${at}&monthlyResetDayAttr=billing.reset_day`,
        ),
      );
      assert.equal(afterSweep.delta, 29278);
      assert.deepEqual(afterSweep.gaps, []);
      const [hoursAfter, rawAfter] = afterSweep.segments;
      assert.ok(
        hoursAfter?.granularity === "hour" && rawAfter?.granularity === "raw",
      );
      assert.equal(hoursAfter.points.length, 708);
      assert.equal(rawAfter.points.length, 97);
      assert.equal(
        hoursAfter.points.find((p) => p.from === Date.UTC(2025, 1, 15))?.delta,
        33,
      );
      const replayed = globalSurfaceSchema.parse(
        await read("/api/global?at=" + at),
      );
      const retained = replayed.uptime?.find(
        (c) => c.checkId === heartbeat.checkId,
      );
      assert.deepEqual(retained, heartbeat);
      const expired = topologySurfaceSchema.parse(await read("/api/topology"));
      assert.ok(
        expired.nodes.filter((n) => n.onlineState === "up").length <
          surface.nodes.filter((n) => n.onlineState === "up").length,
      );
      const historical = topologySurfaceSchema.parse(
        await read("/api/topology?at=" + at),
      );
      assert.deepEqual(historical, surface);
      t.diagnostic(
        `${surface.nodes.length} nodes, ${surface.lanScopes.length} LAN domains, ${local.length} local checks, ${surface.checkLinks.length} cross-node checks, ${heartbeat.counts.up} passing counter evaluations`,
      );
    });
  },
);

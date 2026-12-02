import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  caseSurfaceSchema,
  globalSurfaceSchema,
  topologySurfaceSchema,
  timelineSurfaceSchema,
} from "@enoki/core";
import {
  loadNetworkScenario,
  loadScenarioContent,
  loadScenarioHistory,
  readScenarioSamples,
} from "@enoki/test-scenarios";

import { centerRequest, metric } from "./center.ts";

void it("follows the gateway VIP and retains its investigation through failover and split brain", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const scenario = await loadNetworkScenario(world, "bypass-gateway");
    await loadScenarioContent(world, "bypass-gateway");
    const request = centerRequest(world);
    const topology = async () =>
      topologySurfaceSchema.parse(
        await (await request("/api/topology")).json(),
      );
    for (const [title, state] of [
      ["Primary router", "up"],
      ["Bypass router", "degraded"],
    ] as const) {
      if (title === "Bypass router") await scenario.advance();
      const graph = await topology();
      const owner = graph.nodes.find((n) => n.title === title);
      assert.ok(owner);
      if (title === "Primary router") {
        const samples = readScenarioSamples(
          "bypass-gateway",
          {
            collectorId: "builtin:system",
            observerId: "router",
          },
          scenario.startAt,
        );
        const system = samples
          .filter((e) => e.observedAt <= scenario.baselineAt)
          .at(-1);
        assert.ok(system);
        const dashboard = globalSurfaceSchema.parse(
          await (await request("/api/global")).json(),
        );
        const routes = dashboard.blocks.find(
          (b) => b.title === "客户端默认网关",
        );
        assert.ok(routes?.kind === "table");
        assert.deepEqual(
          Object.fromEntries(
            routes.rows.map((row) => [row.client, row.gateway]),
          ),
          { "Primary client": "192.168.2.1", "Bypass client": "192.168.2.2" },
        );
        assert.partialDeepStrictEqual(
          dashboard.blocks.find((b) => b.title === "主路由闪存"),
          {
            kind: "meter",
            current: metric(system, "sys.disk_used_bytes"),
            max: metric(system, "sys.disk_total_bytes"),
            unit: "bytes",
          },
        );
      }
      assert.partialDeepStrictEqual(
        graph.checkLinks.find((l) => l.checkId === "gateway-vip"),
        {
          targetId: owner.nodeId,
          verdict: { state },
        },
      );
    }
    await scenario.advance();
    const graph = await topology();
    for (const title of ["Primary router", "Bypass router"]) {
      const router = graph.nodes.find((n) => n.title === title);
      assert.ok(router);
      assert.equal(router.nodeIndicator, "critical");
      assert.ok(
        router.topologyConflicts.some(
          (c) => c.kind === "address" && c.address === "192.168.2.254",
        ),
      );
    }
    for (const expected of ["up", "unknown", "up"]) {
      assert.ok(await scenario.advance());
      const current = await topology();
      const client = current.nodes.find((n) => n.title === "Bypass client");
      assert.ok(client);
      assert.equal(
        client.checks.find((c) => c.checkId === "carrier")?.verdict.state,
        expected,
      );
      const upstream = current.checkLinks.find((l) => l.checkId === "upstream");
      assert.equal(upstream?.sourceId, client.nodeId);
      assert.equal(upstream?.verdict.state, expected);
    }
    const bypass = graph.nodes.find((n) => n.title === "Bypass router");
    assert.ok(bypass?.guardrail?.pointer.length);
    const cases = caseSurfaceSchema.parse(
      await (await request("/api/cases")).json(),
    );
    assert.ok(
      cases.cases.some(
        (c) =>
          c.title === "旁路切换时网关冲突" && c.nodeIds.includes(bypass.nodeId),
      ),
    );
  });
});

void it("checks host memory and both guests and compares their observed resources", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    await loadNetworkScenario(world, "all-in-one");
    await loadScenarioContent(world, "all-in-one");
    const request = centerRequest(world);
    const graph = topologySurfaceSchema.parse(
      await (await request("/api/topology")).json(),
    );
    const host = graph.nodes.find((n) => n.title === "Virtualization host");
    assert.ok(host);
    assert.partialDeepStrictEqual(
      host.checks.find((c) => c.checkId === "host-memory"),
      {
        verdict: { state: "up" },
      },
    );
    for (const title of ["Virtual router", "Virtual NAS"]) {
      const guest = graph.nodes.find((n) => n.title === title);
      assert.ok(guest);
      assert.ok(
        graph.checkLinks.some(
          (l) =>
            l.sourceId === host.nodeId &&
            l.targetId === guest.nodeId &&
            l.verdict.state === "up",
        ),
      );
    }
    const dashboard = globalSurfaceSchema.parse(
      await (await request("/api/global")).json(),
    );
    const resources = dashboard.blocks.find(
      (b) => b.title === "宿主与来宾资源",
    );
    assert.ok(resources?.kind === "table");
    assert.deepEqual(
      new Set(resources.rows.map((r) => r.node)),
      new Set(["Virtual NAS", "Virtual router", "Virtualization host"]),
    );
    for (const row of resources.rows)
      assert.ok(Number(row.memoryAvailable) > 0);
    world.clock.advance(120_000);
    const expired = topologySurfaceSchema.parse(
      await (await request("/api/topology")).json(),
    );
    assert.equal(
      expired.nodes
        .find((n) => n.nodeId === host.nodeId)
        ?.checks.find((c) => c.checkId === "host-memory")?.verdict.state,
      "unknown",
    );
    const links = expired.checkLinks.filter((l) => l.sourceId === host.nodeId);
    assert.equal(links.length, 3);
    assert.ok(links.every((l) => l.verdict.state === "unknown"));
  });
});

void it("replays the proxy's region drift under both standards across a center restart", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const [, baseline, , drift, revised] = await loadScenarioHistory(
      world,
      "hybrid-home",
    );
    assert.ok(
      baseline && drift && revised && baseline < drift && drift < revised,
    );
    await world.restart();
    const request = centerRequest(world);
    for (const [at, region, state] of [
      [baseline, "JP", "up"],
      [drift, "CN", "degraded"],
      [revised, "CN", "up"],
    ] as const) {
      const graph = topologySurfaceSchema.parse(
        await (await request(`/api/topology?at=${at}`)).json(),
      );
      const router = graph.nodes.find((n) => n.title === "router");
      const proxy = graph.nodes.find((n) => n.title === "proxy-1");
      assert.ok(router && proxy);
      for (const family of ["v4", "v6"])
        assert.equal(
          router.attributes[`probe.proxy-1.${family}.region`],
          region,
        );
      assert.partialDeepStrictEqual(
        graph.checkLinks.find((l) => l.checkId === "proxy-1-region"),
        {
          sourceId: router.nodeId,
          targetId: proxy.nodeId,
          verdict: { state },
        },
      );
    }
    const timeline = timelineSurfaceSchema.parse(
      await (
        await request(`/api/timeline?from=${baseline}&at=${revised}&limit=1000`)
      ).json(),
    );
    const changes = timeline.events.filter(
      (e) => e.kind === "transitionEvent" && e.checkId === "proxy-1-region",
    );
    for (const [cause, before, after] of [
      ["realityChange", "up", "degraded"],
      ["standardChange", "degraded", "up"],
    ] as const)
      assert.ok(
        changes.some(
          (e) =>
            e.kind === "transitionEvent" &&
            e.transitionCause === cause &&
            e.before?.state === before &&
            e.after.state === after,
        ),
      );
  });
});

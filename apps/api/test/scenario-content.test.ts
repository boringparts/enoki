import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  caseIndexListSchema,
  caseSurfaceSchema,
  fallbackSeriesResponseSchema,
  lensCatalogResponseSchema,
  lensDefinitionResponseSchema,
  lensResultResponseSchema,
  lensResultsCollectionSchema,
  nodeSurfaceSchema,
  topologyWithStatusAndCheckLinksSchema,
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
      topologyWithStatusAndCheckLinksSchema.parse(
        await (await request("/api/topology?include=status,checkLinks")).json(),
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
        const dashboard = lensResultsCollectionSchema.parse(
          await (
            await request(
              "/api/lens-results?scope=global&include=series,fallback",
            )
          ).json(),
        );
        const blocks = dashboard.items.flatMap((item) =>
          item.status === "available" ? [item.block] : [],
        );
        const routes = blocks.find((b) => b.title === "客户端默认网关");
        assert.ok(routes?.kind === "table");
        assert.deepEqual(
          Object.fromEntries(
            routes.rows.map((row) => [row.client, row.gateway]),
          ),
          { "Primary client": "192.168.2.1", "Bypass client": "192.168.2.2" },
        );
        assert.partialDeepStrictEqual(
          blocks.find((b) => b.title === "主路由闪存"),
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
      const clientRef = current.nodes.find((n) => n.title === "Bypass client");
      assert.ok(clientRef);
      const client = nodeSurfaceSchema.parse(
        await (await request(`/api/nodes/${clientRef.nodeId}`)).json(),
      );
      const carrier = client.checks.find((c) => c.checkId === "carrier");
      assert.equal(carrier?.status, "evaluated");
      if (carrier?.status === "evaluated")
        assert.equal(carrier.verdict.state, expected);
      const upstream = current.checkLinks.find((l) => l.checkId === "upstream");
      assert.equal(upstream?.sourceId, clientRef.nodeId);
      assert.equal(upstream?.status, "evaluated");
      if (upstream?.status === "evaluated")
        assert.equal(upstream.verdict.state, expected);
    }
    const bypassRef = graph.nodes.find((n) => n.title === "Bypass router");
    assert.ok(bypassRef);
    const bypass = nodeSurfaceSchema.parse(
      await (await request(`/api/nodes/${bypassRef.nodeId}`)).json(),
    );
    assert.ok(bypass.guardrail?.pointer.length);
    const cases = caseIndexListSchema.parse(
      await (await request("/api/cases")).json(),
    );
    assert.ok(
      cases.cases.some(
        (c) =>
          c.title === "旁路切换时网关冲突" && c.nodeIds.includes(bypass.nodeId),
      ),
    );
    const expandedCases = caseSurfaceSchema.parse(
      await (await request("/api/cases?include=entries,resolution")).json(),
    );
    assert.ok(expandedCases.cases.some((c) => c.entries.length > 0));
  });
});

void it("checks host memory and both guests and compares their observed resources", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    await loadNetworkScenario(world, "all-in-one");
    await loadScenarioContent(world, "all-in-one");
    const request = centerRequest(world);
    const graph = topologyWithStatusAndCheckLinksSchema.parse(
      await (await request("/api/topology?include=status,checkLinks")).json(),
    );
    const hostRef = graph.nodes.find((n) => n.title === "Virtualization host");
    assert.ok(hostRef);
    const host = nodeSurfaceSchema.parse(
      await (await request(`/api/nodes/${hostRef.nodeId}`)).json(),
    );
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
            l.status === "evaluated" &&
            l.verdict.state === "up",
        ),
      );
    }
    const dashboard = lensResultsCollectionSchema.parse(
      await (
        await request("/api/lens-results?scope=global&include=series,fallback")
      ).json(),
    );
    const resources = dashboard.items
      .flatMap((item) => (item.status === "available" ? [item.block] : []))
      .find((b) => b.title === "宿主与来宾资源");
    assert.ok(resources?.kind === "table");
    assert.deepEqual(
      new Set(resources.rows.map((r) => r.node)),
      new Set(["Virtual NAS", "Virtual router", "Virtualization host"]),
    );
    for (const row of resources.rows)
      assert.ok(Number(row.memoryAvailable) > 0);
    world.clock.advance(120_000);
    const expired = topologyWithStatusAndCheckLinksSchema.parse(
      await (await request("/api/topology?include=status,checkLinks")).json(),
    );
    const expiredHost = nodeSurfaceSchema.parse(
      await (await request(`/api/nodes/${host.nodeId}`)).json(),
    );
    const expiredHostCheck = expiredHost.checks.find(
      (c) => c.checkId === "host-memory",
    );
    assert.equal(expiredHostCheck?.status, "evaluated");
    if (expiredHostCheck?.status === "evaluated")
      assert.equal(expiredHostCheck.verdict.state, "unknown");
    const links = expired.checkLinks.filter((l) => l.sourceId === host.nodeId);
    assert.equal(links.length, 3);
    assert.ok(
      links.every(
        (l) => l.status === "evaluated" && l.verdict.state === "unknown",
      ),
    );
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
      const graph = topologyWithStatusAndCheckLinksSchema.parse(
        await (
          await request(`/api/topology?at=${at}&include=status,checkLinks`)
        ).json(),
      );
      const routerRef = graph.nodes.find((n) => n.title === "router");
      const proxy = graph.nodes.find((n) => n.title === "proxy-1");
      assert.ok(routerRef && proxy);
      const router = nodeSurfaceSchema.parse(
        await (await request(`/api/nodes/${routerRef.nodeId}?at=${at}`)).json(),
      );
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

    // Verify all 4 split hybrid-home global single-card lenses with real readings, columns, and legends.
    const catalog = lensCatalogResponseSchema.parse(
      await (await request("/api/lenses?scope=global")).json(),
    );
    assert.deepEqual(
      catalog.lenses.map((l) => l.lensId),
      ["proxy-regions", "proxy-traffic", "relay-certificate", "router-flash"],
    );
    const globalLenses = lensResultsCollectionSchema.parse(
      await (
        await request(
          `/api/lens-results?at=${drift}&scope=global&include=series,fallback`,
        )
      ).json(),
    );
    const globalBlocks = globalLenses.items.flatMap((item) =>
      item.status === "available" ? [item.block] : [],
    );
    assert.ok(
      globalBlocks.some(
        (b) =>
          b.kind === "stat" &&
          b.title === "中继证书剩余天数" &&
          Number(b.value) > 0,
      ),
    );
    const flash = globalBlocks.find((b) => b.title === "家庭路由器闪存");
    assert.ok(flash?.kind === "meter" && flash.max > 0 && flash.current > 0);
    const regions = globalBlocks.find((b) => b.title === "代理出口地区");
    assert.ok(regions?.kind === "table");
    assert.deepEqual(regions.columns, [
      { key: "proxy", label: "代理" },
      { key: "v4", label: "IPv4" },
      { key: "v6", label: "IPv6" },
    ]);
    assert.partialDeepStrictEqual(
      regions.rows.find((r) => r.proxy === "proxy-1"),
      { proxy: "proxy-1", v4: "CN", v6: "CN" },
    );
    const trafficDef = lensDefinitionResponseSchema.parse(
      await (await request("/api/lenses/proxy-traffic")).json(),
    );
    assert.equal(trafficDef.title, "灾备代理流量");
    const trafficResult = lensResultResponseSchema.parse(
      await (
        await request(
          `/api/lenses/proxy-traffic/result?at=${drift}&include=series`,
        )
      ).json(),
    );
    assert.equal(trafficResult.item.status, "available");
    assert.equal(trafficResult.series?.title, "灾备代理流量");
    assert.deepEqual(
      trafficResult.series?.lines.map((l) => l.label),
      ["接收", "发送"],
    );
    assert.ok(
      trafficResult.series?.lines.every((line) =>
        line.points.some(([, value]) => value !== null),
      ),
    );
    // Batch global lens-results returns identical proxy-traffic card, dual curves, and fallback exclusion.
    const batchTraffic = globalLenses.items.find(
      (item) => item.lensId === "proxy-traffic",
    );
    assert.deepEqual(batchTraffic, trafficResult.item);
    assert.deepEqual(
      globalLenses.series?.find(
        (series) => series.blockId === trafficResult.series?.blockId,
      ),
      trafficResult.series,
    );
    const topologyAtDrift = topologyWithStatusAndCheckLinksSchema.parse(
      await (
        await request(`/api/topology?at=${drift}&include=status,checkLinks`)
      ).json(),
    );
    const proxy2 = topologyAtDrift.nodes.find((n) => n.title === "proxy-2");
    assert.ok(proxy2);
    const proxy2Fallback = globalLenses.fallbackMetrics!.flatMap((g) =>
      g.series.flatMap((s) =>
        s.lines.some((l) => l.nodeId === proxy2.nodeId) ? [s.title] : [],
      ),
    );
    assert.ok(!proxy2Fallback.includes("net.lan0.rx_bytes"));
    assert.ok(!proxy2Fallback.includes("net.lan0.tx_bytes"));
    assert.ok(proxy2Fallback.includes("net.lan0.rx_packets"));
    const standaloneGlobalFallback = fallbackSeriesResponseSchema.parse(
      await (
        await request(`/api/fallback-series?at=${drift}&scope=global`)
      ).json(),
    );
    assert.deepEqual(
      standaloneGlobalFallback.fallbackMetrics,
      globalLenses.fallbackMetrics,
    );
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

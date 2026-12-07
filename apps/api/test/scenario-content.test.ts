import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  activeAlertsResponseSchema,
  caseIndexListSchema,
  caseSurfaceSchema,
  lensCatalogResponseSchema,
  lensDefinitionResponseSchema,
  lensResultResponseSchema,
  lensResultsCollectionSchema,
  lensUnits,
  nodeSurfaceSchema,
  notificationWebhookPayloadSchema,
  probeResultsCollectionSchema,
  topologyWithStatusAndProbeLinksSchema,
  timelineSurfaceSchema,
} from "@enoki/core";
import {
  loadNetworkScenario,
  loadScenarioContent,
  loadScenarioHistory,
  readScenarioSamples,
  reviseHybridStandard,
} from "@enoki/test-scenarios";

import { centerRequest, metric } from "./center.ts";
import {
  createLoopbackSmtpServer,
  createLoopbackWebhookServer,
} from "./loopback-servers.ts";

void it("follows the gateway VIP and retains its investigation through failover and split brain", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const scenario = await loadNetworkScenario(world, "bypass-gateway");
    await loadScenarioContent(world, "bypass-gateway");
    const request = centerRequest(world);
    const topology = async () =>
      topologyWithStatusAndProbeLinksSchema.parse(
        await (await request("/api/topology?include=status,probeLinks")).json(),
      );
    for (const [title, state] of [
      ["Primary router", "up"],
      ["Bypass router", "down"],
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
          await (await request("/api/lens-results?scope=global")).json(),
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
            unit: lensUnits.bytes,
          },
        );
      }
      assert.partialDeepStrictEqual(
        graph.probeLinks.find((l) => l.probeId === "gateway-vip"),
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
      const probeCollection = probeResultsCollectionSchema.parse(
        await (await request("/api/probe-results")).json(),
      );
      const carrier = probeCollection.items.find(
        (c) => c.probeId === "carrier",
      );
      assert.equal(carrier?.sourceId, client.nodeId);
      assert.equal(carrier?.status, "evaluated");
      if (carrier?.status === "evaluated")
        assert.equal(carrier.verdict.state, expected);
      const upstream = current.probeLinks.find((l) => l.probeId === "upstream");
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
    const graph = topologyWithStatusAndProbeLinksSchema.parse(
      await (await request("/api/topology?include=status,probeLinks")).json(),
    );
    const hostRef = graph.nodes.find((n) => n.title === "Virtualization host");
    assert.ok(hostRef);
    const host = nodeSurfaceSchema.parse(
      await (await request(`/api/nodes/${hostRef.nodeId}`)).json(),
    );
    const probesAtNow = probeResultsCollectionSchema.parse(
      await (await request("/api/probe-results")).json(),
    );
    assert.partialDeepStrictEqual(
      probesAtNow.items.find((c) => c.probeId === "host-memory"),
      {
        sourceId: host.nodeId,
        verdict: { state: "up" },
      },
    );
    for (const title of ["Virtual router", "Virtual NAS"]) {
      const guest = graph.nodes.find((n) => n.title === title);
      assert.ok(guest);
      assert.ok(
        graph.probeLinks.some(
          (l) =>
            l.sourceId === host.nodeId &&
            l.targetId === guest.nodeId &&
            l.status === "evaluated" &&
            l.verdict.state === "up",
        ),
      );
    }
    const dashboard = lensResultsCollectionSchema.parse(
      await (await request("/api/lens-results?scope=global")).json(),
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
    const expired = topologyWithStatusAndProbeLinksSchema.parse(
      await (await request("/api/topology?include=status,probeLinks")).json(),
    );
    const expiredProbes = probeResultsCollectionSchema.parse(
      await (await request("/api/probe-results")).json(),
    );
    const expiredHostProbe = expiredProbes.items.find(
      (c) => c.probeId === "host-memory",
    );
    assert.equal(expiredHostProbe?.status, "evaluated");
    if (expiredHostProbe?.status === "evaluated")
      assert.equal(expiredHostProbe.verdict.state, "unknown");
    const links = expired.probeLinks.filter((l) => l.sourceId === host.nodeId);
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
    const [discovery, baseline, vipFailover, drift, revised] =
      await loadScenarioHistory(world, "hybrid-home");
    assert.ok(
      discovery &&
        baseline &&
        vipFailover &&
        drift &&
        revised &&
        discovery < baseline &&
        baseline < vipFailover &&
        vipFailover < drift &&
        drift < revised,
    );
    await world.restart();
    const request = centerRequest(world);
    for (const [at, region, state] of [
      [baseline, "JP", "up"],
      [drift, "CN", "down"],
      [revised, "CN", "up"],
    ] as const) {
      const graph = topologyWithStatusAndProbeLinksSchema.parse(
        await (
          await request(`/api/topology?at=${at}&include=status,probeLinks`)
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
        graph.probeLinks.find((l) => l.probeId === "proxy-1-region"),
        {
          sourceId: router.nodeId,
          targetId: proxy.nodeId,
          verdict: { state },
        },
      );
    }

    const catalog = lensCatalogResponseSchema.parse(
      await (await request("/api/lenses?scope=global")).json(),
    );
    assert.deepEqual(
      catalog.lenses.map((l) => l.lensId),
      [
        "cpu-ranking",
        "proxy-regions",
        "proxy-traffic-buckets",
        "proxy-traffic",
        "relay-certificate",
        "router-flash-composition",
        "router-flash",
        "tailnet-overview",
      ],
    );
    const discoveryTailnet = lensResultResponseSchema.parse(
      await (
        await request(`/api/lenses/tailnet-overview/result?at=${discovery}`)
      ).json(),
    );
    assert.equal(discoveryTailnet.item.status, "available");
    if (
      discoveryTailnet.item.status === "available" &&
      discoveryTailnet.item.block.kind === "table"
    ) {
      assert.equal(discoveryTailnet.item.block.stale, false);
      const laptopRow = discoveryTailnet.item.block.rows.find(
        (r) => r.dnsName === "laptop.home.enoki.test" || r.node === "laptop",
      );
      assert.partialDeepStrictEqual(laptopRow, {
        node: "laptop",
        dnsName: "laptop.home.enoki.test",
        state: "unmanaged",
      });
      assert.ok(
        laptopRow?.transport === "direct" || laptopRow?.transport === "unknown",
      );
    }
    const baselineAlerts = activeAlertsResponseSchema.parse(
      await (await request(`/api/alerts?at=${baseline}`)).json(),
    );
    assert.deepEqual(baselineAlerts.alerts, []);
    const vipAlerts = activeAlertsResponseSchema.parse(
      await (await request(`/api/alerts?at=${vipFailover}`)).json(),
    );
    assert.ok(
      vipAlerts.alerts.some(
        (a) => a.alertId === "dns-vip" && a.severity === "critical",
      ),
    );
    const driftAlerts = activeAlertsResponseSchema.parse(
      await (await request(`/api/alerts?at=${drift}`)).json(),
    );
    assert.ok(
      driftAlerts.alerts.some(
        (a) => a.alertId === "proxy-1-region" && a.severity === "warning",
      ),
    );
    const globalLenses = lensResultsCollectionSchema.parse(
      await (
        await request(`/api/lens-results?at=${drift}&scope=global`)
      ).json(),
    );
    const globalBlocks = globalLenses.items.flatMap((item) =>
      item.status === "available" ? [item.block] : [],
    );
    assert.ok(
      globalBlocks.some(
        (b) =>
          b.kind === "stat" &&
          b.title === "中继证书到期" &&
          b.unit?.kind === "countdown" &&
          typeof b.value === "number" &&
          b.value > drift,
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
        await request(`/api/lenses/proxy-traffic/result?at=${drift}`)
      ).json(),
    );
    assert.equal(trafficResult.item.status, "available");
    assert.equal(trafficResult.item.block.kind, "series");
    if (
      trafficResult.item.status === "available" &&
      trafficResult.item.block.kind === "series"
    ) {
      assert.equal(trafficResult.item.block.title, "灾备代理流量");
      assert.deepEqual(
        trafficResult.item.block.lines.map((l) => l.label),
        ["接收", "发送"],
      );
      assert.ok(
        trafficResult.item.block.lines.every((line) =>
          line.points?.some(([, value]) => value !== null),
        ),
      );
    }
    // Batch global lens-results returns identical cohesive proxy-traffic card with no dual-track fields.
    const batchTraffic = globalLenses.items.find(
      (item) => item.lensId === "proxy-traffic",
    );
    assert.deepEqual(batchTraffic, trafficResult.item);
    const timeline = timelineSurfaceSchema.parse(
      await (
        await request(`/api/timeline?from=${baseline}&at=${revised}&limit=1000`)
      ).json(),
    );
    const changes = timeline.events.filter(
      (e) =>
        e.kind === "transitionEvent" &&
        "alertId" in e &&
        e.alertId === "proxy-1-region",
    );
    for (const [cause, fromState, toState] of [
      ["realityChange", "ok", "warning"],
      ["standardChange", "warning", "ok"],
    ] as const)
      assert.ok(
        changes.some(
          (e) =>
            e.kind === "transitionEvent" &&
            "alertId" in e &&
            e.cause === cause &&
            e.fromState === fromState &&
            e.toState === toState,
        ),
      );
  });
});

void it("routes hybrid-home notifications to named sinks with email threading and upstream outage suppression", async (t) => {
  const smtp = await createLoopbackSmtpServer({ mode: "none" });
  t.after(() => smtp.close());
  const webhook = await createLoopbackWebhookServer();
  t.after(() => webhook.close());

  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    assert.equal(
      (
        await request("/api/notification-sinks/smtp", "PUT", {
          kind: "smtp",
          host: smtp.host,
          port: smtp.port,
          security: "none",
          from: "alerts@enoki.test",
          to: ["ops@enoki.test"],
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await request("/api/notification-sinks/webhook", "PUT", {
          kind: "webhook",
          url: webhook.url,
          bearerToken: "scenario-token",
          secret: "scenario-hmac",
        })
      ).status,
      200,
    );

    const scenario = await loadNetworkScenario(world, "hybrid-home");
    // Advance from discovery -> baseline, then load scenario rules including notifications.ts.
    await scenario.advance();
    assert.equal(scenario.phase, "baseline");
    await loadScenarioContent(world, "hybrid-home");

    // Advance to vip-failover: dns-vip opens critical and delivers SMTP + webhook notifications.
    await scenario.advance();
    assert.equal(scenario.phase, "vip-failover");
    await t.waitFor(() => {
      assert.ok(
        smtp.messages.some((m) => /dns-vip|家庭 DNS/iu.test(m.body)),
        "expected dns-vip SMTP notification",
      );
      assert.ok(
        webhook.requests.some(
          (r) =>
            notificationWebhookPayloadSchema.parse(JSON.parse(r.body))
              .alertId === "dns-vip",
        ),
        "expected dns-vip webhook notification",
      );
    });

    // Advance to region-drift, then revise standard: proxy-1-region open -> recover threads in SMTP.
    await scenario.advance();
    assert.equal(scenario.phase, "region-drift");
    await t.waitFor(() => {
      const payloads = webhook.requests.map((r) =>
        notificationWebhookPayloadSchema.parse(JSON.parse(r.body)),
      );
      assert.ok(
        payloads.some(
          (p) => p.action === "open" && p.alertId === "proxy-1-region",
        ),
      );
    });
    const sentBeforeRecover = smtp.messages.length;
    world.clock.advance(1000);
    await reviseHybridStandard(world);
    await t.waitFor(() => {
      assert.ok(smtp.messages.length > sentBeforeRecover);
    });
    const proxyOpen = smtp.messages.find((m) => /proxy-1-region/.test(m.body));
    const proxyRecover = smtp.messages.find(
      (m) => /proxy-1-region/.test(m.body) && /Action: recover/.test(m.body),
    );
    assert.ok(proxyOpen && proxyRecover);
    assert.equal(
      proxyRecover.headers["in-reply-to"],
      proxyOpen.headers["message-id"],
    );
    assert.equal(
      proxyRecover.headers.references,
      proxyOpen.headers["message-id"],
    );

    // While dns-vip is still down, switch-http failure must be suppressed by notifications.ts.
    const samples = readScenarioSamples(
      "hybrid-home",
      { observerId: "router", collectorId: "home-probes" },
      scenario.startAt,
    );
    const baseProbe = samples.find(
      (e) =>
        e.observedAt <= world.clock.now() && e.collectorId === "home-probes",
    );
    assert.ok(baseProbe);
    const downAt = world.clock.advance(1000);
    await scenario.ingest({
      ...baseProbe,
      envelopeId: "synthetic-switch-down",
      observedAt: downAt,
      output: {
        ...baseProbe.output,
        attributes: {
          ...baseProbe.output.attributes,
          "probe.switch_http_status": 503,
        },
      },
    });
    const timeline = timelineSurfaceSchema.parse(
      await (await request(`/api/timeline?at=${downAt}&limit=100`)).json(),
    );
    const suppressed = timeline.events.find(
      (e) =>
        e.kind === "transitionEvent" &&
        "alertId" in e &&
        e.alertId === "switch-http" &&
        e.suppressedReason === "upstream-dns-vip-down",
    );
    assert.ok(suppressed, "expected switch-http transition suppressed");
    assert.equal(
      smtp.messages.some((m) => /switch-http|交换机管理页/iu.test(m.body)),
      false,
    );
  });
});

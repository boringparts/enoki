import { metricWindowSurfaceSchema } from "@enoki/core";
import {
  loadScenarioHistory,
  readScenarioArchive,
  readScenarioSamples,
} from "@enoki/test-scenarios";

import { proxyIpv6GapAt } from "../lab/archive.ts";
import { expect, test } from "./fixtures.ts";

for (const [scenario, title, caseTitle, figure] of [
  ["hybrid-home", "router", "交换机管理页失联", "灾备代理流量"],
  ["bypass-gateway", "Bypass router", "旁路切换时网关冲突", "分流客户端连通性"],
  [
    "all-in-one",
    "Virtualization host",
    "宿主升级后存储来宾失联",
    "宿主与来宾已用内存",
  ],
] as const) {
  test(`opens the live and historical views of ${scenario}`, async ({
    page,
    world,
  }) => {
    const timeline = await loadScenarioHistory(world, scenario);
    const baseline = timeline[scenario === "hybrid-home" ? 1 : 0];
    if (baseline === undefined)
      throw new Error("Scenario is missing its baseline");

    await page.goto(world.url.href);
    const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
    await unlock.getByLabel("访问密钥").fill(world.adminToken);
    await unlock.getByRole("button", { name: "解锁" }).click();
    const home = page.getByRole("main");
    const chart = home.getByRole("figure", { name: figure });
    await chart.scrollIntoViewIfNeeded();
    await expect(chart.locator("canvas")).toBeVisible();
    if (scenario === "bypass-gateway") {
      const rates = home.getByRole("region", { name: "主旁网关收发包速率" });
      await expect(rates).toHaveAttribute(
        "data-comparison-mode",
        "multi-independent",
      );
      await rates.scrollIntoViewIfNeeded();
      await expect(rates.locator("canvas")).toBeVisible();
    }

    const nav = page.getByRole("navigation", { name: "主导航" });
    await nav.getByRole("link", { name: "案卷" }).click();
    await expect(page.getByRole("heading", { name: caseTitle })).toBeVisible();
    const investigation = page
      .getByRole("article")
      .filter({ has: page.getByRole("heading", { name: caseTitle }) });
    await expect(
      page.getByRole("heading", { name: "管理地址迁移" }),
    ).toBeVisible();
    await investigation.getByText("排障过程", { exact: true }).click();
    if (scenario === "hybrid-home") {
      await investigation
        .getByRole("link", { name: "家庭交换机", exact: true })
        .click();
      await expect(page.getByRole("group", { name: "节点在线态" })).toHaveText(
        "无代理",
      );
      await expect(page.getByRole("group", { name: "节点检查态" })).toHaveText(
        "全部通过",
      );
      await nav.getByRole("link", { name: "节点" }).click();
      await page.getByRole("link", { name: /\brouter\b/u }).click();
    } else {
      await investigation
        .getByRole("link", { name: title, exact: true })
        .click();
    }
    const heading = page.getByRole("heading", { name: title, exact: true });
    await expect(heading).toBeVisible();
    await page.getByRole("tab", { name: "护栏与观测" }).click();
    const attribute = page.getByText("sys.name", { exact: true }).locator("..");
    await expect(attribute.getByText(/builtin:system/u).first()).toBeVisible();
    await attribute.getByText("历史修订", { exact: true }).click();
    await expect(
      attribute.getByRole("listitem").getByText(title, { exact: true }),
    ).toBeVisible();
    const nodeUrl = new URL(page.url());
    nodeUrl.searchParams.set("at", String(baseline));
    await page.goto(nodeUrl.href);
    await expect(heading).toBeVisible();
    await expect(page.getByRole("banner").getByRole("time")).toHaveAttribute(
      "datetime",
      new Date(baseline).toISOString(),
    );

    // Raw metrics no longer surface on the overview whiteboard; they expand inline under "护栏与观测".
    await expect(page.getByRole("figure", { name: "sys.load_5m" })).toHaveCount(
      0,
    );
    await page.getByRole("tab", { name: "护栏与观测" }).click();
    await page.getByRole("button", { name: /\bsys\.load_5m\b/u }).click();
    await expect(
      page
        .getByRole("figure", { name: "sys.load_5m", exact: true })
        .locator("canvas"),
    ).toBeVisible();
    await nav.getByRole("link", { name: "拓扑" }).click();
    await expect(page).toHaveURL(
      new URL(`/topology?at=${baseline}`, world.url).href,
    );
    const canvas = page.getByRole("group", { name: "网络拓扑" });
    // A router can appear once in each LAN. Both tiles open the same node.
    const tiles = canvas.getByRole("link", { name: title, exact: true });
    for (const tile of await tiles.all()) {
      expect(
        new URL((await tile.getAttribute("href"))!, world.url).pathname,
      ).toBe(nodeUrl.pathname);
    }
    await tiles.first().click();
    await expect(
      page
        .getByRole("dialog", { name: title })
        .getByRole("heading", { name: title }),
    ).toBeVisible();
  });
}

test("marks a drawable raw metric window stale after the observations expire", async ({
  page,
  world,
}) => {
  await loadScenarioHistory(world, "all-in-one");
  const at = world.clock.advance(360_000);
  await page.goto(new URL(`/nodes/hypervisor?at=${at}`, world.url).href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();
  await page.getByRole("tab", { name: "护栏与观测" }).click();
  const metric = page.getByRole("button", { name: /\bsys\.load_5m\b/u });
  const response = page.waitForResponse((candidate) => {
    const url = new URL(candidate.url());
    return (
      url.pathname.endsWith("/metrics/sys.load_5m") &&
      url.searchParams.get("view") === "chart"
    );
  });
  await metric.click();
  const window = await response;
  expect(window.status()).toBe(200);
  const surface = metricWindowSurfaceSchema.parse(await window.json());
  expect(surface).toMatchObject({
    status: "available",
    series: { stale: true },
  });
  expect(surface.series.lines[0]?.points.length).toBeGreaterThanOrEqual(3);

  const row = page.getByRole("listitem").filter({ has: metric });
  const chart = row.getByRole("figure", { name: "sys.load_5m", exact: true });
  await expect(chart.locator("canvas")).toBeVisible();
  await expect(chart.getByText("数据过期", { exact: true })).toBeVisible();
  await expect(row.getByText("sys.load_5m", { exact: true })).toHaveCount(1);
});

test("shows formatted memory, CPU percentages, and a missing NAS reading in the same resource table", async ({
  page,
  world,
}) => {
  const startAt = world.clock.now();
  await loadScenarioHistory(world, "all-in-one");
  const [firstNasSample] = readScenarioSamples(
    "all-in-one",
    {
      observerId: "nas",
      collectorId: "builtin:system",
    },
    startAt,
  );
  if (!firstNasSample) throw new Error("The archive has no NAS system sample");
  await page.goto(new URL(`/?at=${firstNasSample.observedAt}`, world.url).href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();

  const table = page.getByRole("table", { name: "宿主与来宾资源" });
  for (const name of ["Virtualization host", "Virtual router", "Virtual NAS"]) {
    const row = table.getByRole("row").filter({ hasText: name });
    await expect(
      row.getByRole("cell", { name: /\d\s*(?:KiB|MiB|GiB|TiB)$/u }),
    ).toBeVisible();
    await expect(
      row.getByRole("cell", {
        name: name === "Virtual NAS" ? /^—$/u : /\d%$/u,
      }),
    ).toBeVisible();
  }
});

test("reopens all-in-one history and selects a newer event after replaying an older one", async ({
  page,
  world,
}) => {
  const startAt = world.clock.now();
  await loadScenarioHistory(world, "all-in-one");
  const [hostSample] = readScenarioSamples(
    "all-in-one",
    { observerId: "hypervisor", collectorId: "builtin:system" },
    startAt,
  );
  const [routerSample] = readScenarioSamples(
    "all-in-one",
    { observerId: "router", collectorId: "builtin:system" },
    startAt,
  );
  if (!hostSample || !routerSample)
    throw new Error("The archive is missing the opening system samples");
  const hostTime = new Date(hostSample.observedAt).toISOString();
  const routerTime = new Date(routerSample.observedAt).toISOString();
  expect(routerSample.observedAt).toBeGreaterThan(hostSample.observedAt);

  await page.goto(new URL("/nodes", world.url).href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();

  const trigger = page.getByRole("button", { name: "时间线" });
  const timeline = page.getByRole("dialog", { name: "观察时间线" });
  const hostName = timeline.getByRole("button", {
    name: /sys\.hostname\s+hypervisor$/u,
  });
  const hostTitle = timeline.getByRole("button", {
    name: /sys\.name\s+Virtualization host$/u,
  });
  const routerName = timeline.getByRole("button", {
    name: /sys\.hostname\s+router$/u,
  });

  await trigger.click();
  await expect(timeline.getByText("第 1 页", { exact: true })).toBeVisible();
  await expect(hostName.locator("time")).toHaveAttribute("datetime", hostTime);
  await expect(hostTitle.locator("time")).toHaveAttribute("datetime", hostTime);
  await hostName.click();
  await expect(timeline).toBeHidden();
  await expect(page).toHaveURL(
    new URL(`/nodes?at=${hostSample.observedAt}`, world.url).href,
  );
  await expect(trigger.locator("time")).toHaveAttribute("datetime", hostTime);

  await trigger.click();
  await expect(timeline.getByText("第 1 页", { exact: true })).toBeVisible();
  await expect(timeline.getByLabel("观察时刻（UTC）")).toHaveValue(
    hostTime.slice(0, -1),
  );
  await expect(hostTitle.locator("time")).toHaveAttribute("datetime", hostTime);
  await expect(routerName.locator("time")).toHaveAttribute(
    "datetime",
    routerTime,
  );
  await routerName.click();
  await expect(timeline).toBeHidden();
  await expect(page).toHaveURL(
    new URL(`/nodes?at=${routerSample.observedAt}`, world.url).href,
  );
  await expect(trigger.locator("time")).toHaveAttribute("datetime", routerTime);
});

test("inspects hybrid-home global checks, sources, lenses, raw metric isolation, and missing data across live and historical views", async ({
  page,
  world,
}) => {
  const startAt = world.clock.now();
  const timeline = await loadScenarioHistory(world, "hybrid-home");
  const baseline = timeline[1];
  if (baseline === undefined)
    throw new Error("hybrid-home scenario is missing baseline");
  const earlyPartialAt = baseline - 3500;

  const apiRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) {
      apiRequests.push(`${url.pathname}${url.search}`);
    }
  });

  await page.goto(world.url.href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();

  const main = page.getByRole("main");

  const cpuRanking = main.getByRole("region", { name: "节点 CPU 使用率排行" });
  await expect(cpuRanking).toHaveAttribute("data-comparison-mode", "rank-bar");
  await cpuRanking.scrollIntoViewIfNeeded();
  await expect(cpuRanking.locator("canvas")).toBeVisible();
  const flashComposition = main.getByRole("region", {
    name: "家庭路由器闪存构成",
  });
  await expect(flashComposition).toHaveAttribute(
    "data-comparison-mode",
    "parts-donut",
  );
  await expect(
    flashComposition.getByRole("button", { name: /^未分配 /u }),
  ).toBeVisible();
  const bucketedTraffic = main.getByRole("figure", { name: "双代理分桶流量" });
  await bucketedTraffic.scrollIntoViewIfNeeded();
  await expect(bucketedTraffic.locator("canvas")).toBeVisible();

  // Verify live hybrid-home global cards, check rows, and absence of fallback metric charts.
  await expect(
    main.getByRole("progressbar", { name: "家庭路由器闪存" }),
  ).toBeVisible();
  await expect(
    main
      .getByRole("listitem")
      .filter({ hasText: "中继证书到期" })
      .getByText(/^剩余 /u),
  ).toBeVisible();
  const regionTable = main.getByRole("table", { name: /代理出口地区/u });
  await expect(
    regionTable
      .getByRole("row")
      .filter({ hasText: "proxy-1" })
      .getByText("CN", { exact: true }),
  ).toHaveCount(2);
  const cumulative = main.getByRole("figure", { name: "灾备代理流量" });
  await cumulative.scrollIntoViewIfNeeded();
  await expect(cumulative.locator("canvas")).toBeVisible();
  await expect(main.getByRole("figure", { name: "sys.cpu_count" })).toHaveCount(
    0,
  );

  // Inspect a check evaluation output dot, active check revision diff, and current lens source on live GlobalView.
  const checksRegion = main.getByRole("region", { name: "检查" });
  const proxy1Row = checksRegion
    .getByRole("listitem")
    .filter({ hasText: "主力代理出口地区" });
  await proxy1Row
    .getByRole("group", { name: "近期求值记录" })
    .getByRole("button")
    .last()
    .click();
  const liveEvalDetail = page.getByRole("region", {
    name: "主力代理出口地区 求值详情",
  });
  await expect(liveEvalDetail.getByText("IPv4 CN，IPv6 CN")).toBeVisible();
  await liveEvalDetail.getByRole("button", { name: "收起求值详情" }).click();

  await proxy1Row.getByRole("button", { name: "主力代理出口地区" }).click();
  const liveCheckDialog = page.getByRole("dialog", {
    name: "主力代理出口地区",
  });
  await expect(liveCheckDialog.getByText(/"CN"/u)).toBeVisible();
  await liveCheckDialog.getByRole("button", { name: "修订差异" }).click();
  await expect(liveCheckDialog.getByText(/^\+.*"CN"/u)).toBeVisible();
  await liveCheckDialog.getByRole("button", { name: "关闭" }).click();

  await main
    .getByRole("button", { name: "家庭路由器闪存", exact: true })
    .click();
  const flashDialog = page.getByRole("dialog", { name: "家庭路由器闪存" });
  await expect(flashDialog.getByText("当前透镜")).toBeVisible();
  await expect(flashDialog.getByText(/sys\.disk_used_bytes/u)).toBeVisible();
  await flashDialog.getByRole("button", { name: "关闭" }).click();

  // Verify the live screen fetched both collections with identical `at` and never hit `/api/global`.
  const liveCheckReq = apiRequests
    .filter((u) => u.startsWith("/api/check-results?"))
    .at(-1);
  const liveLensReq = apiRequests
    .filter((u) => u.startsWith("/api/lens-results?"))
    .at(-1);
  expect(liveCheckReq).toBeDefined();
  expect(liveLensReq).toBeDefined();
  expect(new URLSearchParams(liveCheckReq!.split("?")[1]).get("at")).toBe(
    new URLSearchParams(liveLensReq!.split("?")[1]).get("at"),
  );

  // Switch to historical baseline and verify historical check verdict, check revision, and current lens source.
  const baselineUrl = new URL(world.url.href);
  baselineUrl.searchParams.set("at", String(baseline));
  await page.goto(baselineUrl.href);
  await expect(page.getByRole("banner").getByRole("time")).toHaveAttribute(
    "datetime",
    new Date(baseline).toISOString(),
  );
  await expect(
    main.getByRole("progressbar", { name: "家庭路由器闪存" }),
  ).toBeVisible();
  await expect(
    main
      .getByRole("table", { name: /代理出口地区/u })
      .getByRole("row")
      .filter({ hasText: "proxy-1" })
      .getByText("JP", { exact: true }),
  ).toHaveCount(2);
  await cumulative.scrollIntoViewIfNeeded();
  await expect(cumulative.locator("canvas")).toBeVisible();

  const baselineProxy1Row = main
    .getByRole("region", { name: "检查" })
    .getByRole("listitem")
    .filter({ hasText: "主力代理出口地区" });
  await baselineProxy1Row
    .getByRole("group", { name: "近期求值记录" })
    .getByRole("button")
    .last()
    .click();
  await expect(
    page
      .getByRole("region", { name: "主力代理出口地区 求值详情" })
      .getByText("IPv4 JP，IPv6 JP"),
  ).toBeVisible();
  await baselineProxy1Row
    .getByRole("button", { name: "主力代理出口地区" })
    .click();
  const baselineCheckDialog = page.getByRole("dialog", {
    name: "主力代理出口地区",
  });
  await expect(baselineCheckDialog.getByText(/"JP"/u)).toBeVisible();
  await expect(baselineCheckDialog.getByText(/"CN"/u)).toHaveCount(0);
  await baselineCheckDialog.getByRole("button", { name: "关闭" }).click();

  await main.getByRole("button", { name: "灾备代理流量" }).click();
  const trafficDialog = page.getByRole("dialog", { name: "灾备代理流量" });
  await expect(trafficDialog.getByText("当前透镜")).toBeVisible();
  await expect(trafficDialog.getByText(/net\.lan0\.rx_bytes/u)).toBeVisible();
  await trafficDialog.getByRole("button", { name: "关闭" }).click();

  // Switch to early discovery timestamp where relay-cn and proxy-2 have not reported yet -> insufficient overlays.
  const partialUrl = new URL(world.url.href);
  partialUrl.searchParams.set("at", String(earlyPartialAt));
  await page.goto(partialUrl.href);
  await expect(
    main.getByRole("progressbar", { name: "家庭路由器闪存" }),
  ).toBeVisible();
  const certItem = main
    .getByRole("listitem")
    .filter({ hasText: "中继证书到期" });
  await expect(certItem.getByText("数据不足")).toBeVisible();
  const trafficFigure = main.getByRole("figure", { name: "灾备代理流量" });
  const trafficOverlay = trafficFigure.locator("[data-block-overlay]");
  await expect(trafficOverlay).toBeVisible();
  await expect(trafficOverlay).toHaveText("数据不足");
  await trafficFigure.getByRole("button", { name: "灾备代理流量" }).click();
  const insufficientTrafficDialog = page.getByRole("dialog", {
    name: "灾备代理流量",
  });
  await expect(insufficientTrafficDialog.getByText("当前透镜")).toBeVisible();
  await insufficientTrafficDialog.getByRole("button", { name: "关闭" }).click();

  const archive = readScenarioArchive("hybrid-home");
  const offset = startAt - archive.phases[0]!.batches[0]!.receivedAt;
  await page.goto(
    new URL(`/?at=${proxyIpv6GapAt(archive) + offset}`, world.url).href,
  );
  const backupRow = regionTable.getByRole("row").filter({ hasText: "proxy-2" });
  await expect(
    backupRow.getByRole("cell", { name: "SG", exact: true }),
  ).toBeVisible();
  await expect(
    backupRow.getByRole("cell", { name: "—", exact: true }),
  ).toBeVisible();
});

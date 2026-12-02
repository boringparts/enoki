import { loadScenarioHistory } from "@enoki/test-scenarios";

import { expect, test } from "./fixtures.ts";

for (const [scenario, title, caseTitle, figure] of [
  ["hybrid-home", "router", "交换机管理页失联", "灾备代理流量"],
  ["bypass-gateway", "Bypass router", "旁路切换时网关冲突", "分流客户端连通性"],
  [
    "all-in-one",
    "Virtualization host",
    "宿主升级后存储来宾失联",
    "宿主与来宾可用内存",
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
    await expect(
      home.getByRole("figure", { name: figure }).locator("canvas"),
    ).toBeVisible();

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
    await page.getByRole("tab", { name: "护栏与属性" }).click();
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

    await expect(
      page
        .getByRole("figure", { name: "sys.load_5m" })
        .first()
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

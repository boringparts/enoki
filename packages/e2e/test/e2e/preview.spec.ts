import { loadScenarioHistory } from "@enoki/test-scenarios";

import { expect, test } from "./fixtures.ts";

test("shows home charts and keeps node indicators in the node and topology views", async ({
  page,
  world,
}) => {
  const history = await loadScenarioHistory(world, "standard-home");
  await page.goto(world.url.href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();

  const home = page.getByRole("main");
  await expect(
    home.getByRole("figure", { name: "链路响应时延" }).locator("canvas"),
  ).toBeVisible();
  await expect(home.getByRole("table", { name: "最近采样" })).toBeVisible();
  await expect(home.getByText("在线节点", { exact: true })).toHaveCount(0);
  await expect(
    home.getByRole("link", { name: /Home router|Living room/u }),
  ).toHaveCount(0);
  await expect(home.getByRole("link", { name: /在查案卷/u })).toHaveCount(0);

  const navigation = page.getByRole("navigation", { name: "主导航" });
  await navigation.getByRole("link", { name: "节点", exact: true }).click();
  for (const [name, summary, indicator] of [
    [/Home NAS/u, "全部通过 1 项检查", "全部通过"],
    [/Living room/u, "未设检查", "未设检查"],
  ] as const) {
    const card = page.getByRole("link", { name });
    await expect(card.getByText(summary, { exact: true })).toBeVisible();
    await expect(card.getByTitle(indicator)).toHaveCount(0);
  }

  await navigation.getByRole("link", { name: "拓扑" }).click();
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  for (const [name, summary] of [
    ["Home guest", "故障"],
    ["Home router", "降级"],
    ["Roaming phone", "预期休眠"],
    ["remote-peer", "状态未知"],
    ["Home NAS", "全部通过"],
    ["Living room", "未设检查"],
  ] as const) {
    const node = canvas.getByRole("link", { name, exact: true });
    await expect(node.getByTitle(summary)).toBeVisible();
  }
  for (const name of ["Home NAS", "Living room"]) {
    const node = canvas.getByRole("link", { name, exact: true });
    await expect(node.getByText(name, { exact: true })).toBeVisible();
    await expect(node.getByText("根分区")).toHaveCount(0);
  }

  await page.goto(new URL(`/topology?at=${history[0]}`, world.url).href);
  await expect(
    canvas
      .getByRole("link", { name: "Home guest", exact: true })
      .getByTitle("全部通过"),
  ).toBeVisible();
  await expect(
    canvas
      .getByRole("link", { name: "Roaming phone", exact: true })
      .getByTitle("未设检查"),
  ).toBeVisible();
});

test("opens cases and replays node attributes in the all-in-one preview", async ({
  page,
  world,
}) => {
  const history = await loadScenarioHistory(world, "all-in-one");
  await page.goto(world.url.href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();

  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "案卷" })
    .click();
  const investigation = page.getByRole("article").filter({
    has: page.getByRole("heading", { name: "宿主升级后存储来宾失联" }),
  });
  await investigation.getByText("排障过程", { exact: true }).click();
  await expect(
    investigation.getByText("管理网可达，存储来宾仍在运行。"),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "已归档" })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "管理地址迁移" }),
  ).toBeVisible();

  await investigation
    .getByRole("link", { name: "Virtualization host" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Virtualization host" }),
  ).toBeVisible();
  await page.getByRole("tab", { name: "护栏与属性" }).click();
  await expect(page.getByText("勿在来宾运行时重建共享网桥。")).toBeVisible();
  const release = page
    .getByText("platform.release", { exact: true })
    .locator("..");
  await expect(
    release.getByRole("definition").filter({ hasText: /^8\.3$/u }),
  ).toBeVisible();
  await release.getByText("历史修订", { exact: true }).click();
  await expect(release.getByText("8.2", { exact: true })).toBeVisible();
  await expect(release.getByText(/fixture:preview/u).first()).toBeVisible();
  const snapshot = page.getByText("冻存快照", { exact: true });
  await expect(snapshot).toBeVisible();
  await snapshot.click();
  await expect(page.getByText(/"carrier": false/u)).toBeVisible();

  const replay = new URL(page.url());
  replay.searchParams.set("at", String(history[0]));
  await page.goto(replay.href);
  await page.getByRole("tab", { name: "护栏与属性" }).click();
  await expect(
    release.getByRole("definition").filter({ hasText: /^8\.2$/u }),
  ).toBeVisible();
  await expect(snapshot).toHaveCount(0);
});

import { loadScenarioHistory } from "@enoki/test-scenarios";

import { expect, test } from "./fixtures.ts";

test("shows all six node indicators together in the standard home preview", async ({
  page,
  world,
}) => {
  const history = await loadScenarioHistory(world, "standard-home");
  await page.goto(new URL("/nodes", world.url).href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();

  for (const [name, summary, indicator] of [
    [/Home NAS/u, "全部通过 1 项检查", "全部通过"],
    [/Living room/u, "未设检查", "未设检查"],
  ] as const) {
    const card = page.getByRole("link", { name });
    await expect(card.getByText(summary, { exact: true })).toBeVisible();
    await expect(card.getByTitle(indicator)).toHaveCount(0);
  }

  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "拓扑" })
    .click();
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

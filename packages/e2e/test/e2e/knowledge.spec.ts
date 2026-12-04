import { nodeDirectoryListSchema } from "@enoki/core";
import { loadNetworkScenario } from "@enoki/test-scenarios";

import { expect, test } from "./fixtures.ts";

test("opens related nodes from cases and shows observation provenance in the shared node tab", async ({
  page,
  world,
}) => {
  const scenario = await loadNetworkScenario(world, "bypass-gateway");
  while ((await scenario.advance()) !== undefined) {
    // Consume the recovery batch along with the buffered samples.
  }
  const request = (path: string, method = "GET", body?: object) =>
    fetch(new URL(path, world.url), {
      method,
      headers: {
        Authorization: `Bearer ${world.adminToken}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const node = nodeDirectoryListSchema
    .parse(await (await request("/api/nodes")).json())
    .nodes.find(({ title }) => title === "Bypass client");
  if (!node) throw new Error("Missing bypass client");
  expect(
    (
      await request(`/api/nodes/${node.nodeId}/guardrail`, "PUT", {
        pointer: ["经跳板机连接"],
        taboo: ["保留旧内核"],
      })
    ).status,
  ).toBe(200);
  for (const [caseId, title] of [
    ["wan", "外网掉线"],
    ["migration", "迁移复盘"],
  ]) {
    expect(
      (
        await request("/api/cases", "POST", {
          caseId,
          title,
          nodeIds: [node.nodeId],
          verdict: "复核上游链路",
        })
      ).status,
    ).toBe(201);
  }
  expect(
    (
      await request("/api/cases/migration/archive", "POST", {
        verdict: "配置已迁移",
        exemption: "一次性迁移",
      })
    ).status,
  ).toBe(200);

  await page.goto(world.url.href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();
  const navigation = page.getByRole("navigation", { name: "主导航" });
  await navigation.getByRole("link", { name: "案卷" }).click();
  await expect(
    page.getByRole("heading", { name: "在查", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "已归档", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "外网掉线" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "迁移复盘" })).toBeVisible();

  await page
    .getByRole("link", { name: "Bypass client", exact: true })
    .first()
    .click();
  await expect(
    page.getByRole("heading", { name: "Bypass client" }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: /在查案卷/u })).toHaveCount(0);
  await expect(page.getByText("经跳板机连接")).toBeHidden();
  await page.getByRole("tab", { name: "护栏与观测" }).click();
  await expect(page.getByText("经跳板机连接")).toBeVisible();
  await expect(page.getByText("保留旧内核")).toBeVisible();
  const frozen = page.getByText("冻存快照", { exact: true });
  for (const record of await frozen.all()) await record.click();
  await expect(
    page
      .locator("pre")
      .filter({ hasText: /"carrierUp": false/u })
      .first(),
  ).toBeVisible();
  const attribute = page
    .getByText("sys.hostname", { exact: true })
    .locator("..");
  await attribute.getByText("历史修订", { exact: true }).click();
  await expect(
    attribute
      .getByRole("listitem")
      .getByText(/builtin:system/u)
      .first(),
  ).toBeVisible();
  const rawMetricsHeading = page.getByRole("heading", {
    name: "原始连续指标",
  });
  await expect(rawMetricsHeading).toBeVisible();
  const rawMetricsSection = rawMetricsHeading.locator("..");
  const loadRowButton = rawMetricsSection.getByRole("button", {
    name: /\bsys\.load_1m\b/u,
  });
  await expect(loadRowButton).toHaveAttribute("aria-expanded", "false");
  await loadRowButton.click();
  await expect(loadRowButton).toHaveAttribute("aria-expanded", "true");
  await expect(
    rawMetricsSection
      .getByRole("figure", { name: "sys.load_1m", exact: true })
      .locator("canvas"),
  ).toBeVisible();
  await navigation.getByRole("link", { name: "拓扑" }).click();
  await page
    .getByRole("group", { name: "网络拓扑" })
    .getByRole("link", { name: "Bypass client" })
    .click();
  const drawer = page.getByRole("dialog", { name: "Bypass client" });
  await drawer.getByRole("tab", { name: "护栏与观测" }).click();
  await expect(drawer.getByText("经跳板机连接")).toBeVisible();
  expect(
    (
      await request("/api/cases/wan/archive", "POST", {
        verdict: "上游已恢复",
        exemption: "上游维护结束",
      })
    ).status,
  ).toBe(200);
  await drawer.getByRole("button", { name: "关闭" }).click();
  await navigation.getByRole("link", { name: "案卷" }).click();
  await expect(page.getByText("上游已恢复", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "在查", exact: true }),
  ).toBeHidden();
});

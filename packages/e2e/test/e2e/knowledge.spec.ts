import {
  createScenarioClient,
  standardHomeSamples,
} from "@enoki/test-scenarios";

import { expect, test } from "./fixtures.ts";

test("opens related nodes from cases and shows observation provenance in the shared node tab", async ({
  page,
  world,
}) => {
  const { old, current } = standardHomeSamples.reordered;
  const scenario = createScenarioClient(world);
  const { edgeToken } = await scenario.issueEdgeToken(old.observerId);
  const startedAt = world.clock.now();
  const recoveredAt = world.clock.advance(60_000);
  const ingest = await fetch(new URL("/api/ingest", world.url), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${edgeToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      envelopes: [
        { ...old, observedAt: startedAt },
        { ...current, observedAt: recoveredAt },
      ],
      disconnectionRecord: {
        startedAt,
        recoveredAt,
        frozenSnapshot: { carrier: false },
      },
    }),
  });
  expect(ingest.status).toBe(202);
  const request = (path: string, method = "GET", body?: object) =>
    fetch(new URL(path, world.url), {
      method,
      headers: {
        Authorization: `Bearer ${world.adminToken}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const {
    nodes: [node],
  } = await (await request("/api/nodes")).json();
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
    .getByRole("link", { name: "Current router", exact: true })
    .first()
    .click();
  await expect(
    page.getByRole("heading", { name: "Current router" }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: /在查案卷/u })).toHaveCount(0);
  await expect(page.getByText("经跳板机连接")).toBeHidden();
  await page.getByRole("tab", { name: "护栏与属性" }).click();
  await expect(page.getByText("经跳板机连接")).toBeVisible();
  await expect(page.getByText("保留旧内核")).toBeVisible();
  await page.getByText("冻存快照", { exact: true }).click();
  await expect(page.getByText(/"carrier": false/u)).toBeVisible();
  await page.getByText("历史修订", { exact: true }).first().click();
  await expect(page.getByText("Old router", { exact: true })).toBeVisible();
  await expect(
    page.getByText(old.collectorId, { exact: false }).first(),
  ).toBeVisible();

  await navigation.getByRole("link", { name: "拓扑" }).click();
  await page
    .getByRole("group", { name: "网络拓扑" })
    .getByRole("link", { name: "Current router" })
    .click();
  const drawer = page.getByRole("dialog", { name: "Current router" });
  await drawer.getByRole("tab", { name: "护栏与属性" }).click();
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

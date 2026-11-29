import {
  createScenarioClient,
  standardHomeSamples,
} from "@enoki/test-scenarios";

import { expect, test } from "./fixtures.ts";

test("replays a frozen outage and the same metric window across the site's views", async ({
  page,
  world,
}) => {
  const start = world.clock.now();
  const minute = 60_000;
  const scenario = createScenarioClient(world);
  const { old, current } = standardHomeSamples.reordered;
  const { edgeToken } = await scenario.issueEdgeToken(old.observerId);
  const earlier = {
    ...old,
    observedAt: start,
    output: {
      ...old.output,
      metrics: [
        {
          key: "net.rx_bytes",
          kind: "counter" as const,
          unit: "bytes" as const,
          value: 100,
        },
      ],
    },
  };
  const later = {
    ...current,
    observedAt: start + 10 * minute,
    leaseMs: 9 * 86_400_000,
    output: {
      ...current.output,
      metrics: [
        {
          key: "net.rx_bytes",
          kind: "counter" as const,
          unit: "bytes" as const,
          value: 7,
        },
      ],
    },
  };
  world.clock.advance(8 * 86_400_000);
  const ingest = await fetch(new URL("/api/ingest", world.url), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${edgeToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      envelopes: [later, earlier],
      disconnectionRecord: {
        startedAt: start,
        recoveredAt: later.observedAt,
        frozenSnapshot: { carrier: false },
      },
    }),
  });
  expect(ingest.status).toBe(202);

  await page.goto(new URL("/nodes", world.url).href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();
  await expect(
    page.getByRole("link", { name: /Current router/u }),
  ).toBeVisible();
  const header = page.getByRole("banner");
  await expect(header.getByText("实时", { exact: true })).toBeHidden();

  await page.getByRole("button", { name: "时间线" }).click();
  const drawer = page.getByRole("dialog", { name: "观察时间线" });
  await expect(drawer.getByText("断联恢复", { exact: true })).toBeVisible();
  await drawer.getByText("冻存快照", { exact: true }).click();
  await expect(drawer.getByText(/"carrier": false/u)).toBeVisible();
  await drawer
    .getByRole("button", { name: /Old router/u })
    .last()
    .click();
  await expect(drawer).toBeHidden();
  await expect(page.getByRole("link", { name: /Old router/u })).toBeVisible();
  await expect(header.getByRole("time")).toBeVisible();
  await expect(header.getByRole("time")).toHaveAttribute(
    "datetime",
    new Date(start).toISOString(),
  );

  const nav = page.getByRole("navigation", { name: "主导航" });
  await nav.getByRole("link", { name: "拓扑" }).click();
  await expect(
    page
      .getByRole("group", { name: "网络拓扑" })
      .getByRole("link", { name: "Old router" }),
  ).toBeVisible();
  await nav.getByRole("link", { name: "全局" }).click();
  await expect(page.getByRole("link", { name: /Old router/u })).toBeVisible();
  await page.getByRole("link", { name: /Old router/u }).click();
  await expect(page.getByRole("heading", { name: "Old router" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Old router" })).toBeVisible();

  await page.getByRole("button", { name: "时间线" }).click();
  await drawer.getByLabel(/观察时刻/u).fill("2025-01-01T01:00");
  await drawer.getByRole("button", { name: "应用" }).click();
  await expect(
    page.getByRole("heading", { name: "Current router" }),
  ).toBeVisible();
  await page.getByText("查询指标窗口", { exact: true }).click();
  await page.getByLabel(/窗口起点/u).fill("2025-01-01T00:00");
  await page.getByRole("button", { name: "查询" }).click();
  await expect(page.getByText("7 bytes", { exact: true })).toBeVisible();
  await expect(page.getByText("小时汇总", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "时间线" }).click();
  await drawer.getByRole("button", { name: "返回实时" }).click();
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL(/\/nodes\/n\d+$/u);
  await expect(header.getByRole("time")).toBeHidden();
});

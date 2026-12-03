import {
  checkResultsCollectionSchema,
  checkUptimeDetailSchema,
  workspacePullSchema,
} from "@enoki/core";
import { loadNetworkScenario } from "@enoki/test-scenarios";

import { expect, test } from "./fixtures.ts";

test("opens a rule revision diff and replays the verdict before the edit", async ({
  page,
  world,
}) => {
  await loadNetworkScenario(world, "all-in-one");
  const headers = {
    Authorization: `Bearer ${world.adminToken}`,
    "Content-Type": "application/json",
  };
  const source = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "NAS load", source: "Virtual NAS", ttlSeconds: 120,
  evaluate(ctx) { return ctx.degraded("First assessment"); }
} satisfies CheckDefinition;`;
  for (const content of [
    source,
    source.replace('degraded("First assessment")', 'up("Revised assessment")'),
  ]) {
    world.clock.advance(1_000);
    const { state, files } = workspacePullSchema.parse(
      await (
        await fetch(new URL("/api/workspace/pull", world.url), { headers })
      ).json(),
    );
    const push = await fetch(new URL("/api/workspace/push", world.url), {
      method: "POST",
      headers,
      body: JSON.stringify({
        state,
        files: { ...files, "checks/nas-load.ts": content },
      }),
    });
    expect(push.status, await push.text()).toBe(200);
  }
  await page.goto(world.url.href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();
  const matrix = page.getByRole("region", { name: "检查" });
  const row = matrix.getByRole("listitem").filter({ hasText: "NAS load" });
  await expect(row.getByRole("group", { name: "近期求值记录" })).toBeVisible();
  await row.getByRole("button", { name: "NAS load" }).click();
  const inspector = page.getByRole("dialog", { name: "NAS load" });
  await inspector.getByRole("button", { name: "修订差异" }).click();
  await expect(inspector.getByText(/^-.*First assessment/u)).toBeVisible();
  await expect(inspector.getByText(/^\+.*Revised assessment/u)).toBeVisible();
  await page.keyboard.press("Escape");

  const nav = page.getByRole("navigation", { name: "主导航" });
  await nav.getByRole("link", { name: "节点" }).click();
  await page.getByRole("link", { name: /Virtual NAS/u }).click();
  await expect(page.getByRole("button", { name: "NAS load" })).toHaveCount(1);
  const nodeCheckRow = page
    .getByRole("region", { name: "检查" })
    .getByRole("listitem")
    .filter({ hasText: "NAS load" });
  await nodeCheckRow
    .getByRole("group", { name: "近期求值记录" })
    .getByRole("button")
    .last()
    .click();
  const evalDetail = nodeCheckRow.getByRole("region", {
    name: "NAS load 求值详情",
  });
  await expect(evalDetail.getByText("Revised assessment")).toBeVisible();
  await evalDetail.getByRole("button", { name: "收起求值详情" }).click();

  // Verify HTTP check uptime & collection payloads match rendered counts.
  const nodeId = new URL(page.url()).pathname.split("/").pop() ?? "";
  const [uptimeRes, collectionRes] = await Promise.all([
    fetch(new URL("/api/checks/nas-load/uptime", world.url), { headers }),
    fetch(
      new URL(
        `/api/check-results?node=${encodeURIComponent(nodeId)}&include=recent,uptime`,
        world.url,
      ),
      { headers },
    ),
  ]);
  expect(uptimeRes.status).toBe(200);
  expect(collectionRes.status).toBe(200);
  const uptime = checkUptimeDetailSchema.parse(await uptimeRes.json());
  const collection = checkResultsCollectionSchema.parse(
    await collectionRes.json(),
  );
  const nasItem = collection.items.find((item) => item.checkId === "nas-load");
  expect(nasItem?.uptime).toEqual({
    from: uptime.from,
    to: uptime.to,
    status: uptime.status,
    availability: uptime.availability,
    counts: uptime.counts,
    days: uptime.days,
    gaps: uptime.gaps,
  });
  const recentButtons = await nodeCheckRow
    .getByRole("group", { name: "近期求值记录" })
    .getByRole("button")
    .count();
  expect(recentButtons).toBe(nasItem?.recent?.evaluations.length);

  await page.getByRole("button", { name: "时间线" }).click();
  const dialog = page.getByRole("dialog", { name: "观察时间线" });
  await expect(dialog.getByText("降级 → 通过 · 检查修订")).toBeVisible();
  const before = world.clock.now() - 1_000;
  // Chromium omits trailing fractional zeros when serializing a datetime-local value.
  const localTime = await page.evaluate((at) => {
    const input = document.createElement("input");
    input.type = "datetime-local";
    input.value = new Date(at).toISOString().slice(0, -1);
    return input.value;
  }, before);
  await dialog.getByLabel(/观察时刻/u).fill(localTime);
  await dialog.getByRole("button", { name: "应用" }).click();
  await nodeCheckRow
    .getByRole("group", { name: "近期求值记录" })
    .getByRole("button")
    .last()
    .click();
  await expect(evalDetail.getByText("First assessment")).toBeVisible();
  await expect(page.getByRole("banner").getByRole("time")).toHaveAttribute(
    "datetime",
    new Date(before).toISOString(),
  );
});

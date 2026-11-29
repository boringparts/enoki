import { loadNetworkScenario } from "@enoki/test-scenarios";

import { expect, test } from "./fixtures.ts";

test("shows check responsibility, roaming sleep, uptime, and revision source across the Web surfaces", async ({
  page,
  world,
}) => {
  const scenario = await loadNetworkScenario(world, "standard-home");
  const headers = {
    Authorization: `Bearer ${world.adminToken}`,
    "Content-Type": "application/json",
  };
  const pull = () =>
    fetch(new URL("/api/workspace/pull", world.url), { headers });
  const push = async (files: Record<string, string>) => {
    const { state, files: active } = await (await pull()).json();
    const result = await fetch(new URL("/api/workspace/push", world.url), {
      method: "POST",
      headers,
      body: JSON.stringify({ state, files: { ...active, ...files } }),
    });
    expect(result.status, await result.text()).toBe(200);
  };
  const files = {
    "checks/battery.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Battery", source: "Roaming phone", ttlSeconds: 20,
  evaluate(ctx) { return ctx.self.metric("battery.charge_pct") > 15 ? ctx.up() : ctx.degraded("Charge soon"); }
} satisfies CheckDefinition;`,
    "checks/reachability.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Phone reachability", source: "Home router", target: { node: "Roaming phone" }, ttlSeconds: 120,
  evaluate(ctx) { return ctx.self.attr("probe.phone_reachable") ? ctx.up() : ctx.down("Phone unreachable"); }
} satisfies CheckDefinition;`,
    "checks/guest.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Guest service", source: "Home guest", ttlSeconds: 60,
  evaluate(ctx) { return ctx.degraded("Slow response"); }
} satisfies CheckDefinition;`,
  };
  await push(files);
  await page.goto(new URL("/nodes", world.url).href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();
  const phone = page.getByRole("link", { name: /Roaming phone/u });
  await expect(phone.getByText("全部通过")).toBeVisible();
  await expect(
    page.getByRole("link", { name: /Home NAS/u }).getByText("未设检查"),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: /Home guest/u }).getByText("降级"),
  ).toBeVisible();

  await expect(
    page.getByRole("link", { name: /remote-peer/u }).getByText("状态未知"),
  ).toBeVisible();

  const nav = page.getByRole("navigation", { name: "主导航" });
  await nav.getByRole("link", { name: "拓扑" }).click();
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const tile = canvas.getByRole("link", { name: "Roaming phone" });
  await expect(tile.getByTitle("全部通过")).toBeVisible();
  const skeleton = canvas.getByRole("img", {
    name: "Home router → living-room",
  });
  await expect(skeleton).toHaveCount(1);
  const probeLink = canvas.getByRole("img", { name: /Phone reachability/u });
  await expect(probeLink).toHaveCount(0);
  await page.getByLabel("显示检查连线").check();
  await expect(probeLink).toHaveCount(1);
  await expect(skeleton).toHaveCount(1);
  await expect(tile).toBeVisible();
  await page.getByLabel("显示检查连线").uncheck();
  await expect(probeLink).toHaveCount(0);
  await expect(skeleton).toHaveCount(1);

  await scenario.advance();
  await scenario.advance();
  await nav.getByRole("link", { name: "节点" }).click();
  await expect(phone.getByText("预期休眠")).toBeVisible();
  await phone.click();
  await expect(page.getByRole("group", { name: "节点在线态" })).toHaveText(
    "预期休眠",
  );
  await expect(
    page
      .getByRole("listitem")
      .filter({ hasText: "Battery" })
      .getByText("未知", { exact: true }),
  ).toBeVisible();

  await scenario.advance();
  await page.reload();
  await expect(page.getByRole("group", { name: "节点在线态" })).toHaveText(
    "预期休眠",
  );
  await expect(page.getByText("故障", { exact: true }).first()).toBeVisible();
  await expect(
    page
      .getByRole("listitem")
      .filter({ hasText: "Battery" })
      .getByText("未知", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Phone unreachable", { exact: true }),
  ).toBeVisible();

  world.clock.advance(1_000);
  await push({
    ...files,
    "checks/reachability.ts": files["checks/reachability.ts"].replace(
      "Phone unreachable",
      "No response from phone",
    ),
  });
  await nav.getByRole("link", { name: "全局" }).click();
  const matrix = page.getByRole("region", { name: "90 天可用率" });
  const row = matrix
    .getByRole("listitem")
    .filter({ hasText: "Phone reachability" });
  await expect(row.getByLabel("90 天求值记录")).toBeVisible();
  await row.getByRole("button", { name: "Phone reachability" }).click();
  const inspector = page.getByRole("dialog", { name: "Phone reachability" });
  await expect(inspector.getByText(/No response from phone/u)).toBeVisible();
  await inspector.getByRole("button", { name: "修订差异" }).click();
  await expect(inspector.getByText(/^-.*Phone unreachable/u)).toBeVisible();
  await expect(
    inspector.getByText(/^\+.*No response from phone/u),
  ).toBeVisible();
});

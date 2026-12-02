import { loadNetworkScenario } from "@enoki/test-scenarios";

import { expect, test } from "./fixtures.ts";

test("renders projected blocks progressively and opens the same whiteboard beside the topology", async ({
  page,
  world,
}) => {
  await loadNetworkScenario(world, "standard-home");
  const headers = {
    Authorization: `Bearer ${world.adminToken}`,
    "Content-Type": "application/json",
  };
  const { state, files } = await (
    await fetch(new URL("/api/workspace/pull", world.url), { headers })
  ).json();
  const response = await fetch(new URL("/api/workspace/push", world.url), {
    method: "POST",
    headers,
    body: JSON.stringify({
      state,
      files: {
        ...files,
        "checks/box.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default { name: "Home NAS check", source: "Home NAS", ttlSeconds: 60, evaluate(ctx) { return ctx.up(); } } satisfies CheckDefinition;`,
        "lenses/fleet.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  project(ctx) {
    return [
      ctx.stat({ id: "count", title: "Fleet size", value: String(ctx.nodes().length) }),
      ctx.series({ id: "load", title: "Fleet load", unit: "count", lines: [
        { label: "Home NAS load", node: "Home NAS", metricKey: "sys.load_1m" },
      ] }),
    ];
  },
} satisfies LensDefinition;`,
        "lenses/box.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  project(ctx) {
    const load = ctx.self.metric("sys.load_1m");
    if (ctx.self.attr("sys.name") !== "Home NAS" || load === undefined) return [];
    return [
      ctx.meter({ id: "load", title: "One-minute load", current: load, max: 20 }),
      ctx.stat({ id: "value", title: "Current load", value: String(load) }),
      ctx.stat({ id: "another", title: "Load headroom", value: String(20 - load) }),
      ctx.series({ id: "series", title: "Load averages", unit: "count", lines: [
        { label: "One minute", node: ctx.self.id, metricKey: "sys.load_1m" },
        { label: "Five minutes", node: ctx.self.id, metricKey: "sys.load_5m" },
      ] }),
      ctx.table({ id: "table", title: "Host details", columns: [{ key: "name", label: "Host" }], rows: [{ name: String(ctx.self.attr("sys.name")) }] }),
    ];
  },
} satisfies LensDefinition;`,
      },
    }),
  });
  expect(response.status, await response.text()).toBe(200);

  await page.goto(new URL("/nodes", world.url).href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();
  const boxCard = page.getByRole("link", { name: /Home NAS/u });
  await expect(boxCard.getByText("One-minute load")).toBeVisible();
  await expect(boxCard.getByText("Current load")).toBeVisible();
  await expect(boxCard.getByText("Load headroom")).toBeVisible();
  await expect(boxCard.getByRole("img", { name: "全部通过" })).toBeVisible();
  await expect(boxCard.getByText("Host details")).toHaveCount(0);
  await expect(
    page
      .getByRole("link", { name: /terminal/u })
      .getByRole("img", { name: "未设检查" }),
  ).toBeVisible();
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "拓扑" })
    .click();
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const box = canvas.getByRole("link", { name: "Home NAS", exact: true });
  const peer = canvas.getByRole("link", { name: "terminal", exact: true });
  await expect(box.getByText(/One-minute load/u)).toBeVisible();
  await expect(box.getByText("根分区")).toBeVisible();
  await expect(box.getByText("Load headroom")).toHaveCount(0);
  await expect(box.getByTitle("全部通过")).toBeVisible();
  await expect(peer.getByTitle("未设检查")).toBeVisible();
  await box.click();
  const drawer = page.getByRole("dialog", { name: "Home NAS" });
  await expect(
    drawer.getByRole("progressbar", { name: "One-minute load" }),
  ).toBeVisible();
  await expect(
    drawer.getByRole("region", { name: "90 天可用率" }),
  ).toBeVisible();
  await expect(
    drawer.getByRole("figure", { name: "Load averages" }).locator("canvas"),
  ).toBeVisible();
  await expect(
    drawer.getByRole("table", { name: "Host details" }).getByText("Home NAS"),
  ).toBeVisible();
  await expect(
    drawer.getByRole("figure", { name: "sys.cpu_count" }).locator("canvas"),
  ).toBeVisible();
  await expect(drawer.getByRole("figure", { name: "sys.load_5m" })).toHaveCount(
    0,
  );
  await expect(page).toHaveURL(/\/topology$/u);

  await drawer.getByRole("button", { name: "关闭" }).click();
  await peer.click();
  const peerDrawer = page.getByRole("dialog", { name: "terminal" });
  await expect(
    peerDrawer.getByRole("heading", { name: "terminal" }),
  ).toBeVisible();
  await expect(peerDrawer.getByRole("progressbar")).toHaveCount(0);
  await expect(
    peerDrawer.getByRole("figure", { name: "Load averages" }),
  ).toHaveCount(0);
  await expect(peerDrawer.getByRole("table")).toHaveCount(0);
  await peerDrawer.getByRole("button", { name: "关闭" }).click();
  await box.click();
  await drawer.getByRole("link", { name: "打开完整白板" }).click();
  await expect(page).toHaveURL(/\/nodes\/n\d+$/u);
  await expect(page.getByRole("heading", { name: "Home NAS" })).toBeVisible();
  await expect(
    page.getByRole("figure", { name: "Load averages" }).locator("canvas"),
  ).toBeVisible();
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "主页" })
    .click();
  await expect(page.getByText("Fleet size")).toBeVisible();
  const fleetLoad = page.getByRole("figure", { name: "Fleet load" });
  await fleetLoad.locator("canvas").hover({ force: true });
  await expect(
    fleetLoad.getByText(/^202[0-9]-[0-9]{2}-[0-9]{2} [0-9:]+$/u),
  ).toBeVisible();
  await expect(
    page
      .getByRole("figure", { name: "sys.cpu_count", exact: true })
      .first()
      .locator("canvas"),
  ).toBeVisible();
  const order = await page.locator("main").innerText();
  expect(order.indexOf("Fleet size")).toBeLessThan(
    order.indexOf("90 天可用率"),
  );
  expect(order.indexOf("90 天可用率")).toBeLessThan(
    order.indexOf("Fleet load"),
  );
});

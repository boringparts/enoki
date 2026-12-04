import { loadNetworkScenario } from "@enoki/test-scenarios";

import { expect, test } from "./fixtures.ts";

test("renders projected blocks progressively and opens the same whiteboard beside the topology", async ({
  page,
  world,
}) => {
  await loadNetworkScenario(world, "hybrid-home");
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
export default { name: "nas check", source: "nas", ttlSeconds: 60, evaluate(ctx) { return ctx.up(); } } satisfies CheckDefinition;`,
        "lenses/fleet-count.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "stat",
  id: "count",
  title: "Fleet size",
  project(ctx) {
    return ctx.stat({ value: ctx.nodes().length });
  },
} satisfies LensDefinition;`,
        "lenses/fleet-load.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  id: "load",
  title: "Fleet load",
  project(ctx) {
    return ctx.series({
      lines: [{ label: "nas load", node: "nas", metricKey: "sys.load_1m" }],
    });
  },
} satisfies LensDefinition;`,
        "lenses/box-load.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "meter",
  id: "load",
  title: "One-minute load",
  project(ctx) {
    const load = ctx.self.metric("sys.load_1m");
    if (ctx.self.attr("sys.name") !== "nas" || load === undefined) return ctx.notApplicable();
    return ctx.meter({ current: load, max: 20 });
  },
} satisfies LensDefinition;`,
        "lenses/box-value.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "value",
  title: "Current load",
  project(ctx) {
    const load = ctx.self.metric("sys.load_1m");
    if (ctx.self.attr("sys.name") !== "nas" || load === undefined) return ctx.notApplicable();
    return ctx.stat({ value: load });
  },
} satisfies LensDefinition;`,
        "lenses/box-headroom.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "another",
  title: "Load headroom",
  project(ctx) {
    const load = ctx.self.metric("sys.load_1m");
    if (ctx.self.attr("sys.name") !== "nas" || load === undefined) return ctx.notApplicable();
    return ctx.stat({ value: 20 - load });
  },
} satisfies LensDefinition;`,
        "lenses/box-series.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "series",
  id: "series",
  title: "Load averages",
  project(ctx) {
    const load = ctx.self.metric("sys.load_1m");
    if (ctx.self.attr("sys.name") !== "nas" || load === undefined) return ctx.notApplicable();
    return ctx.series({
      lines: [
        { label: "One minute", node: ctx.self.id, metricKey: "sys.load_1m" },
        { label: "Five minutes", node: ctx.self.id, metricKey: "sys.load_5m" },
      ],
    });
  },
} satisfies LensDefinition;`,
        "lenses/box-table.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "table",
  id: "table",
  title: "Host details",
  project(ctx) {
    const load = ctx.self.metric("sys.load_1m");
    if (ctx.self.attr("sys.name") !== "nas" || load === undefined) return ctx.notApplicable();
    return ctx.table({
      columns: [{ key: "name", label: "Host" }],
      rows: [{ name: String(ctx.self.attr("sys.name")) }],
    });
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
  const boxCard = page.getByRole("article", { name: /nas/u });
  await expect(boxCard.getByText("One-minute load")).toBeVisible();
  await expect(boxCard.getByText("Current load")).toBeVisible();
  await expect(boxCard.getByText("Load headroom")).toBeVisible();
  await expect(boxCard.getByRole("img", { name: "全部通过" })).toBeVisible();
  await expect(boxCard.getByText("Host details")).toHaveCount(0);
  await expect(
    page
      .getByRole("link", { name: /laptop/u })
      .getByRole("img", { name: "未设检查" }),
  ).toBeVisible();
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "拓扑" })
    .click();
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const box = canvas.getByRole("link", { name: "nas", exact: true });
  const peer = canvas.getByRole("link", { name: "laptop", exact: true });
  await expect(box.getByText(/One-minute load/u)).toBeVisible();
  await expect(box.getByText("根分区")).toBeVisible();
  await expect(box.getByText("Load headroom")).toHaveCount(0);
  await expect(box.getByTitle("全部通过")).toBeVisible();
  await expect(peer.getByTitle("未设检查")).toBeVisible();
  await box.click();
  const drawer = page.getByRole("dialog", { name: "nas" });
  await expect(
    drawer.getByRole("progressbar", { name: "One-minute load" }),
  ).toBeVisible();
  await expect(drawer.getByRole("region", { name: "检查" })).toBeVisible();
  const drawerLoad = drawer.getByRole("figure", { name: "Load averages" });
  await drawerLoad.scrollIntoViewIfNeeded();
  await expect(drawerLoad.locator("canvas")).toBeVisible();
  await expect(
    drawer.getByRole("table", { name: "Host details" }).getByText("nas"),
  ).toBeVisible();
  // Unconsumed raw metrics never leak as fallback charts onto the overview whiteboard.
  await expect(
    drawer.getByRole("figure", { name: "sys.cpu_count" }),
  ).toHaveCount(0);
  await expect(drawer.getByRole("figure", { name: "sys.load_5m" })).toHaveCount(
    0,
  );
  await expect(page).toHaveURL(/\/topology$/u);

  // Raw continuous metrics live inside the "护栏与观测" tab and expand charts on demand.
  await drawer.getByRole("tab", { name: "护栏与观测" }).click();
  await drawer.getByRole("button", { name: /\bsys\.cpu_count\b/u }).click();
  await expect(
    drawer.getByRole("figure", { name: "sys.cpu_count" }).locator("canvas"),
  ).toBeVisible();
  await drawer.getByRole("tab", { name: "概览" }).click();

  // Open current lens source from the topology drawer.
  await drawer.getByRole("button", { name: "Host details" }).click();
  const drawerLens = page.getByRole("dialog", { name: "Host details" });
  await expect(drawerLens.getByText("当前透镜")).toBeVisible();
  await expect(drawerLens.getByText(/lenses\/box-table\.ts/u)).toBeVisible();
  await drawerLens.getByRole("button", { name: "关闭" }).click();

  await drawer.getByRole("button", { name: "关闭" }).click();
  await peer.click();
  const peerDrawer = page.getByRole("dialog", { name: "laptop" });
  await expect(
    peerDrawer.getByRole("heading", { name: "laptop" }),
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
  await expect(page.getByRole("heading", { name: "nas" })).toBeVisible();
  await expect(
    page.getByRole("figure", { name: "Load averages" }).locator("canvas"),
  ).toBeVisible();

  // Open current lens source from the standalone node view.
  await page.getByRole("button", { name: "Load averages" }).click();
  const nodeLens = page.getByRole("dialog", { name: "Load averages" });
  await expect(nodeLens.getByText("当前透镜")).toBeVisible();
  await expect(nodeLens.getByText(/sys\.load_5m/u)).toBeVisible();
  await nodeLens.getByRole("button", { name: "关闭" }).click();

  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "主页" })
    .click();
  await expect(page.getByText("Fleet size")).toBeVisible();

  // Open current lens source from the global view.
  await page.getByRole("button", { name: "Fleet size" }).click();
  const globalLens = page.getByRole("dialog", { name: "Fleet size" });
  await expect(globalLens.getByText("当前透镜")).toBeVisible();
  await expect(globalLens.getByText(/ctx\.nodes\(\)\.length/u)).toBeVisible();
  await globalLens.getByRole("button", { name: "关闭" }).click();

  const fleetLoad = page.getByRole("figure", { name: "Fleet load" });
  await fleetLoad.locator("canvas").hover({ force: true });
  await expect(
    fleetLoad.getByText(/^202[0-9]-[0-9]{2}-[0-9]{2} [0-9:]+$/u),
  ).toBeVisible();
  await expect(
    fleetLoad.locator("[data-chart-tooltip]").getByText("UTC"),
  ).toBeVisible();
  await expect(
    page.getByRole("figure", { name: "sys.cpu_count", exact: true }),
  ).toHaveCount(0);
  const order = await page.locator("main").innerText();
  expect(order.indexOf("nas check")).toBeLessThan(order.indexOf("Fleet size"));
  expect(order.indexOf("Fleet size")).toBeLessThan(order.indexOf("Fleet load"));
});

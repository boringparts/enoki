import { createScenarioClient } from "@enoki/test-scenarios";

import { expect, test } from "./fixtures.ts";

test("renders projected blocks progressively and opens the same whiteboard beside the topology", async ({
  page,
  world,
}) => {
  const scenario = createScenarioClient(world);
  const start = world.clock.now();
  for (const [observerId, title] of [
    ["box", "Box"],
    ["peer", "Peer"],
  ] as const) {
    const { edgeToken } = await scenario.issueEdgeToken(observerId);
    for (const offset of [0, 10_000]) {
      await scenario.ingest(edgeToken, {
        observerId,
        envelopeId: String(offset),
        collectorId: "fixture:app",
        collectorVersion: "v1",
        observedAt: start + offset,
        leaseMs: 90_000,
        output: {
          topology: { anchors: [`machine:${observerId}`] },
          attributes: { "sys.name": title },
          metrics:
            observerId === "peer"
              ? []
              : [
                  { key: "app.load", kind: "gauge", unit: "count", value: 12 },
                  { key: "app.rate", kind: "gauge", unit: "count", value: 3 },
                  { key: "app.queue", kind: "gauge", unit: "count", value: 7 },
                ],
        },
      });
    }
  }
  world.clock.advance(10_000);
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
export default { name: "Box check", source: "Box", ttlSeconds: 60, evaluate(ctx) { return ctx.up(); } } satisfies CheckDefinition;`,
        "lenses/fleet.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  project(ctx) {
    return [
      ctx.stat({ id: "count", title: "Fleet size", value: String(ctx.nodes().length) }),
      ctx.series({ id: "load", title: "Fleet load", unit: "count", lines: [
        { label: "Box load", node: "Box", metricKey: "app.load" },
      ] }),
    ];
  },
} satisfies LensDefinition;`,
        "lenses/box.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  project(ctx) {
    const load = ctx.self.metric("app.load");
    if (load === undefined) return [];
    return [
      ctx.meter({ id: "load", title: "Queue limit", current: load, max: 20 }),
      ctx.stat({ id: "value", title: "Current load", value: String(load) }),
      ctx.stat({ id: "another", title: "Remaining", value: String(20 - load) }),
      ctx.series({ id: "series", title: "Work vectors", unit: "count", lines: [
        { label: "Load", node: ctx.self.id, metricKey: "app.load" },
        { label: "Rate", node: ctx.self.id, metricKey: "app.rate" },
      ] }),
      ctx.table({ id: "table", title: "Work detail", columns: [{ key: "name", label: "Job" }], rows: [{ name: "Compute" }] }),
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
  const boxCard = page.getByRole("link", { name: /Box/u });
  await expect(boxCard.getByText("Queue limit")).toBeVisible();
  await expect(boxCard.getByText("Current load")).toBeVisible();
  await expect(boxCard.getByText("Remaining")).toBeVisible();
  await expect(boxCard.getByText("全部通过")).toBeVisible();
  await expect(boxCard.getByText("Work detail")).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: /Peer/u }).getByText("未设检查"),
  ).toBeVisible();
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "拓扑" })
    .click();
  const canvas = page.getByRole("group", { name: "网络拓扑" });
  const box = canvas.getByRole("link", { name: "Box", exact: true });
  const peer = canvas.getByRole("link", { name: "Peer", exact: true });
  await expect(box.getByText(/Queue limit/u)).toBeVisible();
  await expect(box.getByText(/Current load/u)).toBeVisible();
  await expect(box.getByText("Remaining")).toHaveCount(0);
  await expect(box.getByTitle("全部通过")).toBeVisible();
  await expect(peer.getByTitle("未设检查")).toBeVisible();
  await box.click();
  const drawer = page.getByRole("dialog", { name: "Box" });
  await expect(
    drawer.getByRole("progressbar", { name: "Queue limit" }),
  ).toBeVisible();
  await expect(
    drawer.getByRole("region", { name: "90 天可用率" }),
  ).toBeVisible();
  await expect(
    drawer.getByRole("figure", { name: "Work vectors" }).locator("canvas"),
  ).toBeVisible();
  await expect(
    drawer.getByRole("table", { name: "Work detail" }).getByText("Compute"),
  ).toBeVisible();
  await expect(
    drawer.getByRole("figure", { name: "app.queue" }).locator("canvas"),
  ).toBeVisible();
  await expect(drawer.getByRole("figure", { name: "app.rate" })).toHaveCount(0);
  await expect(page).toHaveURL(/\/topology$/u);

  await peer.click();
  const peerDrawer = page.getByRole("dialog", { name: "Peer" });
  await expect(peerDrawer.getByRole("heading", { name: "Peer" })).toBeVisible();
  await expect(peerDrawer.getByRole("progressbar")).toHaveCount(0);
  await expect(peerDrawer.getByRole("figure")).toHaveCount(0);
  await expect(peerDrawer.getByRole("table")).toHaveCount(0);
  await box.click();
  await drawer.getByRole("link", { name: "打开完整白板" }).click();
  await expect(page).toHaveURL(/\/nodes\/n\d+$/u);
  await expect(page.getByRole("heading", { name: "Box" })).toBeVisible();
  await expect(
    page.getByRole("figure", { name: "Work vectors" }).locator("canvas"),
  ).toBeVisible();
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "全局" })
    .click();
  await expect(page.getByText("Fleet size")).toBeVisible();
  const fleetLoad = page.getByRole("figure", { name: "Fleet load" });
  await fleetLoad.locator("canvas").hover({ force: true });
  await expect(
    fleetLoad.getByText(/^2025-01-01 00:00:(?:00|10)$/u),
  ).toBeVisible();
  await expect(
    page.getByRole("figure", { name: "app.queue" }).locator("canvas"),
  ).toBeVisible();
  const order = await page.locator("main").innerText();
  expect(order.indexOf("Fleet size")).toBeLessThan(
    order.indexOf("90 天可用率"),
  );
  expect(order.indexOf("90 天可用率")).toBeLessThan(
    order.indexOf("Fleet load"),
  );
});

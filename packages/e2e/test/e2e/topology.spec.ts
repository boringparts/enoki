import { loadNetworkScenario } from "@enoki/test-scenarios";

import { expect, test } from "./fixtures.ts";

test("can retry an interrupted topology download in the current view", async ({
  page,
  context,
  world,
}) => {
  await loadNetworkScenario(world, "hybrid-home");
  await page.goto(new URL("/nodes", world.url).href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();
  await expect(
    page.getByRole("link", { name: /router/iu }).first(),
  ).toBeVisible();

  await context.route(
    "**/assets/*.js",
    (route) => route.abort("connectionreset"),
    {
      times: 1,
    },
  );
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "拓扑" })
    .click();
  await expect(page.getByRole("alert")).toContainText("暂时无法绘制拓扑");
  const download = context.waitForEvent("response", (response) =>
    new URL(response.url()).pathname.startsWith("/assets/"),
  );
  await page.getByRole("button", { name: "重试" }).click();
  const tile = page
    .getByRole("group", { name: "网络拓扑" })
    .getByRole("link", { name: "router", exact: true })
    .first();
  await expect(tile).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  const asset = await download;
  expect(asset.headers()["content-encoding"]).toBeTruthy();
  expect(asset.headers()["cache-control"]).toContain("immutable");
});

test("opens the same node from the grid and from the fitted interactive LAN topology", async ({
  page,
  world,
}) => {
  await loadNetworkScenario(world, "all-in-one");
  await page.setViewportSize({ width: 1100, height: 820 });
  await page.goto(new URL("/nodes", world.url).href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();

  const hostCard = page.getByRole("link", { name: /Virtualization host/u });
  await expect(hostCard).toBeVisible();
  const href = await hostCard.getAttribute("href");
  expect(href).toMatch(/^\/nodes\//u);
  await hostCard.click();
  await expect(
    page.getByRole("heading", { name: "Virtualization host" }),
  ).toBeVisible();
  await expect(page.getByRole("group", { name: "节点在线态" })).toHaveText(
    "在线",
  );
  await expect(page.getByText("10.8.10.2", { exact: true })).toBeVisible();
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "拓扑" })
    .click();

  const canvas = page.getByRole("group", { name: "网络拓扑", exact: true });
  const fit = page.getByRole("button", { name: "适应画布" });
  const host = canvas.getByRole("link", {
    name: "Virtualization host",
    exact: true,
  });
  const guest = canvas.getByRole("link", { name: "Virtual NAS", exact: true });
  await expect(host).toHaveAttribute("href", href!);
  const nodePositions = () =>
    Promise.all([host.boundingBox(), guest.boundingBox()]);
  await fit.click();
  const fitted = await nodePositions();
  const viewport = await canvas.boundingBox();
  expect(viewport).not.toBeNull();
  if (viewport === null) return;
  const header = await page.getByRole("banner").boundingBox();
  expect(header).not.toBeNull();
  expect(viewport.x).toBe(0);
  expect(viewport.y).toBeCloseTo((header?.y ?? 0) + (header?.height ?? 0), 0);
  expect(viewport.width).toBe(1100);
  expect(viewport.y + viewport.height).toBe(820);
  await page.mouse.move(viewport.x + 12, viewport.y + 12);
  await page.mouse.wheel(0, -240);
  await expect
    .poll(async () => (await host.boundingBox())?.width ?? 0)
    .toBeGreaterThan(fitted[0]!.width);
  const zoomed = (await host.boundingBox())!;
  await page.mouse.move(viewport.x + 12, viewport.y + 12);
  await page.mouse.down();
  await page.mouse.move(viewport.x + 75, viewport.y + 68, { steps: 4 });
  await page.mouse.up();
  await expect
    .poll(async () => (await host.boundingBox())?.x ?? 0)
    .toBeGreaterThan(zoomed.x + 10);
  expect((await host.boundingBox())?.width).toBeCloseTo(zoomed.width);
  await fit.click();
  await expect.poll(nodePositions).toEqual(fitted);

  await page.mouse.move(viewport.x + 500, viewport.y + 350);
  await page.mouse.wheel(0, -90);
  await expect
    .poll(async () => (await host.boundingBox())?.width ?? 0)
    .toBeGreaterThan(fitted[0]!.width);
  const camera = await nodePositions();
  await host.click();
  const drawer = page.getByRole("dialog", { name: "Virtualization host" });
  await expect(
    drawer.getByRole("heading", { name: "Virtualization host" }),
  ).toBeVisible();
  await expect(drawer.getByRole("group", { name: "节点在线态" })).toHaveText(
    "在线",
  );
  await expect(page).toHaveURL(/\/topology$/u);
  expect(await canvas.boundingBox()).toEqual(viewport);
  await expect.poll(nodePositions).toEqual(camera);

  await guest.click();
  const guestDrawer = page.getByRole("dialog", { name: "Virtual NAS" });
  await expect(
    guestDrawer.getByRole("heading", { name: "Virtual NAS" }),
  ).toBeVisible();
  await expect(drawer).toBeHidden();
  await expect(guest).toHaveAttribute("aria-expanded", "true");
  await expect(host).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Escape");
  await expect(guestDrawer).toBeHidden();
  await expect(guest).toBeFocused();
  expect(await canvas.boundingBox()).toEqual(viewport);
  await expect.poll(nodePositions).toEqual(camera);

  await page.setViewportSize({ width: 390, height: 820 });
  await expect(host).toBeInViewport();
  await expect(guest).toBeInViewport();
  await fit.click();
  const narrowViewport = await canvas.boundingBox();
  const narrowCamera = await nodePositions();
  await host.click();
  await expect(
    drawer.getByRole("heading", { name: "Virtualization host" }),
  ).toBeVisible();
  await guest.click();
  await expect(
    guestDrawer.getByRole("heading", { name: "Virtual NAS" }),
  ).toBeVisible();
  await guestDrawer.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(guestDrawer).toBeHidden();
  expect(await canvas.boundingBox()).toEqual(narrowViewport);
  await expect.poll(nodePositions).toEqual(narrowCamera);
});

test("keeps the shared cloud gateway label readable at both viewport sizes", async ({
  page,
  world,
}) => {
  await loadNetworkScenario(world, "hybrid-home");
  await page.goto(new URL("/topology", world.url).href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();
  const canvas = page.getByRole("group", { name: "网络拓扑", exact: true });
  const gateway = canvas.getByRole("link", {
    name: "10.12.0.1",
    exact: true,
  });
  const title = gateway.getByText("10.12.0.1", { exact: true });
  for (const [width, height, minimumFontSize] of [
    [1440, 900, 12],
    [390, 820, 8],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(() =>
        title.evaluate(
          (element) =>
            (Number.parseFloat(getComputedStyle(element).fontSize) *
              element.getBoundingClientRect().height) /
            (element as HTMLElement).offsetHeight,
        ),
      )
      .toBeGreaterThanOrEqual(minimumFontSize);
  }
  const href = await gateway.getAttribute("href");
  expect(href).not.toBeNull();
  await gateway.click();
  const heading = page.getByRole("heading", {
    name: "10.12.0.1",
    exact: true,
  });
  await expect(heading).toBeVisible();
  await page.getByRole("link", { name: "打开完整白板" }).click();
  await expect(page).toHaveURL(new URL(href!, world.url).href);
  await page.reload();
  await expect(heading).toBeVisible();
});

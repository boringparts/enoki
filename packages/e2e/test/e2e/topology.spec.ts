import {
  loadNetworkScenario,
  loadScenarioContent,
} from "@enoki/test-scenarios";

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

test("refreshes live topology and drawer together while keeping camera, handles out-of-order switch, and renders full-width node view", async ({
  page,
  world,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  const scenario = await loadNetworkScenario(world, "hybrid-home");
  await loadScenarioContent(world, "hybrid-home");
  // Advance to baseline so router, nas and laptop all have steady metrics and attributes.
  await scenario.advance();

  await page.clock.install();
  const apiRequests: { path: string; at: string | null }[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.pathname === "/api/topology" ||
      url.pathname === "/api/lens-results" ||
      url.pathname.startsWith("/api/nodes/")
    ) {
      apiRequests.push({ path: url.pathname, at: url.searchParams.get("at") });
    }
  });

  await page.goto(new URL("/topology", world.url).href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();

  const canvas = page.getByRole("group", { name: "网络拓扑", exact: true });
  const routerTile = canvas
    .getByRole("link", { name: "router", exact: true })
    .first();
  const nasTile = canvas
    .getByRole("link", { name: "nas", exact: true })
    .first();
  const laptopTile = canvas
    .getByRole("link", { name: "laptop", exact: true })
    .first();
  await expect(routerTile).toBeVisible();

  // Zoom canvas and toggle check links before opening drawer.
  const toggle = page.getByRole("checkbox", { name: "显示检查" });
  await toggle.click();
  await expect(toggle).toBeChecked();
  const viewport = (await canvas.boundingBox())!;
  await page.mouse.move(viewport.x + 120, viewport.y + 120);
  await page.mouse.wheel(0, -180);
  await expect
    .poll(async () => (await routerTile.boundingBox())!.width)
    .toBeGreaterThan(100);
  const zoomedBox = (await routerTile.boundingBox())!;

  await routerTile.click();
  const routerDrawer = page.getByRole("dialog", { name: "router" });
  await expect(
    routerDrawer.getByRole("heading", { name: "router" }),
  ).toBeVisible();
  await routerDrawer.getByRole("tab", { name: "护栏与观测" }).click();
  await routerDrawer.getByText("历史修订", { exact: true }).first().click();
  const scrollBox = routerDrawer.locator(".overflow-y-auto");
  const savedScroll = await scrollBox.evaluate((el) => {
    el.scrollTop = 50;
    return el.scrollTop;
  });
  expect(savedScroll).toBe(50);

  // Advance scenario & clock together; 30s live refresh fetches topology + open drawer with the exact same `at`.
  const before = world.clock.now();
  const nextAt = (await scenario.advance()) ?? before;
  const elapsed = Math.max(30_000, nextAt - before);
  apiRequests.length = 0;
  await page.clock.fastForward(elapsed);
  await expect.poll(() => apiRequests.length).toBeGreaterThanOrEqual(4);
  const roundRequests = apiRequests.slice(-4);
  expect(roundRequests.map((entry) => entry.path).sort()).toEqual([
    "/api/lens-results",
    expect.stringMatching(/^\/api\/nodes\/[^/]+$/u),
    expect.stringMatching(/^\/api\/nodes\/[^/]+\/metrics$/u),
    "/api/topology",
  ]);
  expect(roundRequests[0]!.at).toBeTruthy();
  expect(new Set(roundRequests.map((entry) => entry.at)).size).toBe(1);

  const afterBox = (await routerTile.boundingBox())!;
  expect(afterBox.width).toBeCloseTo(zoomedBox.width, 0);
  expect(afterBox.x).toBeCloseTo(zoomedBox.x, 0);
  expect(afterBox.y).toBeCloseTo(zoomedBox.y, 0);
  await expect(toggle).toBeChecked();
  await expect(routerTile).toHaveAttribute("aria-expanded", "true");
  expect(await scrollBox.evaluate((el) => el.scrollTop)).toBe(savedScroll);
  expect(
    await routerDrawer
      .getByRole("tab", { name: "护栏与观测" })
      .getAttribute("data-state"),
  ).toBe("active");

  // Out-of-order drawer switch: hold nas slow, click laptop (fails first -> retries inside drawer), late nas stays out.
  const nasHref = await nasTile.getAttribute("href");
  const laptopHref = await laptopTile.getAttribute("href");
  const releaseNas = Promise.withResolvers<void>();
  let laptopFailedOnce = false;
  await page.route(`**/api${nasHref}*`, async (route) => {
    await releaseNas.promise;
    await route.continue();
  });
  await page.route(`**/api${laptopHref}*`, async (route) => {
    if (!laptopFailedOnce) {
      laptopFailedOnce = true;
      await route.fulfill({ status: 500 });
      return;
    }
    await route.continue();
  });

  await nasTile.click();
  await laptopTile.click();
  const laptopDrawer = page.getByRole("dialog", { name: "laptop" });
  await expect(
    laptopDrawer.getByRole("button", { name: "重试" }),
  ).toBeVisible();
  releaseNas.resolve();
  await page.waitForTimeout(100);
  await expect(laptopDrawer.getByRole("heading", { name: "nas" })).toHaveCount(
    0,
  );
  await laptopDrawer.getByRole("button", { name: "重试" }).click();
  await expect(
    laptopDrawer.getByRole("heading", { name: "laptop" }),
  ).toBeVisible();

  // Drawer width is bounded by drawer container, while standalone NodeView fills full available width.
  const drawerArticleWidth = await laptopDrawer
    .locator("article")
    .evaluate((el) => el.getBoundingClientRect().width);
  expect(drawerArticleWidth).toBeLessThanOrEqual(528);

  await laptopDrawer.getByRole("link", { name: "打开完整白板" }).click();
  await expect(
    page.getByRole("heading", { name: "laptop", exact: true }),
  ).toBeVisible();
  const fullWidth = await page
    .locator("main article")
    .evaluate((el) => el.getBoundingClientRect().width);
  const mainInnerWidth = await page.locator("main").evaluate((el) => {
    const style = getComputedStyle(el);
    return (
      el.clientWidth -
      Number.parseFloat(style.paddingLeft) -
      Number.parseFloat(style.paddingRight)
    );
  });
  expect(fullWidth).toBeCloseTo(mainInnerWidth, 0);
  expect(fullWidth).toBeGreaterThan(1024);
});

test("absorbs late historical backfill on visibility return and centers retry inside exposed canvas", async ({
  page,
  context,
  world,
}) => {
  await page.setViewportSize({ width: 1200, height: 820 });
  const scenario = await loadNetworkScenario(world, "bypass-gateway");
  await loadScenarioContent(world, "bypass-gateway");
  // Advance up to `unplugged` (stopping before `recovered` uploads buffered samples).
  while (scenario.phase !== "unplugged") {
    await scenario.advance();
  }
  const historicalAt = world.clock.now();

  // Strip immutable caching on elk-worker responses so timeline-triggered failure tests can abort a fresh worker load.
  let failNextWorker = false;
  await context.route("**/assets/elk-worker*.js", async (route) => {
    if (failNextWorker) {
      failNextWorker = false;
      await route.abort("connectionreset");
      return;
    }
    const response = await route.fetch();
    const headers = { ...response.headers(), "cache-control": "no-store" };
    await route.fulfill({ response, headers });
  });

  await page.goto(new URL(`/topology?at=${historicalAt}`, world.url).href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();

  const canvas = page.getByRole("group", { name: "网络拓扑", exact: true });
  const splitTile = canvas.getByRole("link", {
    name: "Bypass client",
    exact: true,
  });
  await expect(splitTile).toBeVisible();
  await splitTile.click();
  const drawer = page.getByRole("dialog", { name: "Bypass client" });
  await expect(drawer.getByRole("group", { name: "节点在线态" })).toHaveText(
    "失联",
  );

  // Upload `recovered` phase containing buffered observations with observedAt <= historicalAt.
  await scenario.advance();
  const seenHistoricalAts: (string | null)[] = [];
  await page.route("**/api/nodes/*", async (route) => {
    seenHistoricalAts.push(
      new URL(route.request().url()).searchParams.get("at"),
    );
    await route.continue();
  });
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(drawer.getByRole("group", { name: "节点在线态" })).toHaveText(
    "在线",
  );
  expect(seenHistoricalAts).toEqual([String(historicalAt)]);

  // Change historical moment via Timeline UI while drawer is open and fail the worker script download once.
  const earlierAt = historicalAt - 1000;
  const localInput = await page.evaluate((at) => {
    const input = document.createElement("input");
    input.type = "datetime-local";
    input.step = "0.001";
    input.value = new Date(at).toISOString().slice(0, -1);
    return input.value;
  }, earlierAt);
  await page.getByRole("button", { name: "时间线" }).click();
  const timelineDialog = page.getByRole("dialog", { name: "观察时间线" });
  await timelineDialog.getByLabel(/观察时刻/u).fill(localInput);
  failNextWorker = true;
  await timelineDialog.getByRole("button", { name: "应用" }).click();
  const alert = page.getByRole("alert");
  await expect(alert).toBeVisible();
  await expect
    .poll(() =>
      drawer.evaluate((el) =>
        Math.abs(
          el.getBoundingClientRect().left - (el as HTMLElement).offsetLeft,
        ),
      ),
    )
    .toBeLessThan(1);
  const canvasBox = (await canvas.boundingBox())!;
  const drawerBox = (await drawer.boundingBox())!;
  const alertBox = (await alert.boundingBox())!;
  expect(alertBox.x + alertBox.width / 2).toBeCloseTo(
    canvasBox.x + (drawerBox.x - canvasBox.x) / 2,
    0,
  );
  expect(alertBox.y + alertBox.height / 2).toBeCloseTo(
    canvasBox.y + canvasBox.height / 2,
    0,
  );
  await alert.getByRole("button", { name: "重试" }).click();
  await expect(splitTile).toBeVisible();
});

test("recovers on cold start directly at /topology when initial layout worker download is interrupted", async ({
  page,
  context,
  world,
}) => {
  await loadNetworkScenario(world, "hybrid-home");
  await context.route(
    "**/assets/elk-worker*.js",
    (route) => route.abort("connectionreset"),
    {
      times: 1,
    },
  );
  await page.goto(new URL("/topology", world.url).href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();

  await expect(page.getByRole("alert")).toContainText("暂时无法绘制拓扑");
  const download = context.waitForEvent(
    "response",
    (response) =>
      new URL(response.url()).pathname.startsWith("/assets/") &&
      response.url().includes("elk-worker"),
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

test("shows single-stage centered topology preparation state and deduplicates background refresh failure toast until recovery", async ({
  page,
  world,
}) => {
  await page.setViewportSize({ width: 1200, height: 820 });
  await loadNetworkScenario(world, "hybrid-home");
  await page.clock.install();

  const holdInitialTopology = Promise.withResolvers<void>();
  let heldInitialTopology = false;
  let failBackgroundTopology = false;

  await page.route("**/api/topology*", async (route) => {
    if (!heldInitialTopology) {
      heldInitialTopology = true;
      await holdInitialTopology.promise;
    }
    if (failBackgroundTopology) {
      await route.fulfill({ status: 500 });
      return;
    }
    await route.continue();
  });

  await page.goto(new URL("/topology", world.url).href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();

  const statusOverlay = page.locator("[data-topology-status-overlay]");
  await expect(statusOverlay).toBeVisible();
  await expect(statusOverlay.getByRole("status")).toContainText(
    "正在准备拓扑…",
  );
  await expect(page.getByText("正在加载…")).toHaveCount(0);

  holdInitialTopology.resolve();
  const canvas = page.getByRole("group", { name: "网络拓扑", exact: true });
  const routerTile = canvas
    .getByRole("link", { name: "router", exact: true })
    .first();
  await expect(routerTile).toBeVisible();
  await expect(statusOverlay).toHaveCount(0);

  const canvasBeforeFail = (await canvas.boundingBox())!;
  const toastRegion = page.getByRole("region", { name: "通知" });

  // Two consecutive background refresh failures collapse into a single deduplicated toast without shifting layout.
  failBackgroundTopology = true;
  await page.clock.fastForward(30_000);
  await expect(toastRegion.getByRole("listitem")).toHaveCount(1);
  await expect(
    toastRegion.locator('[data-toast-source="group:topology"]'),
  ).toBeVisible();
  await expect(toastRegion.getByText("刷新失败")).toBeVisible();
  await expect(toastRegion.getByText(/当前画面观察时刻/u)).toBeVisible();
  await expect(routerTile).toBeVisible();
  const canvasAfterFail = (await canvas.boundingBox())!;
  expect(canvasAfterFail.y).toBeCloseTo(canvasBeforeFail.y, 0);

  await page.clock.fastForward(30_000);
  await expect(toastRegion.getByRole("listitem")).toHaveCount(1);
  await expect(toastRegion.getByText(/已连续失败 2 次/u)).toBeVisible();

  // Next automatic refresh succeeds -> toast is automatically dismissed.
  failBackgroundTopology = false;
  await page.clock.fastForward(30_000);
  await expect(toastRegion.getByRole("listitem")).toHaveCount(0);
});

import { loadNetworkScenario } from "@enoki/test-scenarios";
import type { Locator } from "@playwright/test";

import { expect, test } from "./fixtures.ts";

/** Measures the route's painted stroke in screen coordinates, independent of its hit area. */
function paintedRoute(route: Locator, samples = 0) {
  return route.evaluate((element, samples) => {
    const pixel = new OffscreenCanvas(1, 1).getContext("2d")!;
    let painted = {
      opacity: 0,
      length: 0,
      points: [] as { x: number; y: number }[],
    };
    for (const path of element.querySelectorAll("path")) {
      const style = getComputedStyle(path);
      if (
        style.visibility !== "visible" ||
        Number.parseFloat(style.strokeWidth) <= 0
      )
        continue;
      pixel.clearRect(0, 0, 1, 1);
      pixel.fillStyle = "transparent";
      pixel.fillStyle = style.stroke;
      pixel.fillRect(0, 0, 1, 1);
      const colorAlpha = pixel.getImageData(0, 0, 1, 1).data[3]! / 255;
      let opacity = colorAlpha * Number(style.strokeOpacity);
      for (
        let ancestor: Element | null = path;
        ancestor !== null && opacity > 0;
        ancestor = ancestor.parentElement
      ) {
        const container = getComputedStyle(ancestor);
        opacity *= container.display === "none" ? 0 : Number(container.opacity);
      }
      if (opacity <= painted.opacity) continue;
      const length = path.getTotalLength();
      const matrix = path.getScreenCTM();
      if (length === 0 || matrix === null) continue;
      painted = {
        opacity,
        length,
        points:
          samples === 0
            ? []
            : Array.from({ length: samples + 1 }, (_, index) => {
                const { x, y } = path
                  .getPointAtLength((length * index) / samples)
                  .matrixTransform(matrix);
                return { x, y };
              }),
      };
    }
    return painted;
  }, samples);
}

test("opens the same node from the grid and from the fitted interactive LAN topology", async ({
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
  const check = await fetch(new URL("/api/workspace/push", world.url), {
    method: "POST",
    headers,
    body: JSON.stringify({
      state,
      files: {
        ...files,
        "checks/nas-path.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "NAS access", source: "Home router", target: { node: "Home NAS" }, ttlSeconds: 90,
  evaluate(ctx) { return ctx.down("NAS probe failed"); }
} satisfies CheckDefinition;`,
      },
    }),
  });
  expect(check.status, await check.text()).toBe(200);

  await page.setViewportSize({ width: 1100, height: 820 });
  await page.goto(new URL("/nodes", world.url).href);
  const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
  await unlock.getByLabel("访问密钥").fill(world.adminToken);
  await unlock.getByRole("button", { name: "解锁" }).click();

  const homeCard = page.getByRole("link", { name: /Home NAS/u });
  const phoneCard = page.getByRole("link", { name: /Roaming phone/u });
  await expect(homeCard).toBeVisible();
  await expect(phoneCard).toBeVisible();
  const href = await homeCard.getAttribute("href");
  expect(href).toMatch(/^\/nodes\//u);
  await homeCard.click();
  await expect(page.getByRole("heading", { name: "Home NAS" })).toBeVisible();
  await expect(page.getByRole("group", { name: "节点在线态" })).toHaveText(
    "在线",
  );
  await expect(page.getByText("192.168.10.20", { exact: true })).toBeVisible();
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "拓扑" })
    .click();

  const canvas = page.getByRole("group", { name: "网络拓扑", exact: true });
  const fit = page.getByRole("button", { name: "适应画布" });
  const lan = canvas.getByRole("group", {
    name: "192.168.10.0/24",
    exact: true,
  });
  const nest = canvas.getByRole("group", {
    name: "Home NAS 宿生框",
    exact: true,
  });
  await expect(lan).toBeVisible();
  await expect(nest).toBeVisible();
  const guest = canvas.getByRole("link", { name: "Home guest", exact: true });
  const box = await nest.boundingBox();
  const guestBox = await guest.boundingBox();
  expect(box).not.toBeNull();
  expect(guestBox).not.toBeNull();
  if (box !== null && guestBox !== null) {
    expect(guestBox.x).toBeGreaterThan(box.x);
    expect(guestBox.y).toBeGreaterThan(box.y);
    expect(guestBox.x + guestBox.width).toBeLessThan(box.x + box.width);
    expect(guestBox.y + guestBox.height).toBeLessThan(box.y + box.height);
  }
  const nas = canvas.getByRole("link", { name: "Home NAS", exact: true });
  await expect(nas).toHaveAttribute("href", href ?? "");
  const route = canvas.getByRole("img", { name: "Home NAS → Home router" });
  const other = canvas.getByRole("img", { name: "Home guest → Home router" });
  const { points: trajectory } = await paintedRoute(route, 128);
  const directions = trajectory.slice(1).map(({ x, y }, index) => {
    const previous = trajectory[index]!;
    return Math.atan2(y - previous.y, x - previous.x);
  });
  expect(directions.some((angle) => Math.abs(Math.sin(angle)) < 0.01)).toBe(
    true,
  );
  expect(directions.some((angle) => Math.abs(Math.cos(angle)) < 0.01)).toBe(
    true,
  );
  const corner = directions.filter(
    (angle) =>
      Math.min(Math.abs(Math.sin(angle)), Math.abs(Math.cos(angle))) > 0.05,
  );
  expect(
    corner.some((angle) =>
      corner.some((other) => Math.abs(Math.sin(angle - other)) > 0.05),
    ),
  ).toBe(true);
  for (const tile of await canvas.getByRole("link").all()) {
    const card = await tile.boundingBox();
    expect(card).not.toBeNull();
    expect(
      trajectory.some(
        ({ x, y }) =>
          x > card!.x + 1 &&
          x < card!.x + card!.width - 1 &&
          y > card!.y + 1 &&
          y < card!.y + card!.height - 1,
      ),
    ).toBe(false);
  }
  await nas.hover();
  await expect
    .poll(
      async () =>
        (await paintedRoute(route)).opacity -
        (await paintedRoute(other)).opacity,
    )
    .toBeGreaterThan(0);

  const toggle = page.getByRole("checkbox", { name: /^显示检查/u });
  const probe = canvas.getByRole("img", { name: /NAS access/u });
  const nodePositions = () =>
    Promise.all([nas.boundingBox(), guest.boundingBox()]);
  const beforeToggle = await nodePositions();
  await expect(probe).toBeHidden();
  await toggle.check();
  await expect
    .poll(async () => (await paintedRoute(probe)).opacity)
    .toBeGreaterThan(0);
  expect((await paintedRoute(route)).opacity).toBeGreaterThan(0);
  await expect.poll(nodePositions).toEqual(beforeToggle);
  await toggle.uncheck();
  await expect(probe).toBeHidden();
  expect((await paintedRoute(route)).opacity).toBeGreaterThan(0);
  await expect.poll(nodePositions).toEqual(beforeToggle);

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
    .poll(async () => (await nas.boundingBox())?.width ?? 0)
    .toBeGreaterThan(fitted[0]!.width);
  const zoomed = (await nas.boundingBox())!;
  await page.mouse.move(viewport.x + 12, viewport.y + 12);
  await page.mouse.down();
  await page.mouse.move(viewport.x + 75, viewport.y + 68, { steps: 4 });
  await page.mouse.up();
  await expect
    .poll(async () => (await nas.boundingBox())?.x ?? 0)
    .toBeGreaterThan(zoomed.x + 10);
  expect((await nas.boundingBox())?.width).toBeCloseTo(zoomed.width);
  await fit.click();
  await expect.poll(nodePositions).toEqual(fitted);

  await page.mouse.move(viewport.x + 500, viewport.y + 350);
  await page.mouse.wheel(0, -90);
  await expect
    .poll(async () => (await nas.boundingBox())?.width ?? 0)
    .toBeGreaterThan(fitted[0]!.width);
  const camera = await nodePositions();
  await nas.click();
  const drawer = page.getByRole("dialog", { name: "Home NAS" });
  await expect(drawer.getByRole("heading", { name: "Home NAS" })).toBeVisible();
  await expect(drawer.getByRole("group", { name: "节点在线态" })).toHaveText(
    "在线",
  );
  await expect(page).toHaveURL(/\/topology$/u);
  expect(await canvas.boundingBox()).toEqual(viewport);
  await expect.poll(nodePositions).toEqual(camera);

  await guest.click();
  const guestDrawer = page.getByRole("dialog", { name: "Home guest" });
  await expect(
    guestDrawer.getByRole("heading", { name: "Home guest" }),
  ).toBeVisible();
  await expect(drawer).toBeHidden();
  await expect(guest).toHaveAttribute("aria-expanded", "true");
  await expect(nas).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Escape");
  await expect(guestDrawer).toBeHidden();
  await expect(guest).toBeFocused();
  expect(await canvas.boundingBox()).toEqual(viewport);
  await expect.poll(nodePositions).toEqual(camera);

  await page.setViewportSize({ width: 390, height: 820 });
  await expect(nas).toBeInViewport();
  await expect(guest).toBeInViewport();
  await fit.click();
  const narrowViewport = await canvas.boundingBox();
  const narrowCamera = await nodePositions();
  await nas.click();
  await expect(drawer.getByRole("heading", { name: "Home NAS" })).toBeVisible();
  await guest.click();
  await expect(
    guestDrawer.getByRole("heading", { name: "Home guest" }),
  ).toBeVisible();
  await guestDrawer.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(guestDrawer).toBeHidden();
  expect(await canvas.boundingBox()).toEqual(narrowViewport);
  await expect.poll(nodePositions).toEqual(narrowCamera);
});

for (const [scenario, domain, expectedRoute] of [
  ["bypass-gateway", "192.168.2.0/24", "Bypass client → Bypass router"],
  ["all-in-one", "10.8.10.0/24", "Virtual NAS → Virtual router"],
  ["vps-fleet", "10.12.0.0/24", "VPS 4 → 10.12.0.1"],
] as const) {
  test(`fits the ${scenario} topology into the viewport`, async ({
    page,
    world,
  }) => {
    await loadNetworkScenario(world, scenario);
    await page.setViewportSize(
      scenario === "vps-fleet"
        ? { width: 1440, height: 900 }
        : { width: 390, height: 820 },
    );
    await page.goto(new URL("/topology", world.url).href);
    const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
    await unlock.getByLabel("访问密钥").fill(world.adminToken);
    await unlock.getByRole("button", { name: "解锁" }).click();
    const canvas = page.getByRole("group", { name: "网络拓扑", exact: true });
    await expect(canvas).toBeVisible();
    await expect(
      canvas.getByRole("group", { name: domain, exact: true }).first(),
    ).toBeVisible();
    const route = canvas.getByRole("img", { name: expectedRoute, exact: true });
    const stroke = await paintedRoute(route);
    expect(stroke.opacity).toBeGreaterThan(0);
    expect(stroke.length).toBeGreaterThan(0);
    if (scenario === "vps-fleet") {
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
    }
  });
}

import { loadNetworkScenario } from "@enoki/test-scenarios";

import { expect, test } from "./fixtures.ts";

test("opens the same node from the grid and from the fitted interactive LAN topology", async ({
  page,
  world,
}) => {
  await loadNetworkScenario(world, "standard-home");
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
  await expect(route.locator("path").first()).toHaveAttribute("d", /^M.+Q/u);
  await nas.hover();
  await expect(route).toHaveAttribute("opacity", "1");
  await expect(other).toHaveAttribute("opacity", "0.2");

  await fit.click();
  const fitted = await canvas.getAttribute("viewBox");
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
  await expect(canvas).not.toHaveAttribute("viewBox", fitted ?? "");
  const zoomed = await canvas.getAttribute("viewBox");
  await page.mouse.move(viewport.x + 12, viewport.y + 12);
  await page.mouse.down();
  await page.mouse.move(viewport.x + 75, viewport.y + 68, { steps: 4 });
  await page.mouse.up();
  await expect(canvas).not.toHaveAttribute("viewBox", zoomed ?? "");
  await fit.click();
  await expect(canvas).toHaveAttribute("viewBox", fitted ?? "");

  await page.mouse.move(viewport.x + 500, viewport.y + 350);
  await page.mouse.wheel(0, -90);
  await expect(canvas).not.toHaveAttribute("viewBox", fitted ?? "");
  const camera = await canvas.getAttribute("viewBox");
  await nas.click();
  const drawer = page.getByRole("dialog", { name: "Home NAS" });
  await expect(drawer.getByRole("heading", { name: "Home NAS" })).toBeVisible();
  await expect(drawer.getByRole("group", { name: "节点在线态" })).toHaveText(
    "在线",
  );
  await expect(page).toHaveURL(/\/topology$/u);
  expect(await canvas.boundingBox()).toEqual(viewport);
  await expect(canvas).toHaveAttribute("viewBox", camera ?? "");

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
  await expect(canvas).toHaveAttribute("viewBox", camera ?? "");

  await page.setViewportSize({ width: 390, height: 820 });
  await expect(nas).toBeInViewport();
  await expect(guest).toBeInViewport();
  await fit.click();
  const narrowViewport = await canvas.boundingBox();
  const narrowCamera = await canvas.getAttribute("viewBox");
  await nas.click();
  await expect(drawer.getByRole("heading", { name: "Home NAS" })).toBeVisible();
  await guest.click();
  await expect(
    guestDrawer.getByRole("heading", { name: "Home guest" }),
  ).toBeVisible();
  await guestDrawer.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(guestDrawer).toBeHidden();
  expect(await canvas.boundingBox()).toEqual(narrowViewport);
  await expect(canvas).toHaveAttribute("viewBox", narrowCamera ?? "");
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
    await expect(
      canvas
        .getByRole("img", { name: expectedRoute, exact: true })
        .locator("path")
        .first(),
    ).toHaveAttribute("d", /^M.+L/u);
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

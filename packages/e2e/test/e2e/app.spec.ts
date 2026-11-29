import { expect, test } from "./fixtures.ts";

test("unlocks the four views with the admin token and clears it on demand", async ({
  page,
  world,
}) => {
  const sessionPath = "/api/session";
  const firstCheck = page.waitForResponse(
    (response) => new URL(response.url()).pathname === sessionPath,
  );
  const navigationResponse = await page.goto(
    new URL("/topology", world.url).href,
  );
  expect(navigationResponse?.status()).toBe(200);
  expect((await firstCheck).status()).toBe(401);

  const dialog = page.getByRole("dialog", { name: "解锁 Enoki" });
  const key = dialog.getByLabel("访问密钥");
  await expect(dialog).toBeVisible();
  await key.fill("incorrect-admin-token");
  await dialog.getByRole("button", { name: "解锁" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("密钥无效，请重试。");

  await key.fill(world.adminToken);
  await dialog.getByRole("button", { name: "解锁" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("暂无节点。", { exact: true })).toBeVisible();
  const header = page.getByRole("banner");
  await expect(header.getByRole("link", { name: "Enoki" })).toHaveCount(0);
  const navigation = page.getByRole("navigation", { name: "主导航" });
  for (const [view, path] of [
    ["主页", "/"],
    ["拓扑", "/topology"],
    ["节点", "/nodes"],
    ["案卷", "/cases"],
  ] as const) {
    const link = navigation.getByRole("link", { name: view, exact: true });
    await link.click();
    await expect(page).toHaveURL(new URL(path, world.url).href);
    await expect(link).toHaveAttribute("aria-current", "page");
    await expect(
      page.getByRole("heading", { name: view, exact: true }),
    ).toHaveCount(0);
  }

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const first = (await navigation
      .getByRole("link", { name: "主页" })
      .boundingBox())!;
    const last = (await navigation
      .getByRole("link", { name: "案卷" })
      .boundingBox())!;
    const timeline = (await header
      .getByRole("button", { name: "时间线" })
      .boundingBox())!;
    expect(
      Math.abs((first.x + last.x + last.width) / 2 - width / 2),
    ).toBeLessThanOrEqual(1);
    expect(last.x + last.width).toBeLessThanOrEqual(timeline.x);
  }

  await page.reload();
  await expect(navigation.getByRole("link", { name: "案卷" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: "清除密钥" }).click();
  await expect(dialog).toBeVisible();
  await page.reload();
  await expect(dialog).toBeVisible();
});

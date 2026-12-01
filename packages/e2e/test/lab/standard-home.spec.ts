import { expect, test } from "@playwright/test";

import { home } from "../../scripts/lab/home.ts";
import { withLab, phase } from "../../scripts/lab/lifecycle.ts";
import { verifyPersistence } from "../../scripts/lab/persistence.ts";
import { verifyArchive } from "./archive.ts";
import { withBrowser } from "./browser.ts";

test.use({ trace: "off" });
test("a household peer joins its discovered node and the center retains its observations on restart", async ({
  browser,
}) => {
  test.setTimeout(360_000);
  await withLab(async (run) => {
    await phase(run, "Starting browser trace and isolated household");
    await withBrowser(
      run,
      browser,
      "standard-home",
      async (context, rememberToken) => {
        const { center, adminToken, terminalId, nasId, restart, capture } =
          await home(run);
        rememberToken(adminToken);
        await phase(run, "Opening enrolled terminal in Chromium");
        const page = await context.newPage();
        await page.goto(`${center.url}/nodes`);
        const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
        await unlock.getByLabel("访问密钥").fill(adminToken);
        await unlock.getByRole("button", { name: "解锁" }).click();
        const member = page.getByRole("link", { name: /Living room/u });
        await expect(member).toHaveAttribute("href", `/nodes/${terminalId}`);
        await member.click();
        await expect(
          page.getByRole("heading", { name: "Living room" }),
        ).toBeVisible();
        await expect(
          page.getByText("192.168.10.50", { exact: true }),
        ).toBeVisible();
        await verifyArchive("standard-home", await capture());
        await phase(run, "Draining and replacing production center");
        await verifyPersistence(center, adminToken, nasId, restart);
      },
    );
  });
});

import { expect, test } from "@playwright/test";

import { hybridHome } from "../../scripts/lab/hybrid-home.ts";
import { withLab } from "../../scripts/lab/lifecycle.ts";
import { verifyPersistence } from "../../scripts/lab/persistence.ts";
import { verifyArchive } from "./archive.ts";
import { withBrowser } from "./browser.ts";

test.use({ trace: "off" });
test("a hybrid home keeps its LAN, cloud checks and roaming laptop in one replayable history", async ({ browser }) => {
  test.setTimeout(480_000);
  await withLab(async (run) => {
    await withBrowser(run, browser, "hybrid-home", async (context, rememberToken) => {
      const lab = await hybridHome(run);
      rememberToken(lab.adminToken);
      const page = await context.newPage();
      await page.goto(lab.center.url + "/nodes/" + lab.laptopId);
      const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
      await unlock.getByLabel("访问密钥").fill(lab.adminToken);
      await unlock.getByRole("button", { name: "解锁" }).click();
      await expect(page.getByRole("heading", { name: "laptop", exact: true })).toBeVisible();
      await expect(page.getByRole("group", { name: "节点在线态" })).toHaveText("在线");
      const archive = await lab.capture();
      await page.reload();
      await expect(page.getByRole("group", { name: "节点在线态" })).toHaveText("预期休眠");
      await expect(page.getByRole("group", { name: "节点检查态" })).toHaveText("未设检查");
      await verifyArchive("hybrid-home", archive);
      await verifyPersistence(lab.center, lab.adminToken, lab.nasId, lab.restart);
    });
  });
});

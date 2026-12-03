import { expect, test } from "@playwright/test";

import { bypassGateway } from "../../scripts/lab/bypass.ts";
import { withLab } from "../../scripts/lab/lifecycle.ts";
import { verifyArchive } from "./archive.ts";
import { withBrowser } from "./browser.ts";

test.use({ trace: "off" });
test("split gateways recover VIP conflicts and replay real offline observations in the CLI and browser", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  await withLab(async (run) => {
    await withBrowser(
      run,
      browser,
      "bypass-gateway",
      async (context, rememberToken) => {
        const lab = await bypassGateway(run);
        const archive = await lab.capture();
        rememberToken(lab.adminToken);
        const page = await context.newPage();
        await page.goto(lab.center.url + "/nodes/" + lab.splitId);
        const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
        await unlock.getByLabel("访问密钥").fill(lab.adminToken);
        await unlock.getByRole("button", { name: "解锁" }).click();
        await expect(
          page.getByRole("heading", { name: "Bypass client" }),
        ).toBeVisible();
        await expect(
          page.getByText("分流客户端载波", { exact: true }).first(),
        ).toBeVisible();
        await page.getByRole("button", { name: "时间线" }).click();
        const timeline = page.getByRole("dialog", { name: "观察时间线" });
        await expect(
          timeline.getByText("断联恢复", { exact: true }).first(),
        ).toBeVisible();
        for (const summary of await timeline
          .getByText("冻存快照", { exact: true })
          .all())
          await summary.click();
        await expect(
          timeline
            .locator("pre")
            .filter({ hasText: /"carrierUp": false/u })
            .first(),
        ).toBeVisible();
        const carrierEvent = timeline
          .locator("li")
          .filter({
            has: page.locator("pre").filter({ hasText: /"carrierUp": false/u }),
          })
          .first();
        const time = await carrierEvent
          .locator("time")
          .getAttribute("datetime");
        expect(time).toBeTruthy();
        await carrierEvent.getByRole("button").click();
        await expect(timeline).toBeHidden();
        await expect(
          page.getByRole("banner").getByRole("time"),
        ).toHaveAttribute("datetime", time!);
        const at = String(Date.parse(time!));
        const navigation = page.getByRole("navigation", { name: "主导航" });
        const homeLink = navigation.getByRole("link", {
          name: "主页",
          exact: true,
        });
        const [checkResponse, lensResponse] = await Promise.all([
          page.waitForResponse((r) => {
            const u = new URL(r.url());
            return (
              u.pathname === "/api/check-results" &&
              u.searchParams.get("at") === at
            );
          }),
          page.waitForResponse((r) => {
            const u = new URL(r.url());
            return (
              u.pathname === "/api/lens-results" &&
              u.searchParams.get("scope") === "global" &&
              u.searchParams.get("at") === at
            );
          }),
          homeLink.click(),
        ]);
        expect(checkResponse.status()).toBe(200);
        expect(lensResponse.status()).toBe(200);
        await expect(page).toHaveURL(lab.center.url + "/?at=" + at);
        await expect(homeLink).toHaveAttribute("aria-current", "page");
        expect((await checkResponse.json()).items).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              checkId: "carrier",
              sourceId: lab.splitId,
            }),
          ]),
        );
        expect((await lensResponse.json()).items).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              status: "available",
              title: "客户端默认网关",
              block: expect.objectContaining({
                rows: expect.arrayContaining([
                  expect.objectContaining({ client: "Bypass client" }),
                ]),
              }),
            }),
          ]),
        );

        for (const [name, path, api] of [
          ["拓扑", "/topology", "topology"],
          ["节点", "/nodes", "nodes"],
          ["案卷", "/cases", "cases"],
        ] as const) {
          const link = navigation.getByRole("link", { name, exact: true });
          const result = page.waitForResponse((r) => {
            const u = new URL(r.url());
            return (
              u.pathname === "/api/" + api && u.searchParams.get("at") === at
            );
          });
          await link.click();
          const response = await result;
          expect(response.status()).toBe(200);
          await expect(page).toHaveURL(lab.center.url + path + "?at=" + at);
          await expect(link).toHaveAttribute("aria-current", "page");
          if (api === "cases")
            expect((await response.json()).cases).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ title: "旁路切换时网关冲突" }),
              ]),
            );
          else
            expect((await response.json()).nodes).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  nodeId: lab.splitId,
                  title: "Bypass client",
                }),
              ]),
            );
        }
        await verifyArchive("bypass-gateway", archive);
      },
    );
  });
});

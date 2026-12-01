import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import { bypassGateway } from "../../scripts/lab/bypass.ts";
import { withLab } from "../../scripts/lab/lifecycle.ts";
import { packedCli } from "../../scripts/lab/production.ts";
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
        await verifyArchive("bypass-gateway", await lab.capture());
        rememberToken(lab.adminToken);
        const workspace = await mkdtemp(
          join(tmpdir(), "enoki-carrier-workspace-"),
        );
        try {
          await packedCli(lab.center.url, lab.adminToken, ["pull", workspace]);
          await mkdir(join(workspace, "checks"), { recursive: true });
          await writeFile(
            join(workspace, "checks", "carrier.ts"),
            `import type { CheckDefinition } from "@enoki/sdk";
export default { name:"Bypass uplink", source:${JSON.stringify(lab.splitId)}, ttlSeconds:60, evaluate(ctx) { return ctx.up(); } } satisfies CheckDefinition;
`,
          );
          await packedCli(lab.center.url, lab.adminToken, ["push", workspace]);
        } finally {
          await rm(workspace, { recursive: true, force: true });
        }
        const page = await context.newPage();
        await page.goto(lab.center.url + "/nodes/" + lab.splitId);
        const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
        await unlock.getByLabel("访问密钥").fill(lab.adminToken);
        await unlock.getByRole("button", { name: "解锁" }).click();
        await expect(
          page.getByRole("heading", { name: "Bypass client" }),
        ).toBeVisible();
        await expect(
          page.getByText("Bypass uplink", { exact: true }).first(),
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
        for (const [name, path, api] of [
          ["主页", "/", "global"],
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
            expect((await response.json()).cases).toEqual([]);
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
      },
    );
  });
});

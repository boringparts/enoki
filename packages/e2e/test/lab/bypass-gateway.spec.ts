import { lensResultsCollectionSchema } from "@enoki/core";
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
        // The event summary is the button wrapping the timestamp; the snapshot
        // disclosure adds a second button to the same row.
        await carrierEvent
          .getByRole("button", { name: /^\d{4}-\d{2}-\d{2} /u })
          .click();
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
        const [probeResponse, lensResponse] = await Promise.all([
          page.waitForResponse((r) => {
            const u = new URL(r.url());
            return (
              u.pathname === "/api/probe-results" &&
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
        expect(probeResponse.status()).toBe(200);
        expect(lensResponse.status()).toBe(200);
        await expect(page).toHaveURL(lab.center.url + "/?at=" + at);
        await expect(homeLink).toHaveAttribute("aria-current", "page");
        expect((await probeResponse.json()).items).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              probeId: "carrier",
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
          ["节点目录", "/nodes", "nodes"],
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

        const latest = archive.phases.at(-1)!.batches.at(-1)!.receivedAt;
        const packetResults = page.waitForResponse((response) => {
          const url = new URL(response.url());
          return (
            url.pathname === "/api/lens-results" &&
            url.searchParams.get("scope") === "global" &&
            url.searchParams.get("at") === String(latest)
          );
        });
        await page.goto(lab.center.url + "/?at=" + latest);
        const rates = page.getByRole("region", { name: "主旁网关收发包速率" });
        await expect(rates).toHaveAttribute(
          "data-comparison-mode",
          "multi-independent",
        );
        await rates.scrollIntoViewIfNeeded();
        const bars = rates.locator("canvas");
        await expect(bars).toBeVisible();
        const bounds = (await bars.boundingBox())!;
        await bars.hover({
          position: { x: bounds.width * 0.55, y: bounds.height * 0.3 },
        });
        await expect(rates.locator("[data-chart-tooltip]")).toContainText(
          /\d+\s*包\/秒/u,
        );

        const response = await packetResults;
        expect(response.status()).toBe(200);
        const { items } = lensResultsCollectionSchema.parse(
          await response.json(),
        );
        const comparison = items.find(
          (item) => item.title === "主旁网关收发包速率",
        );
        expect(comparison).toMatchObject({
          status: "available",
          block: {
            composition: "independent",
            fields: [
              { key: "rx", label: "接收", direction: "in" },
              { key: "tx", label: "发送", direction: "out" },
            ],
            items: expect.arrayContaining([
              {
                label: "Primary router",
                values: { rx: expect.any(Number), tx: expect.any(Number) },
              },
              {
                label: "Bypass router",
                values: { rx: expect.any(Number), tx: expect.any(Number) },
              },
            ]),
          },
        });
        await verifyArchive("bypass-gateway", archive);
      },
    );
  });
});

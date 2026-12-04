import { expect, test } from "@playwright/test";

import { hybridHome } from "../../scripts/lab/hybrid-home.ts";
import { withLab } from "../../scripts/lab/lifecycle.ts";
import { verifyPersistence } from "../../scripts/lab/persistence.ts";
import { verifyArchive } from "./archive.ts";
import { withBrowser } from "./browser.ts";

test.use({ trace: "off" });
test("a hybrid home keeps its LAN, cloud checks and roaming laptop in one replayable history", async ({
  browser,
}) => {
  test.setTimeout(480_000);
  await withLab(async (run) => {
    await withBrowser(
      run,
      browser,
      "hybrid-home",
      async (context, rememberToken) => {
        const lab = await hybridHome(run);
        rememberToken(lab.adminToken);
        const page = await context.newPage();
        await page.goto(lab.center.url + "/nodes/" + lab.laptopId);
        const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
        await unlock.getByLabel("访问密钥").fill(lab.adminToken);
        await unlock.getByRole("button", { name: "解锁" }).click();
        await expect(
          page.getByRole("heading", { name: "laptop", exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("group", { name: "节点在线态" }),
        ).toHaveText("在线");
        const archive = await lab.capture();
        await page.reload();
        await expect(
          page.getByRole("group", { name: "节点在线态" }),
        ).toHaveText("预期休眠");
        await expect(
          page.getByRole("group", { name: "节点检查态" }),
        ).toHaveText("未设检查");
        const drift = archive.phases
          .find((p) => p.name === "region-drift")!
          .batches.at(-1)!.receivedAt;
        await page.goto(lab.center.url + "/topology?at=" + drift);
        const canvas = page.getByRole("group", { name: "网络拓扑" });
        await page.getByRole("checkbox", { name: "显示检查" }).check();
        const cross = canvas.getByRole("img", { name: /主力代理出口地区/u });
        await expect(cross).toBeVisible();
        await expect(cross.locator("title")).toContainText("IPv4 CN，IPv6 CN");
        const endpoints = await cross
          .locator("path")
          .first()
          .evaluate((element) => {
            const p = element as SVGPathElement;
            return [0, p.getTotalLength()].map((at) => {
              const { x, y } = p.getPointAtLength(at);
              return { x, y };
            });
          });
        for (const [label, index] of [
          [/192\.168\.10\.0\/24/u, 0],
          [/10\.12\.0\.0\/24/u, 1],
        ] as const) {
          const box = await canvas
            .getByRole("group", { name: label })
            .locator("rect")
            .first()
            .evaluate((rect) => {
              const { x, y, width, height } = (
                rect as SVGRectElement
              ).getBBox();
              return { x, y, width, height };
            });
          const p = endpoints[index]!;
          expect(
            p.x >= box.x &&
              p.x <= box.x + box.width &&
              p.y >= box.y &&
              p.y <= box.y + box.height,
          ).toBe(true);
        }
        await page
          .getByRole("navigation", { name: "主导航" })
          .getByRole("link", { name: "主页" })
          .click();
        await expect(
          page
            .getByRole("listitem")
            .filter({ hasText: "中继证书到期" })
            .getByText(/^剩余 /u),
        ).toBeVisible();
        await expect(
          page.getByRole("progressbar", { name: "家庭路由器闪存" }),
        ).toBeVisible();
        const row = page
          .getByRole("table", { name: "代理出口地区" })
          .getByRole("row")
          .filter({ hasText: "proxy-1" });
        await expect(
          row.getByRole("cell", { name: "CN", exact: true }),
        ).toHaveCount(2);
        await expect(
          page.getByRole("figure", { name: "灾备代理流量" }).locator("canvas"),
        ).toBeVisible();
        await verifyArchive("hybrid-home", archive);
        await verifyPersistence(
          lab.center,
          lab.adminToken,
          lab.nasId,
          lab.restart,
        );
      },
    );
  });
});

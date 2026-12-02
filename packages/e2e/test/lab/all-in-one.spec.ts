import { expect, test } from "@playwright/test";

import { allInOne } from "../../scripts/lab/all-in-one.ts";
import { withLab } from "../../scripts/lab/lifecycle.ts";
import { verifyArchive } from "./archive.ts";
import { withBrowser } from "./browser.ts";

test.use({ trace: "off" });
test("draws the LAN, nested guests and an upstream check crossing the host frame", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  await withLab(async (run) => {
    await withBrowser(
      run,
      browser,
      "all-in-one",
      async (context, rememberToken) => {
        const lab = await allInOne(run);
        rememberToken(lab.adminToken);
        const page = await context.newPage();
        await page.goto(lab.center.url + "/topology");
        const unlock = page.getByRole("dialog", { name: "解锁 Enoki" });
        await unlock.getByLabel("访问密钥").fill(lab.adminToken);
        await unlock.getByRole("button", { name: "解锁" }).click();
        const canvas = page.getByRole("group", { name: "网络拓扑" });
        const lan = canvas
          .getByRole("group", { name: "10.8.10.0/24", exact: true })
          .locator("rect");
        const host = canvas
          .getByRole("group", { name: "Virtualization host 宿生框" })
          .locator("rect");
        await expect(lan).toBeVisible();
        await expect(host).toBeVisible();
        await expect(lan).toHaveCSS("stroke-dasharray", "none");
        await expect(host).not.toHaveCSS("stroke-dasharray", "none");
        const lanBox = await lan.boundingBox();
        const hostBox = await host.boundingBox();
        expect(
          lanBox &&
            hostBox &&
            hostBox.x > lanBox.x &&
            hostBox.y > lanBox.y &&
            hostBox.x + hostBox.width < lanBox.x + lanBox.width &&
            hostBox.y + hostBox.height < lanBox.y + lanBox.height,
        ).toBe(true);
        await expect(
          canvas.getByRole("group", { name: "172.18.0.0/24" }),
        ).toHaveCount(0);
        const upstream = canvas.getByRole("img", { name: /宿主机上游通路/u });
        await expect(upstream).toHaveCount(0);
        await page.getByRole("checkbox", { name: "显示检查" }).check();
        await expect(upstream).toBeVisible();
        for (const name of ["软路由来宾在线", "存储来宾在线"])
          await expect(
            canvas.getByRole("img", { name: new RegExp(name) }),
          ).toBeVisible();
        const bounds = await host.evaluate((rect) => {
          const { x, y, width, height } = (rect as SVGRectElement).getBBox();
          return { x, y, width, height };
        });
        const endpoints = await upstream
          .locator("path")
          .first()
          .evaluate((element) => {
            const path = element as SVGPathElement;
            return [0, path.getTotalLength()].map((at) => {
              const { x, y } = path.getPointAtLength(at);
              return { x, y };
            });
          });
        expect(
          endpoints.map(
            (p) =>
              p.x >= bounds.x &&
              p.x <= bounds.x + bounds.width &&
              p.y >= bounds.y &&
              p.y <= bounds.y + bounds.height,
          ),
        ).toEqual([true, false]);
        await canvas
          .getByRole("link", { name: "Virtualization host", exact: true })
          .click();
        await page
          .getByRole("dialog", { name: "Virtualization host" })
          .getByRole("link", { name: "打开完整白板" })
          .click();
        const node = page.getByRole("main");
        await expect(
          node.getByRole("heading", {
            name: "Virtualization host",
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          node.getByRole("group", { name: "节点在线态" }),
        ).toHaveText("在线");
        await expect(
          node.getByRole("group", { name: "节点检查态" }),
        ).toHaveText("全部通过");
        await verifyArchive("all-in-one", await lab.capture());
      },
    );
  });
});

import {
  lensResultResponseSchema,
  lensResultsCollectionSchema,
} from "@enoki/core";
import { expect, test } from "@playwright/test";

import { hybridHome } from "../../scripts/lab/hybrid-home.ts";
import { withLab } from "../../scripts/lab/lifecycle.ts";
import { verifyPersistence } from "../../scripts/lab/persistence.ts";
import { proxyIpv6GapAt, verifyArchive } from "./archive.ts";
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
        const capturedAt = archive.phases.at(-1)!.batches.at(-1)!.receivedAt;
        for (const [title, lensId, kind] of [
          ["relay-cn", "billing-expiry", "stat"],
          ["proxy-1", "billing-expiry", "stat"],
          ["proxy-2", "billing-expiry", "stat"],
          ["proxy-2", "billing-traffic", "meter"],
        ] as const) {
          const response = await fetch(
            lab.center.url + "/api/lenses/" + lensId + "/result?node=" + title,
            { headers: { authorization: "Bearer " + lab.adminToken } },
          );
          expect(response.status).toBe(200);
          const { item } = lensResultResponseSchema.parse(
            await response.json(),
          );
          expect(item.status).toBe("available");
          if (item.status !== "available" || item.block.kind !== kind) {
            throw new Error("Expected " + title + " to project " + lensId);
          }
          if (item.block.kind === "stat") {
            expect(typeof item.block.value).toBe("number");
            expect(Number(item.block.value)).toBeGreaterThan(capturedAt);
          }
        }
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
        await page.getByRole("button", { name: "显示检查连线" }).click();
        const cross = canvas.getByRole("img", { name: /主力代理出口地区/u });
        await expect(cross).toHaveCount(1);
        await cross.dispatchEvent("pointerenter", {
          pointerType: "mouse",
          clientX: 300,
          clientY: 300,
        });
        await expect(
          page.getByRole("tooltip").filter({ hasText: "主力代理出口地区" }),
        ).toContainText("IPv4 CN，IPv6 CN");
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
        const cumulative = page.getByRole("figure", { name: "灾备代理流量" });
        await cumulative.scrollIntoViewIfNeeded();
        await expect(cumulative.locator("canvas")).toBeVisible();

        const at = archive.phases.at(-1)!.batches.at(-1)!.receivedAt;
        const projected = page.waitForResponse((response) => {
          const url = new URL(response.url());
          return (
            url.pathname === "/api/lens-results" &&
            url.searchParams.get("scope") === "global" &&
            url.searchParams.get("at") === String(at)
          );
        });
        await page.goto(lab.center.url + "/?at=" + at);

        const ranking = page.getByRole("region", {
          name: "节点 CPU 使用率排行",
        });
        await expect(ranking).toHaveAttribute(
          "data-comparison-mode",
          "rank-bar",
        );
        await ranking.scrollIntoViewIfNeeded();
        await expect(ranking.locator("canvas")).toBeVisible();
        const flash = page.getByRole("region", { name: "家庭路由器闪存构成" });
        await expect(flash).toHaveAttribute(
          "data-comparison-mode",
          "parts-donut",
        );
        await flash.scrollIntoViewIfNeeded();
        await expect(flash.locator("canvas")).toBeVisible();
        await expect(
          flash.getByRole("button", { name: /^未分配 .*MiB.*%/u }),
        ).toBeVisible();
        const traffic = page.getByRole("figure", { name: "双代理分桶流量" });
        await traffic.scrollIntoViewIfNeeded();
        await expect(traffic.locator("canvas")).toBeVisible();
        const response = await projected;
        expect(response.status()).toBe(200);
        const { items } = lensResultsCollectionSchema.parse(
          await response.json(),
        );
        const cpu = items.find((item) => item.title === "节点 CPU 使用率排行");
        expect(cpu).toMatchObject({
          status: "available",
          block: {
            composition: "independent",
            unit: { kind: "percent" },
            items: expect.arrayContaining([
              { label: "router", value: expect.any(Number) },
              { label: "proxy-1", value: expect.any(Number) },
              { label: "proxy-2", value: expect.any(Number) },
            ]),
          },
        });
        const bucketed = items.find((item) => item.title === "双代理分桶流量");
        if (
          bucketed?.status !== "available" ||
          bucketed.block.kind !== "series"
        ) {
          throw new Error("Expected both proxies to have bucketed traffic");
        }
        expect(bucketed.block.bucketSeconds).toBe(60);
        expect(bucketed.block.unit).toEqual({ kind: "bytes" });
        expect(bucketed.block.lines).toHaveLength(4);
        expect(new Set(bucketed.block.lines.map(({ label }) => label))).toEqual(
          new Set([
            "proxy-1 接收",
            "proxy-1 发送",
            "proxy-2 接收",
            "proxy-2 发送",
          ]),
        );
        for (const line of bucketed.block.lines) {
          expect(line.transform).toBe("delta");
          expect(
            line.buckets?.some(
              ([from, to, value]) => to - from === 60_000 && value !== null,
            ),
          ).toBe(true);
        }

        await page.goto(lab.center.url + "/?at=" + proxyIpv6GapAt(archive));
        const backupRow = page
          .getByRole("table", { name: "代理出口地区" })
          .getByRole("row")
          .filter({ hasText: "proxy-2" });
        await expect(
          backupRow.getByRole("cell", { name: "SG", exact: true }),
        ).toBeVisible();
        await expect(
          backupRow.getByRole("cell", { name: "—", exact: true }),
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

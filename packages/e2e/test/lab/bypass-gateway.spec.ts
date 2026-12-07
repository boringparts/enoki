import {
  diagnosticsSnapshotSchema,
  lensResultsCollectionSchema,
  notificationWebhookPayloadSchema,
  timelineSurfaceSchema,
} from "@enoki/core";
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

        const timelineRes = await fetch(
          lab.center.url + "/api/timeline?kind=transitionEvent&limit=1000",
          { headers: { authorization: "Bearer " + lab.adminToken } },
        );
        expect(timelineRes.status).toBe(200);
        const transitions = timelineSurfaceSchema.parse(
          await timelineRes.json(),
        );
        const handoffEvent = transitions.events.find(
          (e) =>
            e.kind === "transitionEvent" &&
            "alertId" in e &&
            e.alertId === "gateway-vip" &&
            e.toState === "critical",
        );
        if (!handoffEvent) {
          throw new Error("Expected gateway-vip critical transitionEvent");
        }
        const handoffAt = handoffEvent.observedAt;
        await page.goto(lab.center.url + "/?at=" + handoffAt);
        const handoffAlerts = page.getByRole("region", { name: "活跃告警" });
        await expect(
          handoffAlerts
            .getByRole("listitem")
            .filter({ hasText: "虚拟网关归属" }),
        ).toContainText("严重");
        await handoffAlerts
          .getByRole("button", { name: "虚拟网关归属", exact: true })
          .click();
        const vipDialog = page.getByRole("dialog", { name: "虚拟网关归属" });
        await expect(
          vipDialog.getByText("alerts/gateway-vip.ts", { exact: true }),
        ).toBeVisible();
        await expect(
          vipDialog.getByRole("button", { name: "源码", exact: true }),
        ).toBeVisible();
        await vipDialog.getByRole("button", { name: "关闭" }).click();

        const conflictEvents = transitions.events.filter(
          (e) =>
            e.kind === "transitionEvent" &&
            "alertId" in e &&
            e.alertId === "builtin:topology-conflict" &&
            e.toState === "critical",
        );
        expect(conflictEvents.length).toBeGreaterThanOrEqual(2);
        const conflictAt = Math.max(...conflictEvents.map((e) => e.observedAt));
        await page.goto(lab.center.url + "/?at=" + conflictAt);
        const conflictAlerts = page.getByRole("region", { name: "活跃告警" });
        await expect(
          conflictAlerts.getByRole("listitem").filter({ hasText: "拓扑冲突" }),
        ).toHaveCount(2);
        const conflictBrief = await lab.briefSurface(conflictAt);
        expect(
          conflictBrief.nodes.find((n) => n.nodeId === lab.primaryId)
            ?.nodeIndicator,
        ).toBe("critical");
        expect(
          conflictBrief.nodes.find((n) => n.nodeId === lab.secondaryId)
            ?.nodeIndicator,
        ).toBe("critical");

        const offlineEvent = transitions.events.find(
          (e) =>
            e.kind === "transitionEvent" &&
            "alertId" in e &&
            e.alertId === "builtin:node-offline" &&
            e.subjectNodeId === lab.splitId &&
            e.toState === "critical",
        );
        if (!offlineEvent) {
          throw new Error(
            "Expected builtin:node-offline critical transitionEvent for split",
          );
        }
        const outageBrief = await lab.briefSurface(offlineEvent.observedAt);
        expect(
          outageBrief.nodes.find((n) => n.nodeId === lab.splitId)?.onlineState,
        ).toBe("offline");
        expect(
          outageBrief.nodes.find((n) => n.nodeId === lab.splitId)
            ?.nodeIndicator,
        ).toBe("critical");
        expect(
          transitions.events.some(
            (e) =>
              e.kind === "transitionEvent" &&
              e.alertId === "carrier-link" &&
              e.subjectNodeId === lab.splitId &&
              e.toState === "critical",
          ),
        ).toBe(true);
        expect(
          transitions.events.some(
            (e) =>
              e.kind === "transitionEvent" &&
              e.alertId === "carrier-link" &&
              e.subjectNodeId === lab.splitId &&
              e.fromState === "critical" &&
              e.toState === "ok",
          ),
        ).toBe(true);
        const webhookDeliveries = await lab.webhookRequests();
        expect(
          webhookDeliveries.some((req) => {
            const parsed = notificationWebhookPayloadSchema.safeParse(
              JSON.parse(req.body),
            );
            return parsed.success && parsed.data.alertId === "carrier-link";
          }),
        ).toBe(false);

        const diag = diagnosticsSnapshotSchema.parse(
          JSON.parse(
            await packedCli(lab.center.url, lab.adminToken, [
              "diag",
              "--output=json",
            ]),
          ).data,
        );
        expect(
          diag.entries.some(
            (e) => e.category === "catchup" && e.stats.calls > 0,
          ),
        ).toBe(true);
        expect(
          diag.entries.some((e) => e.category === "rule" && e.stats.calls > 0),
        ).toBe(true);

        const splitStatus = await lab.edgeStatus("split");
        expect(splitStatus.buffer.count).toBe(0);
        expect(
          splitStatus.collectors.some(
            (c) =>
              c.id === "carrier" &&
              c.runs > 0 &&
              c.lastSteps !== null &&
              c.maxSteps !== null,
          ),
        ).toBe(true);
        const encodings = await lab.ingestEncodings();
        expect(
          encodings.some(
            (e) =>
              e.contentEncoding === "gzip" &&
              e.compressedBytes < e.uncompressedBytes,
          ),
        ).toBe(true);

        await verifyArchive("bypass-gateway", archive);
      },
    );
  });
});

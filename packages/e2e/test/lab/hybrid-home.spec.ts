import {
  diagnosticsSnapshotSchema,
  lensResultResponseSchema,
  lensResultsCollectionSchema,
  notificationWebhookPayloadSchema,
  timelineSurfaceSchema,
} from "@enoki/core";
import { expect, test } from "@playwright/test";

import { docker, until } from "../../scripts/lab/command.ts";
import { hybridHome } from "../../scripts/lab/hybrid-home.ts";
import { withLab } from "../../scripts/lab/lifecycle.ts";
import { verifyPersistence } from "../../scripts/lab/persistence.ts";
import { packedCli } from "../../scripts/lab/production.ts";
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
        await expect(
          page.getByRole("region", { name: "活跃告警" }),
        ).toHaveCount(0);

        await page.goto(lab.center.url + "/?at=" + lab.discoveryAt);
        const tailnetTable = page.getByRole("table", {
          name: "Tailnet 节点概览",
        });
        const unmanagedRow = tailnetTable
          .getByRole("row")
          .filter({ hasText: /laptop/u });
        await expect(unmanagedRow).toContainText("unmanaged");
        const tailnetCard = page
          .locator("[data-block-id]")
          .filter({ has: tailnetTable });
        await expect(
          tailnetCard.getByText("数据过期", { exact: true }),
        ).toHaveCount(0);
        const discoveryTailnet = await fetch(
          lab.center.url +
            "/api/lenses/tailnet-overview/result?at=" +
            lab.discoveryAt,
          { headers: { authorization: "Bearer " + lab.adminToken } },
        );
        expect(discoveryTailnet.status).toBe(200);
        const parsedTailnet = lensResultResponseSchema.parse(
          await discoveryTailnet.json(),
        );
        if (parsedTailnet.item.status !== "available") {
          throw new Error(
            "Expected tailnet-overview to be available at discoveryAt",
          );
        }
        expect(parsedTailnet.item.block.stale).toBe(false);
        await page.goto(lab.center.url + "/nodes?at=" + lab.discoveryAt);
        await expect(
          page
            .getByRole("article", { name: /laptop/u })
            .getByRole("img", { name: "未纳管" }),
        ).toBeVisible();
        const discoveryBrief = await lab.briefSurface(lab.discoveryAt);
        expect(
          discoveryBrief.nodes.find((n) => n.nodeId === lab.laptopId)
            ?.nodeIndicator,
        ).toBe("unmanaged");

        await page.goto(lab.center.url + "/");
        await expect(
          page.getByRole("region", { name: "活跃告警" }),
        ).toHaveCount(0);
        const baselineProbes = page.getByRole("region", { name: "探针" });
        for (const probeName of [
          "交换机管理页",
          "家庭 DNS 虚拟地址归属",
          "中继 TLS 证书",
        ]) {
          await expect(
            baselineProbes.getByRole("button", {
              name: probeName,
              exact: true,
            }),
          ).toBeVisible();
        }
        await expect(
          baselineProbes
            .getByRole("button", { name: /^90 天可用率 /u })
            .first(),
        ).toBeVisible();
        await expect(
          baselineProbes.getByRole("group", { name: "近期求值记录" }).first(),
        ).toBeVisible();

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
        await page.goto(lab.center.url + "/nodes/" + lab.laptopId);
        await expect(
          page.getByRole("group", { name: "节点在线态" }),
        ).toHaveText("预期休眠");
        await expect(
          page.getByRole("region", { name: "活跃告警" }),
        ).toHaveCount(0);
        await page.goto(lab.center.url + "/nodes");
        for (const [title, label] of [
          ["laptop", "预期休眠"],
          ["nas", "正常"],
          ["dns", "严重"],
        ] as const) {
          await expect(
            page
              .getByRole("article", { name: title, exact: true })
              .getByRole("img", { name: label }),
          ).toBeVisible();
        }
        const liveBrief = await lab.briefSurface();
        expect(
          liveBrief.nodes.find((n) => n.nodeId === lab.laptopId)?.nodeIndicator,
        ).toBe("asleep");
        expect(
          liveBrief.nodes.find((n) => n.nodeId === lab.nasId)?.nodeIndicator,
        ).toBe("healthy");
        expect(
          liveBrief.nodes.find((n) => n.nodeId === lab.dnsId)?.nodeIndicator,
        ).toBe("critical");

        const driftBatchAt = archive.phases
          .find((p) => p.name === "region-drift")!
          .batches.at(-1)!.receivedAt;
        const transitionTlRes = await fetch(
          lab.center.url + "/api/timeline?kind=transitionEvent&limit=1000",
          { headers: { authorization: "Bearer " + lab.adminToken } },
        );
        expect(transitionTlRes.status).toBe(200);
        const proxy1WarnEvent = timelineSurfaceSchema
          .parse(await transitionTlRes.json())
          .events.find(
            (e) =>
              e.kind === "transitionEvent" &&
              "alertId" in e &&
              e.alertId === "proxy-1-region" &&
              e.toState === "warning",
          );
        const drift = Math.max(
          driftBatchAt,
          proxy1WarnEvent?.observedAt ?? driftBatchAt,
        );
        await page.goto(lab.center.url + "/?at=" + drift);
        const driftAlerts = page.getByRole("region", { name: "活跃告警" });
        await expect(driftAlerts).toBeVisible();
        await expect(driftAlerts.getByRole("heading")).toHaveCount(0);
        await expect(
          driftAlerts
            .getByRole("listitem")
            .filter({ hasText: "家庭 DNS 虚拟地址归属" }),
        ).toContainText("严重");
        const proxyAlertRow = driftAlerts
          .getByRole("listitem")
          .filter({ hasText: "主力代理出口地区" });
        await expect(proxyAlertRow).toContainText("预警");
        await proxyAlertRow
          .getByRole("button", { name: "主力代理出口地区", exact: true })
          .click();
        const alertDialog = page.getByRole("dialog", {
          name: "主力代理出口地区",
        });
        await expect(
          alertDialog.getByText("alerts/proxy-1-region.ts", { exact: true }),
        ).toBeVisible();
        await expect(
          alertDialog.getByRole("button", { name: "源码", exact: true }),
        ).toBeVisible();
        await expect(
          alertDialog.getByRole("combobox", { name: "修订" }),
        ).toBeVisible();
        await alertDialog.getByRole("button", { name: "关闭" }).click();
        await page
          .getByRole("region", { name: "探针" })
          .getByRole("button", { name: "交换机管理页", exact: true })
          .click();
        const switchProbeDialog = page.getByRole("dialog", {
          name: "交换机管理页",
        });
        await expect(
          switchProbeDialog.getByText("probes/switch-http.ts", { exact: true }),
        ).toBeVisible();
        await switchProbeDialog.getByRole("button", { name: "关闭" }).click();

        await page.goto(lab.center.url + "/nodes?at=" + drift);
        for (const [title, label] of [
          ["dns", "严重"],
          ["router", "预警"],
          ["nas", "正常"],
        ] as const) {
          await expect(
            page
              .getByRole("article", { name: title, exact: true })
              .getByRole("img", { name: label }),
          ).toBeVisible();
        }
        const driftBrief = await lab.briefSurface(drift);
        expect(
          driftBrief.nodes.find((n) => n.nodeId === lab.dnsId)?.nodeIndicator,
        ).toBe("critical");
        expect(
          driftBrief.nodes.find((n) => n.nodeId === lab.routerId)
            ?.nodeIndicator,
        ).toBe("warning");
        expect(
          driftBrief.nodes.find((n) => n.nodeId === lab.nasId)?.nodeIndicator,
        ).toBe("healthy");

        await page.goto(lab.center.url + "/topology?at=" + drift);
        const canvas = page.getByRole("group", { name: "网络拓扑" });
        await page.getByRole("button", { name: "显示探针连线" }).click();
        const cross = canvas.getByRole("img", { name: /主力代理出口地区/u });
        await expect(cross).toHaveCount(1);
        await cross.dispatchEvent("pointerenter", {
          pointerType: "mouse",
          clientX: 300,
          clientY: 300,
        });
        const crossTooltip = page
          .getByRole("tooltip")
          .filter({ hasText: "主力代理出口地区" });
        await expect(crossTooltip).toContainText("故障");
        await expect(crossTooltip).toContainText("CN/CN");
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
        await cross.dispatchEvent("click");
        const proxyProbeDialog = page.getByRole("dialog", {
          name: "主力代理出口地区",
        });
        await expect(
          proxyProbeDialog.getByText("probes/proxy-1-region.ts", {
            exact: true,
          }),
        ).toBeVisible();
        await proxyProbeDialog.getByRole("button", { name: "关闭" }).click();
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

        // Post-capture live verification of upstream suppression, CLI diag & edge status.
        await docker(
          "exec",
          "-d",
          run.container("blackbox"),
          "python3",
          "-c",
          [
            "import http.server",
            "class H(http.server.BaseHTTPRequestHandler):",
            "  def do_GET(s):",
            "    s.send_response(503); s.end_headers()",
            "  def log_message(s, *a): pass",
            "http.server.HTTPServer(('0.0.0.0', 18080), H).serve_forever()",
          ].join("\n"),
        );
        await until(
          "blackbox 503 handler accepts HTTP",
          () =>
            run.ns(
              "router",
              "curl",
              "--noproxy",
              "*",
              "-s",
              "-o",
              "/dev/null",
              "-w",
              "%{http_code}",
              "http://192.168.10.2:18080/",
            ),
          (code) => code === "503",
        );
        await run.ns(
          "blackbox",
          "iptables",
          "-t",
          "nat",
          "-A",
          "PREROUTING",
          "-p",
          "tcp",
          "--dport",
          "8080",
          "-j",
          "REDIRECT",
          "--to-ports",
          "18080",
        );
        for (const role of ["dns", "router"]) {
          await docker(
            "exec",
            run.container(role),
            "/usr/local/bin/enoki-edge",
            "trigger",
            "builtin:network",
            "--config",
            "/etc/enoki/edge.toml",
          );
        }
        await docker(
          "exec",
          run.container("router"),
          "/usr/local/bin/enoki-edge",
          "trigger",
          "home-probes",
          "--config",
          "/etc/enoki/edge.toml",
        );
        const suppressedTimeline = await until(
          "switch-http transition with upstream suppression",
          async () => {
            const r = await fetch(lab.center.url + "/api/timeline?limit=1000", {
              headers: { authorization: "Bearer " + lab.adminToken },
            });
            expect(r.status).toBe(200);
            return timelineSurfaceSchema.parse(await r.json());
          },
          (tl) =>
            tl.events.some(
              (e) =>
                e.kind === "transitionEvent" &&
                "alertId" in e &&
                e.alertId === "switch-http" &&
                e.toState === "critical" &&
                e.suppressedReason === "upstream-dns-vip-down",
            ),
        );
        const suppressedEvent = suppressedTimeline.events.find(
          (e) =>
            e.kind === "transitionEvent" &&
            "alertId" in e &&
            e.alertId === "switch-http" &&
            e.toState === "critical" &&
            e.suppressedReason === "upstream-dns-vip-down",
        )!;
        await page.goto(lab.center.url + "/?at=" + suppressedEvent.observedAt);
        await page.getByRole("button", { name: "时间线" }).click();
        const timelineDialog = page.getByRole("dialog", { name: "观察时间线" });
        await expect(
          timelineDialog.getByText("通知已抑制：upstream-dns-vip-down"),
        ).toBeVisible();
        await timelineDialog.getByRole("button", { name: "关闭" }).click();

        const cliTimelineText = await packedCli(
          lab.center.url,
          lab.adminToken,
          ["timeline", "--alert", "switch-http"],
        );
        expect(cliTimelineText).toContain("upstream-dns-vip-down");

        const capturedSmtp = await lab.smtpMessages();
        const capturedWebhooks = await lab.webhookRequests();
        expect(capturedSmtp.some((m) => /switch-http/.test(m.body))).toBe(
          false,
        );
        expect(
          capturedWebhooks.some(
            (r) =>
              notificationWebhookPayloadSchema.parse(JSON.parse(r.body))
                .alertId === "switch-http",
          ),
        ).toBe(false);
        const queriedSmtpRaw = await run.ns(
          "router",
          "curl",
          "--noproxy",
          "*",
          "-sf",
          "http://10.77.0.3:8088/captured/smtp",
        );
        const queriedWebhooksRaw = await run.ns(
          "router",
          "curl",
          "--noproxy",
          "*",
          "-sf",
          "http://10.77.0.3:8088/captured/webhooks",
        );
        expect(
          JSON.parse(queriedSmtpRaw).messages.length,
        ).toBeGreaterThanOrEqual(capturedSmtp.length);
        expect(
          JSON.parse(queriedWebhooksRaw).requests.length,
        ).toBeGreaterThanOrEqual(capturedWebhooks.length);

        const diagJson = diagnosticsSnapshotSchema.parse(
          JSON.parse(
            await packedCli(lab.center.url, lab.adminToken, [
              "diag",
              "--output=json",
            ]),
          ).data,
        );
        expect(
          diagJson.entries.some(
            (entry) => entry.category === "rule" && entry.stats.calls > 0,
          ),
        ).toBe(true);
        expect(
          diagJson.entries.some((entry) => entry.category === "ingest"),
        ).toBe(true);
        expect(
          diagJson.entries.some((entry) => entry.category === "snapshot"),
        ).toBe(true);
        expect(
          diagJson.entries.some((entry) => entry.category === "delivery"),
        ).toBe(true);
        expect(
          diagJson.edgeAgents.some((agent) => agent.title === "router"),
        ).toBe(true);
        const diagText = await packedCli(lab.center.url, lab.adminToken, [
          "diag",
        ]);
        expect(diagText).toContain("Rule evaluations (sorted by cost):");
        expect(diagText).toContain("Snapshot cache:");
        expect(diagText).toContain("Notification outbox & delivery:");
        expect(diagText).toContain("Online edge self-observation:");

        const routerEdgeStatus = await lab.edgeStatus("router");
        expect(
          routerEdgeStatus.collectors.some(
            (c) =>
              c.id === "home-probes" &&
              c.runs > 0 &&
              c.lastSteps !== null &&
              c.maxSteps !== null,
          ),
        ).toBe(true);
        const routerEdgeStatusText = await docker(
          "exec",
          run.container("router"),
          "/usr/local/bin/enoki-edge",
          "status",
          "--config",
          "/etc/enoki/edge.toml",
        );
        expect(routerEdgeStatusText).toContain("home-probes");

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

import assert from "node:assert/strict";

import { lensResultsCollectionSchema } from "@enoki/core";
import { expect, test } from "@playwright/test";

import { allInOne } from "../../scripts/lab/all-in-one.ts";
import { withLab } from "../../scripts/lab/lifecycle.ts";
import { verifyArchive } from "./archive.ts";
import { withBrowser } from "./browser.ts";

test.use({ trace: "off" });
test("draws nested guests and charts their separate memory readings below the host capacity", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  await withLab(async (run) => {
    const lab = await allInOne(run);
    await test.step("keeps native page zoom outside the touch topology", async () => {
      await withBrowser(
        run,
        browser,
        "all-in-one-touch",
        async (context, rememberToken) => {
          rememberToken(lab.adminToken);
          const page = await context.newPage();
          await page.goto(lab.center.url + "/topology?at=" + Date.now());
          const unlock = page.getByRole("dialog", { name: "解锁 enoki" });
          await unlock.getByLabel("访问密钥").fill(lab.adminToken);
          await unlock.getByRole("button", { name: "解锁" }).click();
          const canvas = page.getByRole("group", { name: "网络拓扑" });
          const fit = page.getByRole("button", { name: "适应画布" });
          await expect(fit).toBeVisible();
          const fitted = await canvas.getAttribute("viewBox");
          assert(fitted);

          const session = await context.newCDPSession(page);
          const pageScale = () =>
            page.evaluate(() => window.visualViewport!.scale);
          async function spread(y: number) {
            const points = (radius: number) => [
              { id: 1, x: 220 - radius, y },
              { id: 2, x: 220 + radius, y },
            ];
            await session.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: [points(30)[0]!],
            });
            await session.send("Input.dispatchTouchEvent", {
              type: "touchStart",
              touchPoints: points(30),
            });
            for (const radius of [44, 63, 83, 107]) {
              await session.send("Input.dispatchTouchEvent", {
                type: "touchMove",
                touchPoints: points(radius),
              });
            }
            await session.send("Input.dispatchTouchEvent", {
              type: "touchEnd",
              touchPoints: [],
            });
          }
          await spread(365);
          await expect(canvas).not.toHaveAttribute("viewBox", fitted);
          expect(await pageScale()).toBeCloseTo(1, 2);

          await fit.tap();
          await expect(canvas).toHaveAttribute("viewBox", fitted);
          await spread(28);
          await expect.poll(pageScale).toBeGreaterThan(1.2);
          await expect(canvas).toHaveAttribute("viewBox", fitted);
          await session.send("Emulation.setPageScaleFactor", {
            pageScaleFactor: 1,
          });
          await expect.poll(pageScale).toBeCloseTo(1, 2);

          await canvas
            .getByRole("link", { name: "Virtual router", exact: true })
            .first()
            .tap();
          const drawer = page.getByRole("dialog", { name: "Virtual router" });
          await expect(drawer).toBeVisible();
          const drawerBox = await drawer.boundingBox();
          assert(drawerBox);
          await spread(drawerBox.y + 86);
          await expect.poll(pageScale).toBeGreaterThan(1.2);
          await expect(canvas).toHaveAttribute("viewBox", fitted);
        },
        {
          viewport: { width: 390, height: 844 },
          isMobile: true,
          hasTouch: true,
        },
      );
    });
    await withBrowser(
      run,
      browser,
      "all-in-one",
      async (context, rememberToken) => {
        rememberToken(lab.adminToken);
        const page = await context.newPage();
        await page.addInitScript(() => {
          if (sessionStorage.getItem("enoki-lab.seeded-probes")) return;
          localStorage.setItem("enoki.topology.show-probes", "unknown");
          sessionStorage.setItem("enoki-lab.seeded-probes", "true");
        });
        await page.goto(lab.center.url + "/topology");
        const unlock = page.getByRole("dialog", { name: "解锁 enoki" });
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
        const probes = page.getByRole("button", { name: "显示探针连线" });
        await expect(upstream).toHaveCount(1);
        await probes.click();
        await expect(upstream).toHaveCount(0);
        await page.addInitScript(() => {
          const probe = '[role="img"][aria-label*="宿主机上游通路"]';
          new MutationObserver((changes) => {
            for (const change of changes) {
              for (const added of change.addedNodes) {
                if (
                  added instanceof Element &&
                  (added.matches(probe) || added.querySelector(probe))
                ) {
                  document.documentElement.setAttribute(
                    "data-lab-probe-seen",
                    "",
                  );
                }
              }
            }
          }).observe(document, { childList: true, subtree: true });
        });
        await page.reload();
        await expect(host).toBeVisible();
        await expect(probes).toHaveAttribute("aria-pressed", "false");
        await expect(upstream).toHaveCount(0);
        expect(
          await page.locator("html").getAttribute("data-lab-probe-seen"),
        ).toBeNull();
        await probes.click();
        await expect(upstream).toHaveCount(1);
        const fitted = await canvas.getAttribute("viewBox");
        assert(fitted);
        await canvas.dispatchEvent("wheel", {
          deltaY: -120,
          clientX: 200,
          clientY: 200,
        });
        await expect(canvas).not.toHaveAttribute("viewBox", fitted);
        const zoomed = await canvas.getAttribute("viewBox");
        assert(zoomed);
        const topologyUrl = page.url();
        const theme = page.getByRole("button", { name: "主题" });
        await theme.click();
        await page.getByRole("menuitemradio", { name: "暗色" }).click();
        await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
        await expect(page).toHaveURL(topologyUrl);
        await expect(canvas).toHaveAttribute("viewBox", zoomed);
        await theme.click();
        await page.getByRole("menuitemradio", { name: "跟随系统" }).click();
        await page.getByRole("button", { name: "适应画布" }).click();
        for (const name of ["软路由来宾在线", "存储来宾在线"])
          await expect(
            canvas.getByRole("img", { name: new RegExp(name) }),
          ).toHaveCount(1);
        await upstream.dispatchEvent("click");
        const probeDialog = page.getByRole("dialog", {
          name: "宿主机上游通路",
        });
        await expect(
          probeDialog.getByText("probes/host-upstream.ts", { exact: true }),
        ).toBeVisible();
        await expect(
          probeDialog.getByRole("button", { name: "源码", exact: true }),
        ).toBeVisible();
        await probeDialog.getByRole("button", { name: "关闭" }).click();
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
        const routerProbe = { name: "软路由来宾在线", exact: true };
        await canvas
          .getByRole("link", { name: "Virtual router", exact: true })
          .first()
          .click();
        const targetDrawer = page.getByRole("dialog", {
          name: "Virtual router",
        });
        await expect(targetDrawer.getByRole("button", routerProbe)).toHaveCount(
          1,
        );
        await expect(
          targetDrawer.getByRole("button", {
            name: "存储来宾在线",
            exact: true,
          }),
        ).toHaveCount(0);
        const targetPath = await targetDrawer
          .getByRole("link", { name: "打开完整节点详情" })
          .getAttribute("href");
        assert(targetPath);
        await targetDrawer.getByRole("button", { name: "关闭" }).click();
        await canvas
          .getByRole("link", { name: "Virtualization host", exact: true })
          .click();
        const sourceDrawer = page.getByRole("dialog", {
          name: "Virtualization host",
        });
        await expect(sourceDrawer.getByRole("button", routerProbe)).toHaveCount(
          1,
        );
        await sourceDrawer
          .getByRole("link", { name: "打开完整节点详情" })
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
          node.getByRole("region", { name: "活跃告警" }),
        ).toHaveCount(0);
        const nodeProbes = node.getByRole("region", { name: "探针" });
        await expect(nodeProbes.getByRole("button", routerProbe)).toHaveCount(
          1,
        );
        await expect(
          nodeProbes.getByRole("button", {
            name: "宿主机可用内存",
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          nodeProbes.getByRole("button", { name: /^90 天可用率 /u }).first(),
        ).toBeVisible();
        await nodeProbes
          .getByRole("button", { name: "宿主机可用内存", exact: true })
          .click();
        const memProbeDialog = page.getByRole("dialog", {
          name: "宿主机可用内存",
        });
        await expect(
          memProbeDialog.getByText("probes/host-memory.ts", { exact: true }),
        ).toBeVisible();
        await memProbeDialog.getByRole("button", { name: "关闭" }).click();
        const cpuCard = node.getByRole("listitem").filter({
          has: page.getByRole("button", {
            name: "宿主机逻辑 CPU",
            exact: true,
          }),
        });
        await expect(cpuCard.getByText(/^\d+$/u)).toBeVisible();
        const uptime = node.getByRole("listitem").filter({
          has: page.getByRole("button", { name: "运行时长", exact: true }),
        });
        await expect(
          uptime.getByText(/^\d+ (?:年|天|小时|分钟|秒)/u),
        ).toBeVisible();
        await node.getByRole("button", { name: "负载", exact: true }).click();
        const load = page.getByRole("dialog", { name: "负载" });
        await expect(
          load.getByText("过去 1 分钟平均系统负载", { exact: true }),
        ).toBeVisible();
        await load.getByRole("button", { name: "关闭" }).click();

        await node.getByRole("tab", { name: "护栏与观测" }).click();
        const rawMetric = page.getByRole("button", {
          name: /\bsys\.load_5m\b/u,
        });
        await rawMetric.click();
        const rawRow = node.getByRole("listitem").filter({ has: rawMetric });
        const rawFigure = rawRow.getByRole("figure", {
          name: "sys.load_5m",
          exact: true,
        });
        await rawFigure.scrollIntoViewIfNeeded();
        await expect(rawFigure.locator("canvas")).toBeVisible();
        await expect(
          rawRow.getByText("sys.load_5m", { exact: true }),
        ).toHaveCount(1);
        await page.goto(new URL(targetPath, lab.center.url).href);
        await expect(
          node
            .getByRole("region", { name: "探针" })
            .getByRole("button", routerProbe),
        ).toHaveCount(1);

        const archive = await lab.capture();
        const batches = archive.phases.flatMap((phase) => phase.batches);
        const samples = batches.flatMap(({ body }) =>
          "envelopes" in body ? body.envelopes : [body],
        );
        const at = batches.at(-1)!.receivedAt;
        const result = page.waitForResponse((response) => {
          const url = new URL(response.url());
          return (
            url.pathname === "/api/lens-results" &&
            url.searchParams.get("scope") === "global" &&
            url.searchParams.get("at") === String(at)
          );
        });
        await page.goto(lab.center.url + "/?at=" + at);
        await expect(
          page.getByRole("region", { name: "活跃告警" }),
        ).toHaveCount(0);
        await expect(
          page
            .getByRole("region", { name: "探针" })
            .getByRole("button", { name: "宿主机上游通路", exact: true }),
        ).toBeVisible();
        const memory = page.getByRole("figure", { name: "宿主与来宾已用内存" });
        await memory.scrollIntoViewIfNeeded();
        await expect(memory.locator("canvas")).toBeVisible();
        for (const title of [
          "Virtualization host",
          "Virtual router",
          "Virtual NAS",
        ]) {
          await expect(
            memory.getByRole("button", { name: title, exact: true }),
          ).toHaveAttribute("aria-pressed", "true");
        }
        const resources = page.getByRole("table", { name: "宿主与来宾资源" });
        for (const title of [
          "Virtualization host",
          "Virtual router",
          "Virtual NAS",
        ]) {
          const row = resources.getByRole("row").filter({ hasText: title });
          await expect(
            row.getByRole("cell", { name: /\d\s*(?:KiB|MiB|GiB|TiB)$/u }),
          ).toBeVisible();
          await expect(row.getByRole("cell", { name: /\d%$/u })).toBeVisible();
        }

        const response = await result;
        expect(response.status()).toBe(200);
        const projected = lensResultsCollectionSchema
          .parse(await response.json())
          .items.find((item) => item.title === "宿主与来宾已用内存");
        if (
          projected?.status !== "available" ||
          projected.block.kind !== "series"
        ) {
          throw new Error(
            "Expected a complete memory series from the production center",
          );
        }
        const series = projected.block;
        const physicalMemory = samples
          .filter(
            (sample) =>
              sample.observerId === "hypervisor" && sample.observedAt <= at,
          )
          .flatMap((sample) => sample.output.metrics ?? [])
          .findLast((metric) => metric.key === "sys.mem_total_bytes");
        expect(physicalMemory?.value).toBeGreaterThan(0);
        expect(series.capacity).toBe(physicalMemory?.value);
        expect(series.relation).toBe("parts");
        expect(series.unit).toEqual({ kind: "bytes" });
        expect(series.lines).toHaveLength(3);
        expect(
          projected.inputs
            ?.filter(({ key }) => key === "lab.memory_used_bytes")
            .map(({ provenance }) => provenance?.observerId ?? "")
            .sort((left, right) => left.localeCompare(right)),
        ).toEqual(["hypervisor", "nas", "router"]);
        const commonBucket = series.lines[0]?.buckets?.some(
          ([from, to, first], index) => {
            if (first === null || first <= 0) return false;
            let total = first;
            for (const { buckets } of series.lines.slice(1)) {
              const bucket = buckets?.[index];
              if (
                !bucket ||
                bucket[0] !== from ||
                bucket[1] !== to ||
                bucket[2] === null ||
                bucket[2] <= 0
              )
                return false;
              total += bucket[2];
            }
            return total < series.capacity!;
          },
        );
        expect(
          commonBucket,
          "one interval contains three real readings below the physical capacity",
        ).toBe(true);

        const firstNasSystem = samples.find(
          (sample) =>
            sample.observerId === "nas" &&
            sample.collectorId === "builtin:system",
        );
        if (!firstNasSystem)
          throw new Error("The lab captured no NAS system sample");
        await page.goto(lab.center.url + "/?at=" + firstNasSystem.observedAt);
        const nasRow = resources
          .getByRole("row")
          .filter({ hasText: "Virtual NAS" });
        await expect(
          nasRow.getByRole("cell", { name: /\d\s*(?:KiB|MiB|GiB|TiB)$/u }),
        ).toBeVisible();
        await expect(
          nasRow.getByRole("cell", { name: "—", exact: true }),
        ).toBeVisible();
        const edgeStatus = await lab.edgeStatus("hypervisor");
        const upstreamCollector = edgeStatus.collectors.find(
          (c) => c.id === "upstream",
        );
        expect(upstreamCollector?.runs ?? 0).toBeGreaterThan(0);
        expect(upstreamCollector?.lastSteps).not.toBeNull();
        expect(upstreamCollector?.maxSteps).not.toBeNull();
        const encodings = await lab.ingestEncodings();
        expect(
          encodings.some(
            (e) =>
              e.contentEncoding === "gzip" &&
              e.compressedBytes < e.uncompressedBytes,
          ),
        ).toBe(true);
        await verifyArchive("all-in-one", archive);
      },
    );
  });
});

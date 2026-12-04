import {
  lensUnits,
  type CheckResultsCollection,
  type LensCardOutcome,
  type LensDefinitionResponse,
  type LensResultResponse,
  type LensResultsCollection,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { cdp, page } from "vitest/browser";
import { createMemoryHistory, createRouter } from "vue-router";

import { lockSession } from "../src/api.ts";
import GlobalView from "../src/GlobalView.vue";
import { renderSurfaceView } from "./surface-view.ts";

import "../src/style.css";

it("renders BlockFrame four-state overlays, underlays, partial badges, and in-place retry recovery for hydrated series and comparison blocks", async ({
  onTestFinished,
}) => {
  await page.viewport(1280, 960);
  const start = Date.UTC(2025, 0, 1, 0, 0);
  const at = start + 120_000;

  const emptySeriesId = '["lenses/empty-series.ts",null,"empty-series"]';
  const partialSeriesId = '["lenses/partial-series.ts",null,"partial-series"]';
  const emptyDonutId = '["lenses/empty-donut.ts",null,"empty-donut"]';
  const emptyRankId = '["lenses/empty-rank.ts",null,"empty-rank"]';
  const partialCmpId = '["lenses/partial-cmp.ts",null,"partial-cmp"]';
  const failedCmpId = '["lenses/failed-cmp.ts",null,"failed-cmp"]';

  const items: LensCardOutcome[] = [
    {
      status: "insufficient",
      lensId: "empty-series",
      blockId: emptySeriesId,
      scope: "global",
      kind: "series",
      title: "整块缺数序列",
      stale: false,
      partial: {
        unit: lensUnits.bitsPerSec,
        from: start,
        to: at,
        lines: [
          {
            label: "接收",
            nodeId: "n1",
            metricKey: "net.rx",
            status: "insufficient",
            points: [
              [start, null],
              [at, null],
            ],
          },
        ],
      },
      inputs: [],
      presentedMetrics: [],
    },
    {
      status: "insufficient",
      lensId: "partial-series",
      blockId: partialSeriesId,
      scope: "global",
      kind: "series",
      title: "部分缺数序列",
      stale: false,
      partial: {
        unit: lensUnits.bitsPerSec,
        from: start,
        to: at,
        lines: [
          {
            label: "接收",
            nodeId: "n1",
            metricKey: "net.rx",
            status: "available",
            points: [
              [start, 1_000_000],
              [at, 2_000_000],
            ],
          },
          {
            label: "发送",
            nodeId: "n1",
            metricKey: "net.tx",
            status: "insufficient",
            points: [
              [start, null],
              [at, null],
            ],
          },
        ],
      },
      inputs: [],
      presentedMetrics: [],
    },
    {
      status: "insufficient",
      lensId: "empty-donut",
      blockId: emptyDonutId,
      scope: "global",
      kind: "comparison",
      title: "整块缺数环形图",
      stale: false,
      partial: {
        unit: lensUnits.bytes,
        composition: "parts",
        items: [],
      },
      inputs: [],
      presentedMetrics: [],
    },
    {
      status: "insufficient",
      lensId: "empty-rank",
      blockId: emptyRankId,
      scope: "global",
      kind: "comparison",
      title: "整块缺数排行图",
      stale: false,
      partial: {
        unit: "ms",
        composition: "independent",
        items: [{ label: "node-1" }],
      },
      inputs: [],
      presentedMetrics: [],
    },
    {
      status: "insufficient",
      lensId: "partial-cmp",
      blockId: partialCmpId,
      scope: "global",
      kind: "comparison",
      title: "部分缺数对比",
      stale: false,
      partial: {
        unit: "ms",
        composition: "independent",
        items: [{ label: "primary", value: 18 }, { label: "standby" }],
      },
      inputs: [],
      presentedMetrics: [],
    },
    {
      status: "failed",
      lensId: "failed-cmp",
      blockId: failedCmpId,
      scope: "global",
      kind: "comparison",
      title: "失败对比卡片",
      errorCode: "lens_evaluation_failed",
      error: "comparison boom",
    },
  ];

  const recoveredCmp: LensResultResponse = {
    at,
    versionScope: "current",
    item: {
      status: "available",
      lensId: "failed-cmp",
      blockId: failedCmpId,
      scope: "global",
      kind: "comparison",
      title: "失败对比卡片",
      block: {
        kind: "comparison",
        lensId: "failed-cmp",
        blockId: failedCmpId,
        title: "失败对比卡片",
        unit: lensUnits.bytes,
        composition: "parts",
        total: 1000,
        stale: false,
        items: [{ label: "eth0", value: 600 }],
      },
      inputs: [],
      presentedMetrics: [],
    },
  };

  const emptySeriesDef: LensDefinitionResponse = {
    versionScope: "current",
    lensId: "empty-series",
    path: "lenses/empty-series.ts",
    scope: "global",
    kind: "series",
    id: "empty-series",
    title: "整块缺数序列",
    hash: "a".repeat(64),
    source: "// empty-series source",
  };
  const emptyDonutDef: LensDefinitionResponse = {
    versionScope: "current",
    lensId: "empty-donut",
    path: "lenses/empty-donut.ts",
    scope: "global",
    kind: "comparison",
    id: "empty-donut",
    title: "整块缺数环形图",
    hash: "b".repeat(64),
    source: "// empty-donut source",
  };

  onTestFinished(() => lockSession());

  await renderSurfaceView(GlobalView, `/?at=${at}`, {
    [`/api/check-results?at=${at}&include=recent%2Cuptime`]: {
      at,
      items: [],
    } satisfies CheckResultsCollection,
    [`/api/lens-results?scope=global&at=${at}&include=series%2Cfallback`]: {
      at,
      scope: "global",
      versionScope: "current",
      items,
      series: [],
      fallbackMetrics: [],
    } satisfies LensResultsCollection,
    "/api/lenses/empty-series": emptySeriesDef,
    "/api/lenses/empty-donut": emptyDonutDef,
    [`/api/lenses/failed-cmp/result?at=${at}`]: recoveredCmp,
  });

  // Whole-block insufficient series shows underlay + frosted "数据不足" and keeps title clickable.
  const emptySeriesFig = page.getByRole("figure", { name: "整块缺数序列" });
  await expect.element(emptySeriesFig.getByText("数据不足")).toBeVisible();
  expect(emptySeriesFig.element().querySelector("canvas")).toBeNull();
  expect(
    emptySeriesFig.element().querySelector("[data-block-overlay]"),
  ).not.toBeNull();
  await emptySeriesFig.getByRole("button", { name: "整块缺数序列" }).click();
  await expect
    .element(
      page
        .getByRole("dialog", { name: "整块缺数序列" })
        .getByText("// empty-series source"),
    )
    .toBeVisible();
  await page
    .getByRole("dialog", { name: "整块缺数序列" })
    .getByRole("button", { name: "关闭" })
    .click();

  // Whole-block insufficient donut & rank comparison show underlays + frosted "数据不足" + clickable source.
  const emptyDonutFig = page.getByRole("figure", { name: "整块缺数环形图" });
  await expect.element(emptyDonutFig.getByText("数据不足")).toBeVisible();
  expect(emptyDonutFig.element().querySelector(".rounded-full")).not.toBeNull();
  await emptyDonutFig.getByRole("button", { name: "整块缺数环形图" }).click();
  await expect
    .element(
      page
        .getByRole("dialog", { name: "整块缺数环形图" })
        .getByText("// empty-donut source"),
    )
    .toBeVisible();
  await page
    .getByRole("dialog", { name: "整块缺数环形图" })
    .getByRole("button", { name: "关闭" })
    .click();

  const emptyRankFig = page.getByRole("figure", { name: "整块缺数排行图" });
  await expect.element(emptyRankFig.getByText("数据不足")).toBeVisible();
  expect(
    emptyRankFig.element().querySelector("[data-block-overlay]"),
  ).not.toBeNull();

  // Partial series renders canvas without overlay, annotates missing line in legend & header.
  const partialSeriesFig = page.getByRole("figure", { name: "部分缺数序列" });
  await expect
    .element(partialSeriesFig.element().querySelector("canvas")!)
    .toBeVisible();
  expect(
    partialSeriesFig.element().querySelector("[data-block-overlay]"),
  ).toBeNull();
  await expect.element(partialSeriesFig.getByText("（缺 发送）")).toBeVisible();
  await expect
    .element(partialSeriesFig.getByText("无样本", { exact: true }))
    .toBeVisible();

  // Partial comparison renders canvas without overlay and marks missing label in header.
  const partialCmpFig = page.getByRole("figure", { name: "部分缺数对比" });
  await expect
    .element(partialCmpFig.element().querySelector("canvas")!)
    .toBeVisible();
  expect(
    partialCmpFig.element().querySelector("[data-block-overlay]"),
  ).toBeNull();
  await expect.element(partialCmpFig.getByText("（缺 standby）")).toBeVisible();

  // Failed comparison shows rose overlay + retry and recovers in place to donut canvas.
  const failedCmpFig = page.getByRole("figure", { name: "失败对比卡片" });
  await expect.element(failedCmpFig.getByText("计算失败")).toBeVisible();
  await failedCmpFig.getByRole("button", { name: "重试" }).click();
  await expect
    .element(failedCmpFig.element().querySelector("canvas")!)
    .toBeVisible();
  await expect
    .element(failedCmpFig.getByRole("button", { name: /未分配/u }))
    .toBeVisible();
});

it("preserves canvas instance, legend toggles, and desktop zoom range across 30s background poll updates", async ({
  onTestFinished,
}) => {
  await page.viewport(1280, 900);
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval"],
    shouldAdvanceTime: false,
  });
  const baseAt = Date.UTC(2025, 0, 1, 12, 0, 0);
  vi.setSystemTime(baseAt);
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");

  let round = 1;
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/check-results") {
        return Promise.resolve(
          Response.json({
            at: Number(url.searchParams.get("at")),
            items: [],
          } satisfies CheckResultsCollection),
        );
      }
      if (url.pathname === "/api/lens-results") {
        const at = Number(url.searchParams.get("at"));
        const delta = round === 1 ? 0 : 30_000;
        return Promise.resolve(
          Response.json({
            at,
            scope: "global",
            versionScope: "current",
            items: [
              {
                status: "available",
                lensId: "round-marker",
                blockId: '["lenses/round-marker.ts",null,"round-marker"]',
                scope: "global",
                kind: "stat",
                title: "轮次标识",
                block: {
                  kind: "stat",
                  lensId: "round-marker",
                  blockId: '["lenses/round-marker.ts",null,"round-marker"]',
                  title: "轮次标识",
                  value: round === 1 ? "R1" : "R2",
                  stale: false,
                },
                inputs: [],
                presentedMetrics: [],
              },
              {
                status: "available",
                lensId: "poll-series",
                blockId: '["lenses/poll-series.ts",null,"poll-series"]',
                scope: "global",
                kind: "series",
                title: "轮询时序图",
                block: {
                  kind: "series",
                  lensId: "poll-series",
                  blockId: '["lenses/poll-series.ts",null,"poll-series"]',
                  title: "轮询时序图",
                  unit: "ms",
                  stale: false,
                  from: baseAt - 300_000 + delta,
                  to: baseAt + delta,
                  lines: [
                    {
                      label: "rx",
                      nodeId: "n1",
                      metricKey: "net.rx",
                      status: "available",
                      points: [
                        [baseAt - 300_000 + delta, 10],
                        [baseAt - 150_000 + delta, 25],
                        [baseAt + delta, round === 1 ? 15 : 42],
                      ],
                    },
                    {
                      label: "tx",
                      nodeId: "n1",
                      metricKey: "net.tx",
                      status: "available",
                      points: [
                        [baseAt - 300_000 + delta, 8],
                        [baseAt - 150_000 + delta, 14],
                        [baseAt + delta, round === 1 ? 12 : 28],
                      ],
                    },
                  ],
                },
                inputs: [],
                presentedMetrics: [],
              },
              {
                status: "available",
                lensId: "poll-cmp",
                blockId: '["lenses/poll-cmp.ts",null,"poll-cmp"]',
                scope: "global",
                kind: "comparison",
                title: "轮询对比图",
                block: {
                  kind: "comparison",
                  lensId: "poll-cmp",
                  blockId: '["lenses/poll-cmp.ts",null,"poll-cmp"]',
                  title: "轮询对比图",
                  unit: "ms",
                  composition: "independent",
                  stale: false,
                  fields: [
                    { key: "read", label: "读" },
                    { key: "write", label: "写" },
                  ],
                  items: [
                    {
                      label: "nvme0",
                      values: { read: round === 1 ? 12 : 16, write: 20 },
                    },
                  ],
                },
                inputs: [],
                presentedMetrics: [],
              },
            ],
            series: [],
            fallbackMetrics: [],
          } satisfies LensResultsCollection),
        );
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    transport.mockRestore();
    visibility.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: GlobalView }],
  });
  await router.push("/");
  await render(GlobalView, { global: { plugins: [router] } });

  await expect.element(page.getByText("R1", { exact: true })).toBeVisible();
  const seriesFig = page.getByRole("figure", { name: "轮询时序图" });
  const cmpFig = page.getByRole("figure", { name: "轮询对比图" });
  const initialSeriesCanvas = seriesFig.element().querySelector("canvas")!;
  const initialCmpCanvas = cmpFig.element().querySelector("canvas")!;
  expect(initialSeriesCanvas).not.toBeNull();
  expect(initialCmpCanvas).not.toBeNull();

  // Toggle legend items off on both charts.
  const txBtn = seriesFig.getByRole("button", { name: "tx" });
  const writeBtn = cmpFig.getByRole("button", { name: "写" });
  await txBtn.click();
  await writeBtn.click();
  expect(txBtn.element().getAttribute("aria-pressed")).toBe("false");
  expect(writeBtn.element().getAttribute("aria-pressed")).toBe("false");

  // Perform real desktop mouse drag-zoom on the series chart.
  const rect = initialSeriesCanvas.getBoundingClientRect();
  const session = cdp();
  const startX = Math.round(rect.left + rect.width * 0.35);
  const endX = Math.round(rect.left + rect.width * 0.65);
  const midY = Math.round(rect.top + rect.height * 0.45);
  await session.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: startX,
    y: midY,
    button: "left",
    clickCount: 1,
  });
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: endX,
    y: midY,
    button: "left",
  });
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: endX,
    y: midY,
    button: "left",
    clickCount: 1,
  });

  await expect
    .element(seriesFig.getByRole("button", { name: "重置缩放" }))
    .toBeVisible();

  // Trigger 30s background poll with updated round data.
  round = 2;
  await vi.advanceTimersByTimeAsync(30_000);
  await expect.element(page.getByText("R2", { exact: true })).toBeVisible();

  // Both canvases stayed mounted in-place (not disposed/recreated), and legend + zoom states survived.
  expect(seriesFig.element().querySelector("canvas")).toBe(initialSeriesCanvas);
  expect(cmpFig.element().querySelector("canvas")).toBe(initialCmpCanvas);
  expect(txBtn.element().getAttribute("aria-pressed")).toBe("false");
  expect(writeBtn.element().getAttribute("aria-pressed")).toBe("false");
  await expect
    .element(seriesFig.getByRole("button", { name: "重置缩放" }))
    .toBeVisible();
});

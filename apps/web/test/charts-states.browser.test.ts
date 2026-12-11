import {
  lensUnits,
  type ActiveAlertsResponse,
  type LensBlockOutcome,
  type LensDefinitionResponse,
  type LensResultResponse,
  type LensResultsCollection,
  type ProbeResultsCollection,
  type ViewBlock,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { cdp, page, userEvent } from "vitest/browser";
import { createMemoryHistory, createRouter } from "vue-router";

import {
  buildComparisonOption,
  resolveChartTheme,
} from "../src/charts/index.ts";
import { lockSession } from "../src/state/api.ts";
import GlobalView from "../src/views/GlobalView.vue";
import { renderSurfaceView } from "./surface-view.ts";

import "../src/style.css";

it("renders chart card overlays, underlays, partial badges, and in-place retry recovery for hydrated series and comparison blocks", async ({
  onTestFinished,
}) => {
  await page.viewport(1280, 960);
  const start = Date.UTC(2025, 0, 1, 0, 0);
  const at = start + 600_000;
  const emptyBuckets: [number, number, null][] = Array.from(
    { length: 10 },
    (_, index) => [start + index * 60_000, start + (index + 1) * 60_000, null],
  );
  const drawChartText = vi.spyOn(
    CanvasRenderingContext2D.prototype,
    "fillText",
  );
  const chartText = (canvas: HTMLCanvasElement) => {
    const context = canvas.getContext("2d");
    return new Set(
      drawChartText.mock.calls.flatMap(([label], index) =>
        drawChartText.mock.contexts[index] === context ? [label] : [],
      ),
    );
  };
  onTestFinished(() => drawChartText.mockRestore());

  const emptySeriesId = '["lenses/empty-series.ts",null,"empty-series"]';
  const partialSeriesId = '["lenses/partial-series.ts",null,"partial-series"]';
  const emptyDonutId = '["lenses/empty-donut.ts",null,"empty-donut"]';
  const emptyRankId = '["lenses/empty-rank.ts",null,"empty-rank"]';
  const partialCmpId = '["lenses/partial-cmp.ts",null,"partial-cmp"]';
  const failedCmpId = '["lenses/failed-cmp.ts",null,"failed-cmp"]';

  const items: LensBlockOutcome[] = [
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
        bucketSeconds: 60,
        relation: "bidirectional",
        lines: [
          {
            label: "接收",
            nodeId: "n1",
            metricKey: "net.rx",
            direction: "in",
            status: "insufficient",
            buckets: emptyBuckets,
          },
          {
            label: "发送",
            nodeId: "n1",
            metricKey: "net.tx",
            direction: "out",
            status: "insufficient",
            buckets: emptyBuckets,
          },
        ],
      },
      inputs: [],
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
        bucketSeconds: 60,
        relation: "bidirectional",
        lines: [
          {
            label: "接收",
            nodeId: "n1",
            metricKey: "net.rx",
            direction: "in",
            status: "available",
            buckets: emptyBuckets.map(([from, to], index) => [
              from,
              to,
              index === 4 ? 2_000_000 : 1_000_000,
            ]),
          },
          {
            label: "发送",
            nodeId: "n1",
            metricKey: "net.tx",
            direction: "out",
            status: "insufficient",
            buckets: emptyBuckets,
          },
        ],
      },
      inputs: [],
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
        items: [{ label: "活跃" }, { label: "缓存" }],
      },
      inputs: [],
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
        unit: lensUnits.duration,
        composition: "independent",
        items: [{ label: "node-1" }, { label: "node-2" }],
      },
      inputs: [],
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
        unit: lensUnits.duration,
        composition: "independent",
        items: [{ label: "primary", value: 18 }, { label: "standby" }],
      },
      inputs: [],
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
    [`/api/alerts?at=${at}`]: {
      at,
      alerts: [],
    } satisfies ActiveAlertsResponse,
    [`/api/probe-results?at=${at}&include=recent%2Cavailability`]: {
      at,
      items: [],
    } satisfies ProbeResultsCollection,
    [`/api/lens-results?scope=global&at=${at}`]: {
      at,
      scope: "global",
      versionScope: "current",
      items,
    } satisfies LensResultsCollection,
    "/api/lenses/empty-series": emptySeriesDef,
    "/api/lenses/empty-donut": emptyDonutDef,
    [`/api/lenses/failed-cmp/result?at=${at}`]: recoveredCmp,
  });

  // Whole-block insufficient series shows underlay + frosted "数据不足" and keeps title clickable.
  const emptySeriesFig = page.getByRole("figure", { name: "整块缺数序列" });
  await expect.element(emptySeriesFig.getByText("数据不足")).toBeVisible();
  await expect
    .poll(
      () => emptySeriesFig.element().querySelector("canvas")?.clientHeight ?? 0,
    )
    .toBeGreaterThan(0);
  const emptySeriesCanvas = emptySeriesFig.element().querySelector("canvas")!;
  await expect.poll(() => chartText(emptySeriesCanvas).size).toBeGreaterThan(0);
  const isTimeTick = (label: string) => /^\d{2}:\d{2}$/u.test(label);
  const emptyTicks = [...chartText(emptySeriesCanvas)].filter(isTimeTick);
  expect(emptyTicks.length).toBeGreaterThan(1);
  expect(
    emptyTicks.every(
      (tick) => tick.startsWith("00:") && Number(tick.slice(3)) <= 10,
    ),
  ).toBe(true);
  expect(
    [...chartText(emptySeriesCanvas)].some((label) => label.includes("bit/s")),
  ).toBe(false);

  await expect.element(emptySeriesFig.getByText("接收")).toBeVisible();
  const coveredLegend = emptySeriesFig
    .getByText("接收")
    .element()
    .closest("button");
  coveredLegend?.focus();
  expect(document.activeElement).not.toBe(coveredLegend);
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
  await expect
    .poll(
      () => emptyDonutFig.element().querySelector("canvas")?.clientHeight ?? 0,
    )
    .toBeGreaterThan(0);
  const emptyDonutCanvas = emptyDonutFig.element().querySelector("canvas")!;
  const ringEdges = (canvas: HTMLCanvasElement) => {
    // A vertical slice away from the segment seams crosses both edges of the ring twice.
    const column = canvas
      .getContext("2d")!
      .getImageData(
        Math.floor(canvas.width / 2) + 10,
        0,
        1,
        canvas.height,
      ).data;
    const edges: number[] = [];
    let previousOpaque = false;
    for (let y = 0; y < canvas.height; y += 1) {
      const opaque = column[y * 4 + 3]! >= 128;
      if (opaque !== previousOpaque) edges.push(y);
      previousOpaque = opaque;
    }
    return edges;
  };
  await expect.poll(() => ringEdges(emptyDonutCanvas).length).toBe(4);
  const emptyRingEdges = ringEdges(emptyDonutCanvas);
  await expect.element(emptyDonutFig.getByText("活跃")).toBeVisible();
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
  emptyRankFig.element().scrollIntoView({ block: "center" });
  await expect
    .poll(
      () => emptyRankFig.element().querySelector("canvas")?.clientHeight ?? 0,
    )
    .toBeGreaterThan(0);
  expect(
    emptyRankFig.element().querySelector("[data-block-overlay]"),
  ).not.toBeNull();

  const rankCanvas = emptyRankFig.element().querySelector("canvas")!;
  await expect
    .poll(() => chartText(rankCanvas))
    .toEqual(new Set(["node-1", "node-2"]));

  // Partial series keeps the same time axis and legend slot, with interactive real readings.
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
  const partialSeriesCanvas = partialSeriesFig
    .element()
    .querySelector("canvas")!;
  await expect
    .poll(() => [...chartText(partialSeriesCanvas)].filter(isTimeTick).sort())
    .toEqual([...emptyTicks].sort());
  expect(partialSeriesCanvas.clientHeight).toBe(emptySeriesCanvas.clientHeight);
  expect(partialSeriesCanvas.clientWidth).toBe(emptySeriesCanvas.clientWidth);
  const receiveLegend = partialSeriesFig.getByRole("button", { name: "接收" });
  const legendGap = (label: Element, canvas: HTMLCanvasElement) =>
    label.getBoundingClientRect().top - canvas.getBoundingClientRect().bottom;
  expect(
    Math.abs(
      legendGap(
        partialSeriesFig.getByText("接收").element(),
        partialSeriesCanvas,
      ) -
        legendGap(
          emptySeriesFig.getByText("接收").element(),
          emptySeriesCanvas,
        ),
    ),
  ).toBeLessThanOrEqual(1);
  (receiveLegend.element() as HTMLButtonElement).focus();
  await userEvent.keyboard(" ");
  await expect.element(receiveLegend).toHaveAttribute("aria-pressed", "false");

  // Partial comparison renders canvas without overlay and marks missing label in header.
  const partialCmpFig = page.getByRole("figure", { name: "部分缺数对比" });
  partialCmpFig.element().scrollIntoView({ block: "center" });
  await expect
    .poll(
      () => partialCmpFig.element().querySelector("canvas")?.clientHeight ?? 0,
    )
    .toBeGreaterThan(0);
  expect(
    partialCmpFig.element().querySelector("[data-block-overlay]"),
  ).toBeNull();
  await expect.element(partialCmpFig.getByText("（缺 standby）")).toBeVisible();

  // Failed comparison shows rose overlay + retry and recovers in place to donut canvas.
  const failedCmpFig = page.getByRole("figure", { name: "失败对比卡片" });
  await expect.element(failedCmpFig.getByText("计算失败")).toBeVisible();
  failedCmpFig.element().scrollIntoView({ block: "center" });
  await expect
    .poll(
      () => failedCmpFig.element().querySelector("canvas")?.clientHeight ?? 0,
    )
    .toBeGreaterThan(0);
  const genericCanvas = failedCmpFig.element().querySelector("canvas")!;
  expect(chartText(genericCanvas).size).toBe(0);
  await failedCmpFig.getByRole("button", { name: "重试" }).click();
  await expect
    .element(failedCmpFig.getByText("计算失败"))
    .not.toBeInTheDocument();
  await expect
    .element(failedCmpFig.element().querySelector("canvas")!)
    .toBeVisible();
  await expect
    .element(failedCmpFig.getByRole("button", { name: /未分配/u }))
    .toBeVisible();
  // The donut can draw before ResizeObserver resizes the reused canvas.
  await vi.waitFor(() => {
    const canvas = failedCmpFig.element().querySelector("canvas")!;
    expect(canvas.clientHeight).toBe(emptyDonutCanvas.clientHeight);
    expect(canvas.clientWidth).toBe(emptyDonutCanvas.clientWidth);
    const edges = ringEdges(canvas);
    expect(edges).toHaveLength(4);
    for (const [index, edge] of edges.entries()) {
      expect(Math.abs(edge - emptyRingEdges[index]!)).toBeLessThanOrEqual(
        (2 * canvas.height) / canvas.clientHeight,
      );
    }
  });
});

it("shows surviving series samples across a history gap and keeps the legend usable", async () => {
  await page.viewport(1000, 700);
  const from = Date.UTC(2025, 0, 1);
  const hour = 3_600_000;
  const at = from + 2 * hour;

  await renderSurfaceView(GlobalView, `/?at=${at}`, {
    [`/api/alerts?at=${at}`]: {
      at,
      alerts: [],
    } satisfies ActiveAlertsResponse,
    [`/api/probe-results?at=${at}&include=recent%2Cavailability`]: {
      at,
      items: [],
    } satisfies ProbeResultsCollection,
    [`/api/lens-results?scope=global&at=${at}`]: {
      at,
      scope: "global",
      versionScope: "current",
      items: [
        {
          status: "insufficient",
          lensId: "mixed-delta",
          blockId: '["lenses/mixed-delta.ts",null,"mixed-delta"]',
          scope: "global",
          kind: "series",
          title: "历史累计流量",
          partial: {
            from,
            to: at,
            unit: lensUnits.bytes,
            lines: [
              {
                label: "接收",
                nodeId: "n00000001",
                metricKey: "net.lan0.rx_bytes",
                transform: "cumulative_delta",
                status: "insufficient",
                points: [
                  [from + hour + 10_000, 50],
                  [at, 200],
                ],
              },
            ],
          },
          inputs: [],
        },
      ],
    } satisfies LensResultsCollection,
  });

  const figure = page.getByRole("figure", { name: "历史累计流量" });
  await expect.element(figure.getByText("数据不足")).toBeVisible();
  const legend = figure.getByRole("button", { name: "接收", exact: true });
  await expect.element(legend).toBeEnabled();
  const canvas = figure.element().querySelector("canvas")!;
  await expect.element(canvas).toBeVisible();
  await legend.click();
  await expect.element(legend).toHaveAttribute("aria-pressed", "false");
  await legend.click();
  await expect.element(legend).toHaveAttribute("aria-pressed", "true");

  for (const [ratio, value] of [
    [0.53, "50 B"],
    [0.95, "200 B"],
  ] as const) {
    await page.elementLocator(canvas).hover({
      position: {
        x: Math.round(canvas.clientWidth * ratio),
        y: Math.round(canvas.clientHeight * 0.45),
      },
    });
    await expect
      .element(figure.getByText(value, { exact: true }))
      .toBeVisible();
  }
});

it("opens chart readings from the keyboard for time series, rankings, and rings", async () => {
  await page.viewport(1000, 900);
  const from = Date.UTC(2025, 0, 1);
  const at = from + 120_000;
  const replayAt = from - 1_000;
  const denseId = '["lenses/dense.ts",null,"dense"]';
  const blocks = [
    {
      kind: "series",
      lensId: "series",
      blockId: '["lenses/series.ts",null,"series"]',
      title: "时序读数",
      stale: false,
      unit: lensUnits.bytes,
      from,
      to: at,
      lines: [
        {
          label: "发送",
          nodeId: "n1",
          metricKey: "net.tx",
          points: [
            [from, 11],
            [from + 60_000, null],
            [at, 22],
          ],
        },
      ],
    },
    {
      kind: "comparison",
      lensId: "ranking",
      blockId: '["lenses/ranking.ts",null,"ranking"]',
      title: "排行读数",
      stale: false,
      unit: lensUnits.bytes,
      items: [
        { label: "edge", value: 9 },
        { label: "relay", value: 4 },
      ],
    },
    {
      kind: "comparison",
      lensId: "ring",
      blockId: '["lenses/ring.ts",null,"ring"]',
      title: "圆环读数",
      stale: false,
      unit: lensUnits.bytes,
      composition: "parts",
      items: [
        { label: "读取", value: 20 },
        { label: "写入", value: 30 },
      ],
    },
    {
      kind: "series",
      lensId: "dense",
      blockId: denseId,
      title: "密集时序读数",
      stale: false,
      unit: lensUnits.bytes,
      from,
      to: at,
      lines: [
        {
          label: "采样",
          nodeId: "n1",
          metricKey: "net.rx",
          points: Array.from({ length: 1600 }, (_, index) => [
            from + index * 50,
            index + 1,
          ]),
        },
      ],
    },
  ] satisfies (ViewBlock & { lensId: string })[];
  const items: LensBlockOutcome[] = blocks.map((block) => ({
    status: "available",
    lensId: block.lensId,
    blockId: block.blockId,
    kind: block.kind,
    title: block.title,
    scope: "global",
    block,
    inputs: [],
  }));
  items.push({
    status: "failed",
    lensId: "offline",
    blockId: '["lenses/offline.ts",null,"offline"]',
    kind: "series",
    title: "失败的图表",
    scope: "global",
    errorCode: "lens_evaluation_failed",
    error: "fixture failure",
  });
  const router = await renderSurfaceView(GlobalView, `/?at=${at}`, {
    [`/api/alerts?at=${at}`]: {
      at,
      alerts: [],
    } satisfies ActiveAlertsResponse,
    [`/api/probe-results?at=${at}&include=recent%2Cavailability`]: {
      at,
      items: [],
    } satisfies ProbeResultsCollection,
    [`/api/lens-results?scope=global&at=${at}`]: {
      at,
      scope: "global",
      versionScope: "current",
      items,
    } satisfies LensResultsCollection,
    [`/api/alerts?at=${replayAt}`]: {
      at: replayAt,
      alerts: [],
    } satisfies ActiveAlertsResponse,
    [`/api/probe-results?at=${replayAt}&include=recent%2Cavailability`]: {
      at: replayAt,
      items: [],
    } satisfies ProbeResultsCollection,
    [`/api/lens-results?scope=global&at=${replayAt}`]: {
      at: replayAt,
      scope: "global",
      versionScope: "current",
      items: [
        {
          status: "insufficient",
          lensId: "dense",
          blockId: denseId,
          kind: "series",
          scope: "global",
          title: "密集时序读数",
          inputs: [],
        },
      ],
    } satisfies LensResultsCollection,
  });

  for (const [title, first, next] of [
    ["时序读数", "11 B", "22 B"],
    ["排行读数", "9 B", "4 B"],
    ["圆环读数", "20 B", "30 B"],
  ] as const) {
    const figure = page.getByRole("figure", { name: title });
    const source = figure.getByRole("button", { name: title });
    await expect.element(source).toBeVisible();
    source.element().focus();
    await userEvent.keyboard("{Tab}");

    const readings = figure.getByRole("group", { name: "图表读数" });
    await expect.element(readings).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    const tooltip = figure.getByRole("tooltip");
    await expect
      .element(tooltip.getByText(first, { exact: true }))
      .toBeVisible();
    if (title === "时序读数") {
      const canvas = figure.element().querySelector("canvas")!;
      const width = canvas.clientWidth;
      await page.viewport(920, 900);
      await expect.poll(() => canvas.clientWidth).toBeLessThan(width);
      await expect
        .element(tooltip.getByText(first, { exact: true }))
        .toBeVisible();
    }
    await userEvent.keyboard("{ArrowRight}");
    await expect
      .element(tooltip.getByText(next, { exact: true }))
      .toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(tooltip).not.toBeInTheDocument();
  }

  const ring = page.getByRole("figure", { name: "圆环读数" });
  await ring.getByRole("button", { name: /读取/u }).click();
  ring.getByRole("button", { name: "圆环读数" }).element().focus();
  await userEvent.keyboard("{Tab}{Enter}");
  await expect
    .element(ring.getByRole("tooltip").getByText("30 B", { exact: true }))
    .toBeVisible();
  await userEvent.keyboard("{Tab}");
  await expect.element(ring.getByRole("tooltip")).not.toBeInTheDocument();

  const failed = page.getByRole("figure", { name: "失败的图表" });
  failed.getByRole("button", { name: "失败的图表" }).element().focus();
  await userEvent.keyboard("{Tab}");
  const failureButton = failed.getByRole("button", { name: "计算失败" });
  await expect.element(failureButton).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  const reason = page.getByRole("dialog", { name: "计算失败" });
  await expect.element(reason.getByText("fixture failure")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(reason).not.toBeInTheDocument();
  await expect.element(failureButton).toHaveFocus();
  await userEvent.keyboard("{Tab}");
  await expect
    .element(failed.getByRole("button", { name: "重试" }))
    .toHaveFocus();

  const dense = page.getByRole("figure", { name: "密集时序读数" });
  dense.getByRole("button", { name: "密集时序读数" }).element().focus();
  await userEvent.keyboard("{Tab}{Enter}");
  const denseTooltip = dense.getByRole("tooltip");
  await expect
    .element(denseTooltip.getByText("1 B", { exact: true }))
    .toBeVisible();
  const denseReading = denseTooltip.getByText(/^\d+ B$/u);
  let previous = 1;
  for (let index = 0; index < 4; index += 1) {
    await userEvent.keyboard("{ArrowRight}");
    await expect
      .poll(() => Number(denseReading.query()?.textContent?.split(" ")[0]))
      .toBeGreaterThan(previous);
    previous = Number(denseReading.element().textContent?.split(" ")[0]);
  }

  await router.push(`/?at=${replayAt}`);
  await expect.element(dense.getByText("数据不足")).toBeVisible();
  await expect.element(denseTooltip).not.toBeInTheDocument();
  await expect
    .element(dense.getByRole("group", { name: "图表读数" }))
    .not.toBeInTheDocument();
  await router.push(`/?at=${at}`);
  await expect
    .element(dense.getByRole("group", { name: "图表读数" }))
    .toBeVisible();
  dense.getByRole("button", { name: "密集时序读数" }).element().focus();
  await userEvent.keyboard("{Tab}{Enter}");
  await expect
    .element(denseTooltip.getByText("1 B", { exact: true }))
    .toBeVisible();
});

it("preserves canvas instance, legend toggles, and desktop zoom range across 30s background poll updates", async ({
  onTestFinished,
}) => {
  await page.viewport(1280, 900);
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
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
      if (url.pathname === "/api/alerts") {
        return Promise.resolve(
          Response.json({
            at: Number(url.searchParams.get("at")),
            alerts: [],
          } satisfies ActiveAlertsResponse),
        );
      }
      if (url.pathname === "/api/probe-results") {
        return Promise.resolve(
          Response.json({
            at: Number(url.searchParams.get("at")),
            items: [],
          } satisfies ProbeResultsCollection),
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
                  unit: lensUnits.duration,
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
                        [baseAt - 150_000, round === 1 ? 25 : 35],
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
                  unit: lensUnits.duration,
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
              },
            ],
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

  seriesFig.getByRole("group", { name: "图表读数" }).element().focus();
  await userEvent.keyboard("{Enter}");
  const zoomedReading = seriesFig
    .getByRole("tooltip")
    .getByText("25 毫秒", { exact: true });
  await expect.element(zoomedReading).toBeVisible();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(zoomedReading).toBeVisible();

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
  const refreshedTooltip = seriesFig.getByRole("tooltip");
  await expect
    .element(refreshedTooltip.getByText("35 毫秒", { exact: true }))
    .toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(refreshedTooltip).not.toBeInTheDocument();
});

it("never fabricates unallocated remainder on partial parts comparisons and keeps missing entries labeled", async ({
  onTestFinished,
}) => {
  await page.viewport(1280, 960);
  const at = Date.UTC(2025, 0, 1, 2, 0);

  const partialDonutWithTotalId =
    '["lenses/partial-donut-total.ts",null,"partial-donut-total"]';
  const partialDonutOmittedId =
    '["lenses/partial-donut-omitted.ts",null,"partial-donut-omitted"]';
  const partialDonutNoTotalId =
    '["lenses/partial-donut-nototal.ts",null,"partial-donut-nototal"]';
  const partialMultiPartsId =
    '["lenses/partial-multi-parts.ts",null,"partial-multi-parts"]';
  const completeDonutWithTotalId =
    '["lenses/complete-donut-total.ts",null,"complete-donut-total"]';

  const items: LensBlockOutcome[] = [
    {
      status: "insufficient",
      lensId: "partial-donut-total",
      blockId: partialDonutWithTotalId,
      scope: "global",
      kind: "comparison",
      title: "缺数环形配额",
      stale: false,
      partial: {
        unit: lensUnits.bytes,
        composition: "parts",
        total: 100,
        items: [{ label: "活跃", value: 40 }, { label: "缓存" }],
      },
      inputs: [],
    },
    {
      status: "insufficient",
      lensId: "partial-donut-omitted",
      blockId: partialDonutOmittedId,
      scope: "global",
      kind: "comparison",
      title: "缺数已删项配额",
      stale: false,
      partial: {
        unit: lensUnits.bytes,
        composition: "parts",
        total: 100,
        items: [{ label: "活跃", value: 40 }],
      },
      inputs: [],
    },
    {
      status: "insufficient",
      lensId: "partial-donut-nototal",
      blockId: partialDonutNoTotalId,
      scope: "global",
      kind: "comparison",
      title: "无总量缺数占比",
      stale: false,
      partial: {
        unit: lensUnits.bytes,
        composition: "parts",
        items: [{ label: "活跃", value: 40 }, { label: "缓存" }],
      },
      inputs: [],
    },
    {
      status: "insufficient",
      lensId: "partial-multi-parts",
      blockId: partialMultiPartsId,
      scope: "global",
      kind: "comparison",
      title: "多维组成缺数",
      stale: false,
      partial: {
        unit: lensUnits.bytes,
        composition: "parts",
        fields: [
          { key: "used", label: "已用" },
          { key: "reserved", label: "预留" },
        ],
        items: [
          {
            label: "sda",
            values: { used: 30, reserved: null },
            total: 100,
          },
          {
            label: "sdb",
            values: { used: 40, reserved: null },
            total: 100,
          },
        ],
      },
      inputs: [],
    },
    {
      status: "available",
      lensId: "complete-donut-total",
      blockId: completeDonutWithTotalId,
      scope: "global",
      kind: "comparison",
      title: "完整环形配额",
      block: {
        kind: "comparison",
        lensId: "complete-donut-total",
        blockId: completeDonutWithTotalId,
        title: "完整环形配额",
        unit: lensUnits.bytes,
        composition: "parts",
        total: 100,
        stale: false,
        items: [
          { label: "活跃", value: 40 },
          { label: "缓存", value: 25 },
        ],
      },
      inputs: [],
    },
  ];

  onTestFinished(() => lockSession());

  await renderSurfaceView(GlobalView, `/?at=${at}`, {
    [`/api/alerts?at=${at}`]: {
      at,
      alerts: [],
    } satisfies ActiveAlertsResponse,
    [`/api/probe-results?at=${at}&include=recent%2Cavailability`]: {
      at,
      items: [],
    } satisfies ProbeResultsCollection,
    [`/api/lens-results?scope=global&at=${at}`]: {
      at,
      scope: "global",
      versionScope: "current",
      items,
    } satisfies LensResultsCollection,
  });

  // Partial parts-donut with declared total keeps missing legend entry ("无样本") and never fabricates "未分配".
  const partialDonutFig = page.getByRole("figure", { name: "缺数环形配额" });
  await expect.element(partialDonutFig).toBeVisible();
  await expect
    .element(partialDonutFig.element().querySelector("canvas")!)
    .toBeVisible();
  expect(
    partialDonutFig.getByRole("button", { name: /未分配/u }).query(),
  ).toBeNull();
  const missingCacheBtn = partialDonutFig.getByRole("button", {
    name: /缓存/u,
  });
  await expect.element(missingCacheBtn).toBeVisible();
  await expect.element(missingCacheBtn.getByText("无样本")).toBeVisible();
  await expect
    .element(partialDonutFig.getByRole("button", { name: /活跃.*40%/u }))
    .toBeVisible();

  // Outcome status "insufficient" alone also prevents fabricating "未分配" even when missing item was omitted from items.
  const omittedFig = page.getByRole("figure", { name: "缺数已删项配额" });
  await expect.element(omittedFig).toBeVisible();
  expect(
    omittedFig.getByRole("button", { name: /未分配/u }).query(),
  ).toBeNull();

  // Partial parts-donut without total omits misleading 100% percentage on the known subset.
  const noTotalFig = page.getByRole("figure", { name: "无总量缺数占比" });
  await expect.element(noTotalFig).toBeVisible();
  await expect
    .element(noTotalFig.getByRole("button", { name: /缓存.*无样本/u }))
    .toBeVisible();
  const activeNoTotalBtn = noTotalFig.getByRole("button", { name: /活跃/u });
  await expect.element(activeNoTotalBtn).toBeVisible();
  expect(activeNoTotalBtn.element().textContent).not.toContain("100%");

  // Multi-parts partial card does not fabricate "未分配" and marks all-missing field as "无样本".
  const multiPartsFig = page.getByRole("figure", { name: "多维组成缺数" });
  await expect.element(multiPartsFig).toBeVisible();
  await expect
    .element(multiPartsFig.element().querySelector("canvas")!)
    .toBeVisible();
  expect(
    multiPartsFig.getByRole("button", { name: /未分配/u }).query(),
  ).toBeNull();
  await expect
    .element(multiPartsFig.getByRole("button", { name: /预留.*无样本/u }))
    .toBeVisible();

  // Complete parts-donut with total > sum continues rendering "未分配".
  const completeFig = page.getByRole("figure", { name: "完整环形配额" });
  await expect.element(completeFig).toBeVisible();
  await expect
    .element(completeFig.getByRole("button", { name: /未分配/u }))
    .toBeVisible();

  // Partial parts-bar (> 8 items) with missing item omits "未分配" category and labels missing row as "无样本".
  const partialBarOption = buildComparisonOption(
    {
      blockId: "partial-parts-bar",
      title: "大项缺数分配",
      unit: lensUnits.bytes,
      stale: false,
      composition: "parts",
      total: 1000,
      items: [
        ...Array.from({ length: 8 }, (_, idx) => ({
          label: `slice-${idx + 1}`,
          value: 50,
        })),
        { label: "slice-9" },
      ],
    },
    resolveChartTheme(),
    new Set(),
  ) as {
    yAxis: { data: string[] };
    series: Array<{
      label?: { formatter?: (params: { dataIndex: number }) => string };
    }>;
  };
  expect(partialBarOption.yAxis.data).toContain("slice-9");
  expect(partialBarOption.yAxis.data).not.toContain("未分配");
  const missingIdx = partialBarOption.yAxis.data.indexOf("slice-9");
  expect(
    partialBarOption.series[0]?.label?.formatter?.({ dataIndex: missingIdx }),
  ).toBe("无样本");
});

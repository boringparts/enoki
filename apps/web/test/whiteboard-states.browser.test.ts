import type {
  CheckResultsCollection,
  LensCardOutcome,
  LensResultResponse,
  LensResultsCollection,
  NodeSurface,
  SeriesSurface,
  ViewBlock,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import { lockSession } from "../src/api.ts";
import GlobalView from "../src/GlobalView.vue";
import NodeView from "../src/NodeView.vue";
import { networkSurface } from "./network-surface.ts";
import { renderSurfaceView } from "./surface-view.ts";

it("renders empty tables, true zero values, stale annotations, and insufficient partial gray overlays on GlobalView", async () => {
  await page.viewport(1280, 900);
  const start = Date.UTC(2025, 0, 1, 0, 0);
  const rxLine = {
    label: "接收",
    nodeId: "n00000001",
    metricKey: "net.lan0.rx_bytes",
    transform: "cumulative_delta" as const,
  };
  const txLine = {
    label: "发送",
    nodeId: "n00000001",
    metricKey: "net.lan0.tx_bytes",
    transform: "cumulative_delta" as const,
  };
  const partialSeriesBlockId =
    '["lenses/proxy-traffic.ts",null,"proxy-traffic"]';
  const emptySeriesBlockId = '["lenses/empty-series.ts",null,"empty-series"]';
  const zeroMeterBlock: ViewBlock = {
    kind: "meter",
    lensId: "zero-meter",
    blockId: '["lenses/zero-meter.ts",null,"zero-meter"]',
    title: "零值计量条",
    current: 0,
    max: 1000,
    ratio: 0,
    unit: "bytes",
    stale: false,
  };
  const staleStatBlock: ViewBlock = {
    kind: "stat",
    lensId: "stale-stat",
    blockId: '["lenses/stale-stat.ts",null,"stale-stat"]',
    title: "过期单值",
    value: "0",
    stale: true,
  };
  const emptyTableBlock: ViewBlock = {
    kind: "table",
    lensId: "empty-table",
    blockId: '["lenses/empty-table.ts",null,"empty-table"]',
    title: "空表记录",
    stale: false,
    columns: [
      { key: "proxy", label: "代理" },
      { key: "region", label: "地区" },
    ],
    rows: [],
  };

  const lensOutcomes: LensCardOutcome[] = [
    {
      status: "available",
      lensId: "zero-meter",
      blockId: zeroMeterBlock.blockId,
      scope: "global",
      kind: "meter",
      title: "零值计量条",
      block: zeroMeterBlock,
      inputs: [],
      presentedMetrics: [],
    },
    {
      status: "insufficient",
      lensId: "partial-meter",
      blockId: '["lenses/partial-meter.ts",null,"partial-meter"]',
      scope: "global",
      kind: "meter",
      title: "部分缺数计量条",
      stale: false,
      partial: {
        current: 512,
        max: 1024,
        ratio: 0.5,
        unit: { base: 1024, units: ["B", "KiB", "MiB", "GiB", "TiB"] },
      },
      inputs: [],
      presentedMetrics: [],
    },
    {
      status: "available",
      lensId: "stale-stat",
      blockId: staleStatBlock.blockId,
      scope: "global",
      kind: "stat",
      title: "过期单值",
      block: staleStatBlock,
      inputs: [],
      presentedMetrics: [],
    },
    {
      status: "insufficient",
      lensId: "partial-stat",
      blockId: '["lenses/partial-stat.ts",null,"partial-stat"]',
      scope: "global",
      kind: "stat",
      title: "部分缺数单值",
      stale: false,
      partial: { value: "42", subtitle: "已上报节点" },
      inputs: [],
      presentedMetrics: [],
    },
    {
      status: "insufficient",
      lensId: "proxy-traffic",
      blockId: partialSeriesBlockId,
      scope: "global",
      kind: "series",
      title: "灾备代理流量",
      stale: false,
      partial: { unit: "bytes", lines: [rxLine, txLine] },
      inputs: [],
      presentedMetrics: [],
    },
    {
      status: "insufficient",
      lensId: "empty-series",
      blockId: emptySeriesBlockId,
      scope: "global",
      kind: "series",
      title: "无样本序列",
      stale: false,
      inputs: [],
      presentedMetrics: [],
    },
    {
      status: "available",
      lensId: "empty-table",
      blockId: emptyTableBlock.blockId,
      scope: "global",
      kind: "table",
      title: "空表记录",
      block: emptyTableBlock,
      inputs: [],
      presentedMetrics: [],
    },
    {
      status: "insufficient",
      lensId: "partial-table",
      blockId: '["lenses/partial-table.ts",null,"partial-table"]',
      scope: "global",
      kind: "table",
      title: "缺数表格",
      stale: false,
      partial: {
        columns: [
          { key: "proxy", label: "代理" },
          { key: "v4", label: "IPv4" },
        ],
        rows: [{ proxy: "proxy-1", v4: "JP" }],
      },
      inputs: [],
      presentedMetrics: [],
    },
  ];

  const partialSeries: SeriesSurface = {
    kind: "series",
    lensId: "proxy-traffic",
    blockId: partialSeriesBlockId,
    title: "灾备代理流量",
    unit: "bytes",
    stale: false,
    lines: [
      {
        ...rxLine,
        points: [
          [start, 100],
          [start + 60_000, 200],
        ],
      },
      { ...txLine, points: [] },
    ],
  };

  await renderSurfaceView(GlobalView, `/?at=${start + 60_000}`, {
    [`/api/check-results?at=${start + 60_000}&include=recent%2Cuptime`]: {
      at: start + 60_000,
      items: [],
    } satisfies CheckResultsCollection,
    [`/api/lens-results?scope=global&at=${start + 60_000}&include=series%2Cfallback`]:
      {
        at: start + 60_000,
        scope: "global",
        versionScope: "current",
        items: lensOutcomes,
        series: [partialSeries],
        fallbackMetrics: [],
      } satisfies LensResultsCollection,
  });

  // Real zero values and stale badge render visibly.
  await expect.element(page.getByText("0 B / 1,000 B")).toBeVisible();
  await expect.element(page.getByText("过期单值")).toBeVisible();
  const staleBadge = page.getByText("数据过期");
  await expect.element(staleBadge).toBeVisible();
  expect(staleBadge.element().getBoundingClientRect().width).toBeGreaterThan(
    10,
  );
  await expect.element(page.getByText("0", { exact: true })).toBeVisible();

  // Partial values render alongside static "数据不足" gray overlays.
  await expect.element(page.getByText(/1 KiB/u)).toBeVisible();
  await expect.element(page.getByText("42", { exact: true })).toBeVisible();
  await expect
    .element(page.getByText("proxy-1", { exact: true }))
    .toBeVisible();

  // Empty table preserves headers and shows "暂无记录".
  const emptyTable = page.getByRole("table", { name: /空表记录/u });
  await expect.element(emptyTable).toBeVisible();
  await expect
    .element(emptyTable.getByRole("columnheader", { name: "代理" }))
    .toBeVisible();
  await expect.element(emptyTable.getByText("暂无记录")).toBeVisible();

  // Both partial series (with canvas for existing line) and empty series keep their figure and show "数据不足".
  const partialFigure = page.getByRole("figure", { name: "灾备代理流量" });
  await expect.element(partialFigure).toBeVisible();
  const partialCanvas = partialFigure.element().querySelector("canvas");
  expect(partialCanvas).not.toBeNull();
  await expect.element(partialCanvas!).toBeVisible();
  await expect.element(partialFigure.getByText("数据不足")).toBeVisible();

  const emptyFigure = page.getByRole("figure", { name: "无样本序列" });
  await expect.element(emptyFigure).toBeVisible();
  await expect.element(emptyFigure.getByText("数据不足")).toBeVisible();

  // Insufficient overlays must be static (no skeleton pulse animation).
  for (const label of page.getByText("数据不足").elements()) {
    expect(label.closest("[class*='animate-']")).toBeNull();
  }
});

it("keeps sibling blocks visible when one card fails and recovers the failed card in place on local retry", async () => {
  await page.viewport(1280, 900);
  const topology = networkSurface();
  const baseNode = topology.nodes[0]!;
  const failingBlockId = '["lenses/broken-stat.ts","north-0","broken-stat"]';
  const healthyBlock: ViewBlock = {
    kind: "stat",
    lensId: "healthy-stat",
    blockId: '["lenses/healthy-stat.ts","north-0","healthy-stat"]',
    title: "正常指标",
    value: "99",
    stale: false,
  };
  const node: NodeSurface = {
    ...baseNode,
    blocks: [healthyBlock],
    lensOutcomes: [
      {
        status: "available",
        lensId: "healthy-stat",
        blockId: healthyBlock.blockId,
        scope: "node",
        nodeId: baseNode.nodeId,
        kind: "stat",
        title: "正常指标",
        block: healthyBlock,
        inputs: [],
        presentedMetrics: [],
      },
      {
        status: "failed",
        lensId: "broken-stat",
        blockId: failingBlockId,
        scope: "node",
        nodeId: baseNode.nodeId,
        kind: "stat",
        title: "故障卡片",
        errorCode: "lens_evaluation_failed",
        error: "Internal calculation failure",
      },
    ],
    checks: [],
  };

  const singlePath = `/api/lenses/broken-stat/result?at=1000&node=${encodeURIComponent(baseNode.nodeId)}`;
  const recovered: LensResultResponse = {
    at: 1000,
    versionScope: "current",
    item: {
      status: "available",
      lensId: "broken-stat",
      blockId: failingBlockId,
      scope: "node",
      nodeId: baseNode.nodeId,
      kind: "stat",
      title: "故障卡片",
      block: {
        kind: "stat",
        lensId: "broken-stat",
        blockId: failingBlockId,
        title: "故障卡片",
        value: "128",
        stale: false,
      },
      inputs: [],
      presentedMetrics: [],
    },
  };
  const responses: Record<string, unknown> = {
    [`/api${baseNode.href}?at=1000`]: node,
  };
  await renderSurfaceView(
    () => h(NodeView, { nodeId: baseNode.nodeId }),
    `${baseNode.href}?at=1000`,
    responses,
  );

  // Sibling card renders normally while failed card displays error + local retry in place.
  await expect.element(page.getByText("正常指标")).toBeVisible();
  await expect.element(page.getByText("99", { exact: true })).toBeVisible();
  const failedCard = page.getByRole("listitem").filter({ hasText: "故障卡片" });
  expect(failedCard.element().getAttribute("data-block-id")).toBe(
    failingBlockId,
  );
  const retry = failedCard.getByRole("button", { name: "重试" });
  await expect.element(retry).toBeVisible();

  // First retry fails (404 stubbed) -> stays failed with retry available; sibling remains visible.
  await retry.click();
  await expect.element(retry).toBeVisible();
  await expect.element(page.getByText("99", { exact: true })).toBeVisible();

  // Fix single-card response and retry -> recovers in the exact same blockId position.
  responses[singlePath] = recovered;
  await retry.click();
  await expect
    .element(failedCard.getByText("128", { exact: true }))
    .toBeVisible();
  expect(failedCard.element().getAttribute("data-block-id")).toBe(
    failingBlockId,
  );
  await expect.element(page.getByText("99", { exact: true })).toBeVisible();
});

it("recovers a failed global series card with include=series while keeping other global cards visible", async () => {
  await page.viewport(1280, 900);
  const start = Date.UTC(2025, 0, 1, 0, 0);
  const chartBlockId = '["lenses/proxy-traffic.ts",null,"proxy-traffic"]';
  const statBlock: ViewBlock = {
    kind: "stat",
    lensId: "relay-certificate",
    blockId: '["lenses/relay-certificate.ts",null,"certificate-days"]',
    title: "中继证书剩余天数",
    value: "42",
    stale: false,
  };
  const lensCollection: LensResultsCollection = {
    at: start + 60_000,
    scope: "global",
    versionScope: "current",
    items: [
      {
        status: "available",
        lensId: "relay-certificate",
        blockId: statBlock.blockId,
        scope: "global",
        kind: "stat",
        title: "中继证书剩余天数",
        block: statBlock,
        inputs: [],
        presentedMetrics: [],
      },
      {
        status: "failed",
        lensId: "proxy-traffic",
        blockId: chartBlockId,
        scope: "global",
        kind: "series",
        title: "灾备代理流量",
        errorCode: "lens_evaluation_failed",
        error: "Series projection crashed",
      },
    ],
    series: [],
    fallbackMetrics: [],
  };
  const rxLine = {
    label: "接收",
    nodeId: "n00000002",
    metricKey: "net.lan0.rx_bytes",
    transform: "cumulative_delta" as const,
  };
  const txLine = {
    label: "发送",
    nodeId: "n00000002",
    metricKey: "net.lan0.tx_bytes",
    transform: "cumulative_delta" as const,
  };
  const recoveredSeries: SeriesSurface = {
    kind: "series",
    lensId: "proxy-traffic",
    blockId: chartBlockId,
    title: "灾备代理流量",
    unit: "bytes",
    stale: false,
    lines: [
      {
        ...rxLine,
        points: [
          [start, 100],
          [start + 60_000, 220],
        ],
      },
      {
        ...txLine,
        points: [
          [start, 50],
          [start + 60_000, 120],
        ],
      },
    ],
  };
  const recovered: LensResultResponse = {
    at: start + 60_000,
    versionScope: "current",
    item: {
      status: "available",
      lensId: "proxy-traffic",
      blockId: chartBlockId,
      scope: "global",
      kind: "series",
      title: "灾备代理流量",
      block: {
        kind: "series",
        lensId: "proxy-traffic",
        blockId: chartBlockId,
        title: "灾备代理流量",
        unit: "bytes",
        stale: false,
        lines: [rxLine, txLine],
      },
      inputs: [],
      presentedMetrics: [
        { nodeId: "n00000002", key: "net.lan0.rx_bytes" },
        { nodeId: "n00000002", key: "net.lan0.tx_bytes" },
      ],
    },
    series: recoveredSeries,
  };

  const retryPath = `/api/lenses/proxy-traffic/result?at=${start + 60_000}&include=series`;
  const responses: Record<string, unknown> = {
    [`/api/check-results?at=${start + 60_000}&include=recent%2Cuptime`]: {
      at: start + 60_000,
      items: [],
    } satisfies CheckResultsCollection,
    [`/api/lens-results?scope=global&at=${start + 60_000}&include=series%2Cfallback`]:
      lensCollection,
    [retryPath]: recovered,
  };
  await renderSurfaceView(GlobalView, `/?at=${start + 60_000}`, responses);

  await expect.element(page.getByText("中继证书剩余天数")).toBeVisible();
  await expect.element(page.getByText("42", { exact: true })).toBeVisible();
  const chartFigure = page.getByRole("figure", { name: "灾备代理流量" });
  await expect
    .poll(() => chartFigure.element().getAttribute("data-block-id"))
    .toBe(chartBlockId);
  await chartFigure.getByRole("button", { name: "重试" }).click();
  await expect
    .element(chartFigure.element().querySelector("canvas")!)
    .toBeVisible();
  await expect
    .element(chartFigure.getByText("接收", { exact: true }))
    .toBeVisible();
  await expect
    .element(chartFigure.getByText("发送", { exact: true }))
    .toBeVisible();
});

it("passes live observationAt on series retry, keeps retry when series payload is omitted, and hides deduplicated fallbackMetrics on recovery", async ({
  onTestFinished,
}) => {
  await page.viewport(1280, 900);
  const liveAt = Date.UTC(2025, 0, 1, 2, 0);
  const serverAt = liveAt - 7_000;
  vi.setSystemTime(liveAt);
  const chartBlockId = '["lenses/proxy-traffic.ts",null,"proxy-traffic"]';
  const rxLine = {
    label: "接收",
    nodeId: "n00000002",
    metricKey: "net.lan0.rx_bytes",
    transform: "cumulative_delta" as const,
  };
  const chartBlock: ViewBlock = {
    kind: "series",
    lensId: "proxy-traffic",
    blockId: chartBlockId,
    title: "灾备代理流量",
    unit: "bytes",
    stale: false,
    lines: [rxLine],
  };
  const recoveredSeries: SeriesSurface = {
    ...chartBlock,
    lines: [
      {
        ...rxLine,
        points: [
          [serverAt - 60_000, 100],
          [serverAt, 260],
        ],
      },
    ],
  };
  const resultSearchParams: string[] = [];
  let retryCount = 0;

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
            at: serverAt,
            items: [],
          } satisfies CheckResultsCollection),
        );
      }
      if (url.pathname === "/api/lens-results") {
        return Promise.resolve(
          Response.json({
            at: serverAt,
            scope: "global",
            versionScope: "current",
            items: [
              {
                status: "failed",
                lensId: "proxy-traffic",
                blockId: chartBlockId,
                scope: "global",
                kind: "series",
                title: "灾备代理流量",
                errorCode: "lens_evaluation_failed",
                error: "timeout",
              },
            ],
            series: [],
            fallbackMetrics: [
              {
                groupId: "fallback-n2",
                title: "n00000002 · net",
                series: [
                  {
                    kind: "series",
                    blockId: "fallback:rx",
                    title: "net.lan0.rx_bytes",
                    unit: "bytes",
                    stale: false,
                    lines: [
                      {
                        ...rxLine,
                        points: [
                          [serverAt - 60_000, 100],
                          [serverAt, 260],
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          } satisfies LensResultsCollection),
        );
      }
      if (url.pathname === "/api/lenses/proxy-traffic/result") {
        retryCount += 1;
        resultSearchParams.push(url.search);
        if (retryCount === 1) {
          // F9 anti-example: response omitted `series` even though include=series was requested.
          return Promise.resolve(
            Response.json({
              at: serverAt,
              versionScope: "current",
              item: {
                status: "available",
                lensId: "proxy-traffic",
                blockId: chartBlockId,
                scope: "global",
                kind: "series",
                title: "灾备代理流量",
                block: chartBlock,
                inputs: [],
                presentedMetrics: [
                  { nodeId: "n00000002", key: "net.lan0.rx_bytes" },
                ],
              },
            } satisfies LensResultResponse),
          );
        }
        return Promise.resolve(
          Response.json({
            at: serverAt,
            versionScope: "current",
            item: {
              status: "available",
              lensId: "proxy-traffic",
              blockId: chartBlockId,
              scope: "global",
              kind: "series",
              title: "灾备代理流量",
              block: chartBlock,
              inputs: [],
              presentedMetrics: [
                { nodeId: "n00000002", key: "net.lan0.rx_bytes" },
              ],
            },
            series: recoveredSeries,
          } satisfies LensResultResponse),
        );
      }
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    transport.mockRestore();
    lockSession();
    vi.useRealTimers();
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: GlobalView }],
  });
  await router.push("/");
  await render(GlobalView, { global: { plugins: [router] } });

  const chartFigure = page.getByRole("figure", { name: "灾备代理流量" });
  await expect.element(chartFigure).toBeVisible();
  await expect.element(page.getByText("n00000002 · net")).toBeVisible();

  await chartFigure.getByRole("button", { name: "重试" }).click();
  expect(resultSearchParams[0]).toBe(`?at=${serverAt}&include=series`);
  // Missing `series` field must throw in readLensResult and keep retry button active.
  await expect
    .element(chartFigure.getByRole("button", { name: "重试" }))
    .toBeVisible();

  await chartFigure.getByRole("button", { name: "重试" }).click();
  await expect
    .element(chartFigure.element().querySelector("canvas")!)
    .toBeVisible();
  await expect
    .element(page.getByText("n00000002 · net"))
    .not.toBeInTheDocument();
});

import {
  lensUnits,
  type ActiveAlertsResponse,
  type LensResultsCollection,
  type ProbeResultsCollection,
  type ViewBlock,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page, userEvent } from "vitest/browser";

import ComparisonBlock from "../src/blocks/ComparisonBlock.vue";
import GlobalView from "../src/views/GlobalView.vue";
import { overrideBrowserTimeZone, renderSurfaceView } from "./surface-view.ts";

import "../src/style.css";

it("draws compact comparison ticks and hovers the full countdown at the selected observation time", async ({
  onTestFinished,
}) => {
  await overrideBrowserTimeZone("Asia/Shanghai");
  await page.viewport(960, 640);
  const drawText = vi.spyOn(CanvasRenderingContext2D.prototype, "fillText");
  onTestFinished(() => drawText.mockRestore());
  const at = 600_000;
  const block: Extract<ViewBlock, { kind: "comparison" }> = {
    kind: "comparison",
    blockId: "compare-deadlines",
    title: "续期顺序",
    unit: lensUnits.countdown,
    stale: false,
    items: [
      { label: "网关", value: 1_800_000 },
      { label: "中继", value: 12_600_000 },
      { label: "代理", value: 6_000_000 },
    ],
  };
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
          status: "available",
          lensId: "compare-deadlines",
          blockId: block.blockId,
          scope: "global",
          kind: "comparison",
          title: block.title,
          block,
          inputs: [],
        },
      ],
    } satisfies LensResultsCollection,
  });
  const region = page.getByRole("region", { name: block.title });
  await expect.element(region).toBeVisible();
  const canvas = region.element().querySelector("canvas")!;
  const context = canvas.getContext("2d");
  await expect
    .poll(() =>
      drawText.mock.calls.some(
        ([label], index) =>
          drawText.mock.contexts[index] === context &&
          /^剩余 \d+\.\d+ 小时$/u.test(label),
      ),
    )
    .toBe(true);

  const rect = canvas.getBoundingClientRect();
  await page.elementLocator(canvas).hover({
    position: {
      x: Math.round(rect.width * 0.5),
      y: Math.round(rect.height * 0.22),
    },
  });
  await expect
    .element(region.getByText("剩余 3 小时 20 分钟", { exact: true }))
    .toHaveAttribute("title", "1970-01-01 11:30:00");
});

it("renders every semantic unit in scalar cards and chart hover details", async () => {
  await overrideBrowserTimeZone("Asia/Shanghai");
  await page.viewport(960, 640);
  const at = Date.UTC(2025, 0, 1, 12);
  const readings = [
    ["bytes", lensUnits.bytes, 1536, "1.5 KiB"],
    ["byte rate", lensUnits.bytesPerSec, 2048, "2 KiB/s"],
    ["bit rate", lensUnits.bitsPerSec, 2_500_000, "2.5 Mbit/s"],
    ["duration", lensUnits.duration, 12_000_000, "3 小时 20 分钟"],
    ["timestamp", lensUnits.timestamp, at, "2025年1月1日 20:00"],
    ["countdown", lensUnits.countdown, at + 12_000_000, "剩余 3 小时 20 分钟"],
    ["percentage", lensUnits.percent, 12.5, "12.5%"],
    ["temperature", lensUnits.celsius, 23.5, "23.5 °C"],
    ["power", lensUnits.watts, 1250, "1.25 kW"],
    ["voltage", lensUnits.volts, 12, "12 V"],
    ["custom", lensUnits.custom({ suffix: "req/s" }), 123.456, "123.46 req/s"],
    ["unitless", undefined, 12.345, "12.35"],
  ] as const;
  const blocks = readings.flatMap<ViewBlock>(([name, unit, value]) => [
    {
      blockId: `stat-${name}`,
      title: `Stat ${name}`,
      kind: "stat",
      unit,
      value,
      stale: false,
    },
    {
      blockId: `comparison-${name}`,
      title: `Comparison ${name}`,
      kind: "comparison",
      unit,
      items: [{ label: "样本", value }],
      stale: false,
    },
  ]);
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
      items: blocks.map((block) => ({
        status: "available",
        lensId: block.blockId,
        blockId: block.blockId,
        scope: "global",
        kind: block.kind,
        title: block.title,
        block,
        inputs: [],
      })),
    } satisfies LensResultsCollection,
  });

  for (const [name, , , expected] of readings) {
    const button = page.getByRole("button", {
      name: `Stat ${name}`,
      exact: true,
    });
    await expect.element(button).toBeVisible();
    const card = button.element().closest("li")!;
    await expect
      .element(page.elementLocator(card).getByText(expected, { exact: true }))
      .toBeVisible();
  }
  for (const [name, , , expected] of readings) {
    const region = page.getByRole("region", {
      name: `Comparison ${name}`,
      exact: true,
    });
    region.element().scrollIntoView({ block: "center" });
    const canvas = region.element().querySelector("canvas")!;
    await expect.element(canvas).toBeVisible();
    const rect = canvas.getBoundingClientRect();
    await page.elementLocator(canvas).hover({
      position: {
        x: Math.round(rect.width * 0.5),
        y: Math.round(rect.height * 0.45),
      },
    });
    await expect
      .element(region.getByText(expected, { exact: true }))
      .toBeVisible();
  }
});

it("renders single-metric independent ranking bars with UnitFormat and bounded tooltip", async () => {
  await page.viewport(960, 640);
  const block: Extract<ViewBlock, { kind: "comparison" }> = {
    kind: "comparison",
    blockId: "cmp-rank",
    title: "节点延迟排行",
    unit: lensUnits.duration,
    composition: "independent",
    stale: false,
    items: [
      { label: "nas-01", value: 12 },
      { label: "proxy-jp", value: 84 },
      { label: "router", value: 26 },
    ],
  };

  await render(ComparisonBlock, { props: { block } });
  const region = page.getByRole("region", { name: "节点延迟排行" });
  const canvas = region.element().querySelector("canvas")!;
  await expect.element(canvas).toBeVisible();

  // Hover top bar row (highest value after ranking sort: proxy-jp = 84 毫秒).
  const rect = canvas.getBoundingClientRect();
  await page.elementLocator(canvas).hover({
    position: {
      x: Math.round(rect.width * 0.5),
      y: Math.round(rect.height * 0.22),
    },
  });
  await expect
    .element(region.getByText("proxy-jp", { exact: true }))
    .toBeVisible();
  await expect
    .element(region.getByText("84 毫秒", { exact: true }))
    .toBeVisible();

  const tooltip = region
    .element()
    .querySelector<HTMLElement>("[data-chart-tooltip]");
  expect(tooltip).not.toBeNull();
  const hostRect = region.element().getBoundingClientRect();
  const tipRect = tooltip!.getBoundingClientRect();
  expect(tipRect.left).toBeGreaterThanOrEqual(hostRect.left - 1);
  expect(tipRect.right).toBeLessThanOrEqual(hostRect.right + 1);
});

it("renders single-metric parts <= 8 as donut with unallocated remainder and degrades > 8 items to bar with percentages", async () => {
  await page.viewport(960, 640);
  const donutBlock: Extract<ViewBlock, { kind: "comparison" }> = {
    kind: "comparison",
    blockId: "cmp-donut",
    title: "磁盘分区占比",
    unit: lensUnits.bytes,
    composition: "parts",
    total: 1024 * 1024 * 1024 * 100, // 100 GiB
    stale: false,
    items: [
      { label: "系统", value: 1024 * 1024 * 1024 * 25 },
      { label: "容器镜像", value: 1024 * 1024 * 1024 * 45 },
    ],
  };

  const view = await render(ComparisonBlock, { props: { block: donutBlock } });
  const region = page.getByRole("region", { name: "磁盘分区占比" });
  const canvas = region.element().querySelector("canvas")!;
  await expect.element(canvas).toBeVisible();

  // Unallocated remainder (100 - 25 - 45 = 30 GiB) appears in accessible HTML legend.
  const unallocatedBtn = region.getByRole("button", { name: /未分配/u });
  await expect.element(unallocatedBtn).toBeVisible();
  await expect.element(region.getByText(/30 GiB/u)).toBeVisible();
  await expect.element(region.getByText(/30%/u)).toBeVisible();

  // Toggling a donut slice hides it on canvas without destroying canvas.
  const beforeToggle = canvas.toDataURL();
  await unallocatedBtn.click();
  await expect
    .poll(() => unallocatedBtn.element().getAttribute("aria-pressed"))
    .toBe("false");
  await expect.poll(() => canvas.toDataURL() !== beforeToggle).toBe(true);

  // > 8 items degrades automatically to horizontal bar chart with percentages (no donut legend).
  const manyItems = Array.from({ length: 10 }, (_, idx) => ({
    label: `svc-${idx + 1}`,
    value: (idx + 1) * 10,
  }));
  await view.rerender({
    block: {
      kind: "comparison",
      blockId: "cmp-many",
      title: "十服务占比",
      unit: lensUnits.custom({ suffix: "MB" }),
      composition: "parts",
      stale: false,
      items: manyItems,
    },
  });
  const manyRegion = page.getByRole("region", { name: "十服务占比" });
  await expect
    .element(manyRegion.element().querySelector("canvas")!)
    .toBeVisible();
  expect(manyRegion.element().getAttribute("data-comparison-mode")).toBe(
    "parts-bar",
  );
  // Hover top item (svc-10 = 100 / 550 = 18.18%) to confirm percentage in tooltip.
  const manyCanvas = manyRegion.element().querySelector("canvas")!;
  const manyRect = manyCanvas.getBoundingClientRect();
  await page.elementLocator(manyCanvas).hover({
    position: {
      x: Math.round(manyRect.width * 0.5),
      y: Math.round(manyRect.height * 0.14),
    },
  });
  await expect.element(manyRegion.getByText(/18\.18%/u)).toBeVisible();
});

it("toggles comparison fields as a multi-select group and keeps hidden choices across refreshes", async () => {
  await page.viewport(960, 640);
  const block: Extract<ViewBlock, { kind: "comparison" }> = {
    kind: "comparison",
    blockId: "cmp-legend-refresh",
    title: "对比刷新",
    unit: lensUnits.bitsPerSec,
    composition: "independent",
    stale: false,
    fields: [
      { key: "rx", label: "接收", direction: "in" },
      { key: "tx", label: "发送", direction: "out" },
    ],
    items: [{ label: "eth0", values: { rx: 40_000_000, tx: 15_000_000 } }],
  };
  const view = await render(ComparisonBlock, { props: { block } });
  const region = page.getByRole("region", { name: block.title });
  const legend = region.getByRole("group", { name: "对比图例" });
  const rx = legend.getByRole("button", { name: "接收" });
  const tx = legend.getByRole("button", { name: "发送" });
  await expect.element(rx).toHaveAttribute("aria-pressed", "true");
  legend.element().focus();
  expect(document.activeElement).toBe(rx.element());
  await userEvent.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(tx.element());
  await userEvent.keyboard(" ");
  await expect.element(tx).toHaveAttribute("aria-pressed", "false");

  await view.rerender({
    block: {
      ...block,
      stale: true,
      items: [{ label: "eth0", values: { rx: 20_000_000, tx: 5_000_000 } }],
    },
  });
  await expect.element(rx).toHaveAttribute("aria-pressed", "true");
  await expect.element(tx).toHaveAttribute("aria-pressed", "false");
});

it("renders multi-metric grouped, bidirectional symmetric, stacked parts, stale grayscale, and empty record state", async () => {
  await page.viewport(960, 640);
  const groupedBlock: Extract<ViewBlock, { kind: "comparison" }> = {
    kind: "comparison",
    blockId: "cmp-bidi",
    title: "网卡收发对比",
    unit: lensUnits.bitsPerSec,
    composition: "independent",
    stale: false,
    fields: [
      { key: "rx", label: "接收", direction: "in" },
      { key: "tx", label: "发送", direction: "out" },
    ],
    items: [
      { label: "eth0", values: { rx: 40_000_000, tx: 15_000_000 } },
      { label: "wg0", values: { rx: 12_000_000, tx: 8_000_000 } },
    ],
  };

  const view = await render(ComparisonBlock, {
    props: { block: groupedBlock },
  });
  const region = page.getByRole("region", { name: "网卡收发对比" });
  const canvas = region.element().querySelector("canvas")!;
  await expect.element(canvas).toBeVisible();

  // Symmetric bidirectional bars draw chromatic pixels on both left (out) and right (in) of midline.
  const ctx = canvas.getContext("2d")!;
  const midX = Math.floor(canvas.width * 0.5);
  const hasChromaticInColumns = (x0: number, x1: number): boolean => {
    const data = ctx.getImageData(x0, 0, x1 - x0, canvas.height).data;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i]!;
      const g = data[i + 1]!;
      const b = data[i + 2]!;
      if (data[i + 3]! > 80 && Math.max(r, g, b) - Math.min(r, g, b) > 25) {
        count += 1;
      }
    }
    return count > 20;
  };
  await expect.poll(() => hasChromaticInColumns(10, midX)).toBe(true);
  await expect
    .poll(() => hasChromaticInColumns(midX, canvas.width - 10))
    .toBe(true);

  // Hover row 0 (eth0) and confirm non-negative physical readings in tooltip.
  const rect = canvas.getBoundingClientRect();
  await page.elementLocator(canvas).hover({
    position: {
      x: Math.round(rect.width * 0.55),
      y: Math.round(rect.height * 0.3),
    },
  });
  await expect
    .element(region.getByText("40 Mbit/s", { exact: true }))
    .toBeVisible();
  await expect
    .element(region.getByText("15 Mbit/s", { exact: true }))
    .toBeVisible();
  expect(
    region.element().querySelector("[data-chart-tooltip]")?.textContent,
  ).not.toContain("-15");

  // Multi-metric parts stacked bar + stale grayscale swatch check.
  await view.rerender({
    block: {
      kind: "comparison",
      blockId: "cmp-stacked",
      title: "内存构成对比",
      unit: lensUnits.bytes,
      composition: "parts",
      stale: true,
      fields: [
        { key: "active", label: "活跃" },
        { key: "cache", label: "缓存" },
      ],
      items: [
        {
          label: "nas-01",
          values: {
            active: 4 * 1024 * 1024 * 1024,
            cache: 2 * 1024 * 1024 * 1024,
          },
          total: 8 * 1024 * 1024 * 1024,
        },
      ],
    },
  });
  const stackedRegion = page.getByRole("region", { name: "内存构成对比" });
  await expect
    .element(stackedRegion.getByRole("button", { name: "活跃" }))
    .toBeVisible();
  const swatch = stackedRegion
    .element()
    .querySelector<HTMLElement>("[data-legend-swatch]")!;
  const rgbMatch = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/u.exec(
    getComputedStyle(swatch).backgroundColor,
  );
  expect(rgbMatch).not.toBeNull();
  const channels = rgbMatch!.slice(1).map(Number);
  expect(Math.max(...channels) - Math.min(...channels)).toBeLessThanOrEqual(24);

  // Legitimate empty comparison renders "暂无记录" without canvas.
  await view.rerender({
    block: {
      kind: "comparison",
      blockId: "cmp-empty",
      title: "空对比",
      unit: lensUnits.duration,
      composition: "independent",
      stale: false,
      items: [],
    },
  });
  const emptyRegion = page.getByRole("region", { name: "空对比" });
  await expect.element(emptyRegion.getByText("暂无记录")).toBeVisible();
  expect(emptyRegion.element().querySelector("canvas")).toBeNull();
});

import {
  lensUnits,
  type ActiveAlertsResponse,
  type LensResultsCollection,
  type ProbeResultsCollection,
  type SeriesSurface,
  type ViewBlock,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page, userEvent } from "vitest/browser";

import SeriesBlock from "../src/blocks/SeriesBlock.vue";
import GlobalView from "../src/views/GlobalView.vue";
import { overrideBrowserTimeZone, renderSurfaceView } from "./surface-view.ts";

import "../src/style.css";

function pointerPositionForTimestamp(
  canvas: HTMLCanvasElement,
  targetTs: number,
  minTs: number,
  maxTs: number,
): { x: number; y: number } {
  const rect = canvas.getBoundingClientRect();
  // Keep vertical coordinate centered in the grid and estimate horizontal grid margins.
  const leftPad = Math.min(72, Math.max(44, rect.width * 0.1));
  const rightPad = 16;
  const ratio = (targetTs - minTs) / Math.max(1, maxTs - minTs);
  const x = leftPad + ratio * Math.max(1, rect.width - leftPad - rightPad);
  return { x: Math.round(x), y: Math.round(rect.height * 0.45) };
}

it("draws compact countdown ticks and a single numeric limit, and hovers the detailed countdown", async ({
  onTestFinished,
}) => {
  await overrideBrowserTimeZone("Asia/Shanghai");
  await page.viewport(960, 640);
  const drawText = vi.spyOn(CanvasRenderingContext2D.prototype, "fillText");
  onTestFinished(() => drawText.mockRestore());
  const at = 600_000;
  const block: SeriesSurface = {
    kind: "series",
    blockId: "renewal-deadlines",
    title: "续期时刻",
    unit: lensUnits.countdown,
    capacity: 16_800_000,
    stale: false,
    from: 0,
    to: at,
    lines: [
      {
        label: "期限",
        nodeId: "n1",
        metricKey: "deadline",
        points: [
          [0, 1_800_000],
          [300_000, 12_600_000],
          [at, 6_000_000],
        ],
      },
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
          lensId: "renewal-deadlines",
          blockId: block.blockId,
          scope: "global",
          kind: "series",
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
  const drawnText = () =>
    drawText.mock.calls
      .filter((_call, index) => drawText.mock.contexts[index] === context)
      .map(([label]) => label);
  await expect.poll(drawnText).toContain("剩余 1.5 小时");
  expect(drawnText()).toContain("剩余 4 小时 30 分钟");
  expect(drawnText()).not.toContain("剩余 1 小时 30 分钟");

  await page.elementLocator(canvas).hover({
    position: pointerPositionForTimestamp(canvas, 300_000, 0, at),
  });
  await expect
    .element(region.getByText("剩余 3 小时 20 分钟", { exact: true }))
    .toHaveAttribute("title", "1970-01-01 11:30:00");
  await expect
    .element(region.getByText("1970-01-01 11:30:00", { exact: true }))
    .toBeVisible();
});

it("renders ECharts canvas with @theme palette, accessible HTML legend toggles, and bounded local-time tooltip across gaps", async () => {
  await overrideBrowserTimeZone("Asia/Shanghai");
  await page.viewport(960, 640);
  const start = Date.UTC(2025, 0, 1, 23, 59);
  const end = start + 120_000;
  const block: SeriesSurface = {
    kind: "series",
    blockId: "gateway-latency",
    title: "网关延迟",
    unit: lensUnits.duration,
    stale: false,
    from: start,
    to: end,
    lines: [
      {
        label: "主网关",
        nodeId: "primary",
        metricKey: "net.latency",
        points: [
          [start, 12],
          [start + 60_000, 24],
          [end, 70],
        ],
      },
      {
        label: "备用网关",
        nodeId: "standby",
        metricKey: "net.latency",
        points: [
          [start, 70],
          [start + 30_000, 45],
          [start + 60_000, null],
          [end, 12],
        ],
      },
    ],
  };

  await render(SeriesBlock, { props: { block } });

  const region = page.getByRole("region", { name: "网关延迟" });
  const canvas = region.element().querySelector("canvas")!;
  await expect.element(canvas).toBeVisible();

  // Legend buttons carry aria-pressed and toggle series visibility on canvas without destroying it.
  const primaryButton = region.getByRole("button", { name: /主网关/u });
  const standbyButton = region.getByRole("button", { name: /备用网关/u });
  expect(primaryButton.element().getAttribute("aria-pressed")).toBe("true");
  expect(standbyButton.element().getAttribute("aria-pressed")).toBe("true");

  const initialPixels = canvas.toDataURL();
  for (const button of [primaryButton, standbyButton]) {
    await button.click();
    await expect
      .poll(() => button.element().getAttribute("aria-pressed"))
      .toBe("false");
    await expect
      .poll(() => canvas.toDataURL() !== initialPixels, {
        message: "Hiding a series should update the ECharts canvas",
      })
      .toBe(true);
    await button.click();
    await expect
      .poll(() => button.element().getAttribute("aria-pressed"))
      .toBe("true");
    await expect
      .poll(() => canvas.toDataURL() === initialPixels, {
        message: "Restoring a series should redraw identically",
      })
      .toBe(true);
  }

  // Hovering the middle timestamp shows local time without UTC suffix, primary value, and "—" for the standby gap.
  const canvasLocator = page.elementLocator(canvas);
  const midPos = pointerPositionForTimestamp(
    canvas,
    start + 60_000,
    start,
    end,
  );
  await canvasLocator.hover({ position: midPos });
  await expect
    .element(region.getByText("2025-01-02 08:00:00", { exact: true }))
    .toBeVisible();
  expect(
    region.element().querySelector("[data-chart-tooltip]")?.textContent,
  ).not.toContain("UTC");
  await expect
    .element(region.getByText("24 毫秒", { exact: true }))
    .toBeVisible();
  await expect.element(region.getByText("—", { exact: true })).toBeVisible();

  // Hovering near the end stays bounded inside the chart host container.
  const endPos = pointerPositionForTimestamp(canvas, end - 5_000, start, end);
  await canvasLocator.hover({ position: endPos });
  const tooltip = region
    .element()
    .querySelector<HTMLElement>("[data-chart-tooltip]");
  expect(tooltip).not.toBeNull();
  const hostRect = region.element().getBoundingClientRect();
  const tipRect = tooltip!.getBoundingClientRect();
  expect(tipRect.left).toBeGreaterThanOrEqual(hostRect.left - 1);
  expect(tipRect.right).toBeLessThanOrEqual(hostRect.right + 1);
  expect(getComputedStyle(tooltip!).color).toBe("rgb(23, 23, 23)");

  // Dynamic @theme token update on :root propagates to ECharts canvas and tooltip.
  const beforeThemeChange = canvas.toDataURL();
  document.documentElement.style.setProperty("--color-line", "#3b82f6");
  document.documentElement.style.setProperty("--color-ink", "#1e3a8a");
  try {
    await expect
      .poll(() => canvas.toDataURL() !== beforeThemeChange)
      .toBe(true);
    await canvasLocator.hover({ position: midPos });
    await expect
      .poll(() => {
        const tip = region
          .element()
          .querySelector<HTMLElement>("[data-chart-tooltip]");
        return tip ? getComputedStyle(tip).color : "";
      })
      .toBe("rgb(30, 58, 138)");
  } finally {
    document.documentElement.style.removeProperty("--color-line");
    document.documentElement.style.removeProperty("--color-ink");
  }
});

it("toggles series visibility as a multi-select group, moves focus with arrow keys, and keeps hidden choices across refreshes", async () => {
  await page.viewport(960, 640);
  const start = Date.UTC(2025, 0, 1, 0, 0);
  const block: SeriesSurface = {
    kind: "series",
    blockId: "legend-refresh",
    title: "图例刷新",
    unit: lensUnits.bytes,
    stale: false,
    from: start,
    to: start + 60_000,
    lines: [
      {
        label: "主链路",
        nodeId: "n1",
        metricKey: "net.primary",
        points: [
          [start, 10],
          [start + 60_000, 20],
        ],
      },
      {
        label: "备链路",
        nodeId: "n1",
        metricKey: "net.backup",
        points: [
          [start, 8],
          [start + 60_000, 16],
        ],
      },
    ],
  };
  const view = await render(SeriesBlock, { props: { block } });
  const region = page.getByRole("region", { name: block.title });
  const legend = region.getByRole("group", { name: "序列图例" });
  const primary = legend.getByRole("button", { name: /主链路/u });
  const backup = legend.getByRole("button", { name: /备链路/u });
  await expect.element(primary).toHaveAttribute("aria-pressed", "true");
  legend.element().focus();
  expect(document.activeElement).toBe(primary.element());
  await userEvent.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(backup.element());
  await userEvent.keyboard(" ");
  await expect.element(backup).toHaveAttribute("aria-pressed", "false");

  await view.rerender({
    block: {
      ...block,
      stale: true,
      lines: block.lines.map((line) => ({
        ...line,
        points: line.points?.map(([timestamp, value]) => [
          timestamp,
          value === null ? null : value + 1,
        ]),
      })),
    },
  });
  await expect.element(primary).toHaveAttribute("aria-pressed", "true");
  await expect.element(backup).toHaveAttribute("aria-pressed", "false");
});

it("switches series swatch and canvas colors to a low-saturation grayscale palette when stale", async () => {
  await page.viewport(960, 640);
  const start = Date.UTC(2025, 0, 1, 0, 0);
  const baseBlock: Extract<ViewBlock, { kind: "series" }> = {
    kind: "series",
    blockId: "stale-test",
    title: "带宽历史",
    unit: lensUnits.bitsPerSec,
    stale: false,
    from: start,
    to: start + 120_000,
    lines: [
      {
        label: "eth0 接收",
        nodeId: "n1",
        metricKey: "net.eth0.rx_bytes",
        transform: "rate",
        scale: 8,
        points: [
          [start, 1_500_000],
          [start + 60_000, 2_500_000],
          [start + 120_000, 3_000_000],
        ],
      },
    ],
  };

  const view = await render(SeriesBlock, { props: { block: baseBlock } });
  const region = page.getByRole("region", { name: "带宽历史" });
  const canvas = region.element().querySelector("canvas")!;
  await expect.element(canvas).toBeVisible();

  const swatch = region
    .element()
    .querySelector<HTMLElement>("[data-legend-swatch]")!;
  const freshColor = getComputedStyle(swatch).backgroundColor;

  await view.rerender({ block: { ...baseBlock, stale: true } });
  await expect
    .poll(() => getComputedStyle(swatch).backgroundColor !== freshColor)
    .toBe(true);
  const staleColor = getComputedStyle(swatch).backgroundColor;
  const rgbMatch = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/u.exec(staleColor);
  expect(rgbMatch).not.toBeNull();
  const channels = rgbMatch!.slice(1).map(Number);
  const spread = Math.max(...channels) - Math.min(...channels);
  expect(spread).toBeLessThanOrEqual(24);
});

it("renders bucketSeconds interval bars, parts stacking, and custom step UnitFormat with local range tooltip", async ({
  onTestFinished,
}) => {
  await overrideBrowserTimeZone("Asia/Shanghai");
  await page.viewport(960, 640);
  const drawText = vi.spyOn(CanvasRenderingContext2D.prototype, "fillText");
  onTestFinished(() => drawText.mockRestore());
  // 14:30Z -> 22:30 Asia/Shanghai: bucket 0 is same-day (22:30-23:30), bucket 1 crosses local midnight (23:30-00:30), bucket 2 is null.
  const start = Date.UTC(2025, 0, 1, 14, 30);
  const hour = 3_600_000;
  const block: Extract<ViewBlock, { kind: "series" }> = {
    kind: "series",
    blockId: "bucketed-parts",
    title: "每小时流量分布",
    unit: lensUnits.bytes,
    bucketSeconds: 3600,
    relation: "parts",
    stale: false,
    from: start,
    to: start + 3 * hour,
    lines: [
      {
        label: "国内直连",
        nodeId: "n1",
        metricKey: "net.direct.bytes",
        transform: "delta",
        status: "available",
        buckets: [
          [start, start + hour, 1_073_741_824],
          [start + hour, start + 2 * hour, 268_435_456],
          [start + 2 * hour, start + 3 * hour, null],
        ],
      },
      {
        label: "隧道转发",
        nodeId: "n1",
        metricKey: "net.proxy.bytes",
        transform: "delta",
        status: "available",
        buckets: [
          [start, start + hour, 536_870_912],
          [start + hour, start + 2 * hour, 536_870_912],
          [start + 2 * hour, start + 3 * hour, null],
        ],
      },
    ],
  };

  await render(SeriesBlock, { props: { block } });
  const region = page.getByRole("region", { name: "每小时流量分布" });
  const canvas = region.element().querySelector("canvas")!;
  await expect.element(canvas).toBeVisible();
  const context = canvas.getContext("2d");
  // X-axis ticks are rendered in Asia/Shanghai (23:00 / 00:00 / 01:00) instead of UTC (15:00 / 16:00 / 17:00).
  await expect
    .poll(() =>
      drawText.mock.calls
        .filter((_call, index) => drawText.mock.contexts[index] === context)
        .map(([label]) => label),
    )
    .toContain("23:00");

  const canvasLocator = page.elementLocator(canvas);
  // Bucket 0 (14:30Z..15:30Z -> 22:30..23:30 Asia/Shanghai): same local day collapses end date.
  const firstBucketPos = pointerPositionForTimestamp(
    canvas,
    start + hour * 0.5,
    start,
    start + 3 * hour,
  );
  await canvasLocator.hover({ position: firstBucketPos });
  await expect
    .element(region.getByText("2025-01-01 22:30:00", { exact: true }))
    .toBeVisible();
  await expect
    .element(region.getByText("– 23:30:00", { exact: true }))
    .toBeVisible();
  expect(
    region.element().querySelector("[data-chart-tooltip]")?.textContent,
  ).not.toContain("UTC");
  await expect
    .element(region.getByText("1 GiB", { exact: true }))
    .toBeVisible();
  await expect
    .element(region.getByText("512 MiB", { exact: true }))
    .toBeVisible();

  // Bucket 1 (15:30Z..16:30Z -> 2025-01-01 23:30..2025-01-02 00:30): crosses local midnight so full end date+time is kept.
  const crossDayBucketPos = pointerPositionForTimestamp(
    canvas,
    start + hour * 1.5,
    start,
    start + 3 * hour,
  );
  await canvasLocator.hover({ position: crossDayBucketPos });
  await expect
    .element(region.getByText("2025-01-01 23:30:00", { exact: true }))
    .toBeVisible();
  await expect
    .element(region.getByText("– 2025-01-02 00:30:00", { exact: true }))
    .toBeVisible();

  // Last null bucket shows "—" in tooltip.
  const gapBucketPos = pointerPositionForTimestamp(
    canvas,
    start + hour * 2.5,
    start,
    start + 3 * hour,
  );
  await canvasLocator.hover({ position: gapBucketPos });
  await expect.element(region.getByText("—").first()).toBeVisible();
});

it("renders bidirectional mirror flows with non-negative physical readings, capacity reference line, and LTTB dense points", async () => {
  await page.viewport(960, 640);
  const start = Date.UTC(2025, 0, 1, 10, 0);
  const end = start + 600_000;
  const bidiBlock: Extract<ViewBlock, { kind: "series" }> = {
    kind: "series",
    blockId: "bidi-traffic",
    title: "双向网卡吞吐",
    unit: lensUnits.bitsPerSec,
    relation: "bidirectional",
    capacity: 100_000_000,
    stale: false,
    from: start,
    to: end,
    lines: [
      {
        label: "eth0 接收",
        nodeId: "n1",
        metricKey: "net.eth0.rx_bytes",
        transform: "rate",
        scale: 8,
        direction: "in",
        status: "available",
        points: [
          [start, 20_000_000],
          [start + 300_000, 45_000_000],
          [end, 30_000_000],
        ],
      },
      {
        label: "eth0 发送",
        nodeId: "n1",
        metricKey: "net.eth0.tx_bytes",
        transform: "rate",
        scale: 8,
        direction: "out",
        status: "available",
        points: [
          [start, 10_000_000],
          [start + 300_000, 25_000_000],
          [end, 15_000_000],
        ],
      },
    ],
  };

  const view = await render(SeriesBlock, { props: { block: bidiBlock } });
  const region = page.getByRole("region", { name: "双向网卡吞吐" });
  const canvas = region.element().querySelector("canvas")!;
  await expect.element(canvas).toBeVisible();

  // Verify toggling outbound series removes pixels from the lower mirror half while keeping capacity visible.
  const ctx = canvas.getContext("2d")!;
  const halfHeight = Math.floor(canvas.height / 2);
  const pixelsWithOutbound = canvas.toDataURL();

  const txButton = region.getByRole("button", { name: /eth0 发送/u });
  await txButton.click();
  await expect
    .poll(() => txButton.element().getAttribute("aria-pressed"))
    .toBe("false");

  await expect
    .poll(() => canvas.toDataURL() !== pixelsWithOutbound, {
      message: "Hiding outbound should update the ECharts canvas",
    })
    .toBe(true);

  // Restore outbound series and hover center to confirm non-negative physical readings (never "-25 Mbit/s").
  await txButton.click();
  await expect
    .poll(() => txButton.element().getAttribute("aria-pressed"))
    .toBe("true");
  await expect
    .poll(() => canvas.toDataURL() === pixelsWithOutbound, {
      message: "Restoring outbound should redraw identically",
    })
    .toBe(true);
  expect(halfHeight).toBeGreaterThan(50);

  // Verify colored trace pixels exist in both the upper half (in) and lower half (out) of the canvas.
  const hasChromaticPixelsInRange = (yStart: number, yEnd: number): boolean => {
    const data = ctx.getImageData(0, yStart, canvas.width, yEnd - yStart).data;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i]!;
      const g = data[i + 1]!;
      const b = data[i + 2]!;
      const a = data[i + 3]!;
      if (a > 80 && Math.max(r, g, b) - Math.min(r, g, b) > 25) {
        count += 1;
      }
    }
    return count > 20;
  };
  await expect.poll(() => hasChromaticPixelsInRange(0, halfHeight)).toBe(true);
  await expect
    .poll(() => hasChromaticPixelsInRange(halfHeight, canvas.height))
    .toBe(true);

  const midPos = pointerPositionForTimestamp(
    canvas,
    start + 300_000,
    start,
    end,
  );
  await page.elementLocator(canvas).hover({ position: midPos });
  await expect
    .element(region.getByText("45 Mbit/s", { exact: true }))
    .toBeVisible();
  await expect
    .element(region.getByText("25 Mbit/s", { exact: true }))
    .toBeVisible();
  expect(
    region.element().querySelector("[data-chart-tooltip]")?.textContent,
  ).not.toContain("-25");

  // Also ensure hiding all series keeps the capacity markLine (100 Mbit/s) drawn in the upper plot band.
  await region.getByRole("button", { name: /eth0 接收/u }).click();
  await region.getByRole("button", { name: /eth0 发送/u }).click();
  const countInkPixelsInUpperBand = (): number => {
    const bandHeight = Math.floor(canvas.height * 0.45);
    const data = ctx.getImageData(
      Math.floor(canvas.width * 0.2),
      8,
      Math.floor(canvas.width * 0.6),
      bandHeight,
    ).data;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3]! > 80) count += 1;
    }
    return count;
  };
  await expect.poll(countInkPixelsInUpperBand).toBeGreaterThan(250);

  // Dense >240 point series with custom steps UnitFormat renders cleanly with LTTB.
  const densePoints: Array<[number, number]> = Array.from(
    { length: 360 },
    (_, i) => [start + i * 1000, 1 + (i % 90)],
  );
  await view.rerender({
    block: {
      kind: "series",
      blockId: "dense-lttb",
      title: "密集延迟采样",
      unit: lensUnits.custom({
        steps: [
          [1, "ms"],
          [1000, "s"],
        ],
      }),
      stale: false,
      from: start,
      to: start + 359_000,
      lines: [
        {
          label: "RTT",
          nodeId: "n1",
          metricKey: "net.rtt",
          points: densePoints,
        },
      ],
    },
  });
  await expect
    .element(page.getByRole("region", { name: "密集延迟采样" }))
    .toBeVisible();
});

it("preserves signed scales and keeps close-valued buckets visible during pointer movement", async () => {
  await page.viewport(960, 640);
  const start = Date.UTC(2025, 0, 1, 12, 0);
  const end = start + 600_000;

  // 1. Bidirectional chart with capacity: hiding both lines keeps BOTH +capacity and -capacity lines visible.
  const bidiWithCap: Extract<ViewBlock, { kind: "series" }> = {
    kind: "series",
    blockId: "bidi-cap-sym",
    title: "双向容量对称图",
    unit: lensUnits.bitsPerSec,
    relation: "bidirectional",
    capacity: 100_000_000,
    stale: false,
    from: start,
    to: end,
    lines: [
      {
        label: "接收",
        nodeId: "n1",
        metricKey: "net.rx",
        direction: "in",
        status: "available",
        points: [
          [start, 20_000_000],
          [end, 40_000_000],
        ],
      },
      {
        label: "发送",
        nodeId: "n1",
        metricKey: "net.tx",
        direction: "out",
        status: "available",
        points: [
          [start, 10_000_000],
          [end, 25_000_000],
        ],
      },
    ],
  };

  const view = await render(SeriesBlock, { props: { block: bidiWithCap } });
  const capRegion = page.getByRole("region", { name: "双向容量对称图" });
  const capCanvas = capRegion.element().querySelector("canvas")!;
  await expect.element(capCanvas).toBeVisible();
  await capRegion.getByRole("button", { name: "接收" }).click();
  await capRegion.getByRole("button", { name: "发送" }).click();
  await expect
    .poll(() =>
      capRegion
        .getByRole("button", { name: "发送" })
        .element()
        .getAttribute("aria-pressed"),
    )
    .toBe("false");

  const capCtx = capCanvas.getContext("2d")!;
  const halfCapH = Math.floor(capCanvas.height / 2);
  let lowerCapSnapshot: Uint8ClampedArray | undefined;
  await expect
    .poll(() => {
      const data = capCtx.getImageData(
        Math.floor(capCanvas.width * 0.2),
        halfCapH + 4,
        Math.floor(capCanvas.width * 0.6),
        Math.floor(capCanvas.height * 0.38),
      ).data;
      lowerCapSnapshot = new Uint8ClampedArray(data);
      let ink = 0;
      for (let i = 3; i < data.length; i += 4) {
        if (data[i]! > 80) ink += 1;
      }
      return ink;
    })
    .toBeGreaterThan(200);

  // Keep the same blockId so hiddenKeys stay off while dropping capacity, then verify lower half pixels differ.
  await view.rerender({
    block: { ...bidiWithCap, capacity: undefined },
  });
  await expect
    .poll(() => {
      const lowerNoCapSnapshot = capCtx.getImageData(
        Math.floor(capCanvas.width * 0.2),
        halfCapH + 4,
        Math.floor(capCanvas.width * 0.6),
        Math.floor(capCanvas.height * 0.38),
      ).data;
      let diffPixels = 0;
      for (let i = 0; i < lowerCapSnapshot!.length; i += 4) {
        if (
          Math.abs(lowerCapSnapshot![i]! - lowerNoCapSnapshot[i]!) > 8 ||
          Math.abs(lowerCapSnapshot![i + 3]! - lowerNoCapSnapshot[i + 3]!) > 8
        ) {
          diffPixels += 1;
        }
      }
      return diffPixels;
    })
    .toBeGreaterThan(30);

  // 2. Bidirectional chart without capacity: hiding inbound keeps 0 centered so outbound remains strictly in the lower half.
  const bidiNoCap: Extract<ViewBlock, { kind: "series" }> = {
    ...bidiWithCap,
    blockId: "bidi-zero-center",
    title: "双向零轴居中图",
    capacity: undefined,
  };
  await view.rerender({ block: bidiNoCap });
  const symRegion = page.getByRole("region", { name: "双向零轴居中图" });
  const symCanvas = symRegion.element().querySelector("canvas")!;
  await expect.element(symCanvas).toBeVisible();
  await symRegion.getByRole("button", { name: "接收" }).click();
  await expect
    .poll(() =>
      symRegion
        .getByRole("button", { name: "接收" })
        .element()
        .getAttribute("aria-pressed"),
    )
    .toBe("false");

  const symCtx = symCanvas.getContext("2d")!;
  const countChromaticInBand = (yStart: number, yEnd: number): number => {
    const data = symCtx.getImageData(
      Math.floor(symCanvas.width * 0.18),
      yStart,
      Math.floor(symCanvas.width * 0.72),
      Math.max(1, yEnd - yStart),
    ).data;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i]!;
      const g = data[i + 1]!;
      const b = data[i + 2]!;
      if (data[i + 3]! > 80 && Math.max(r, g, b) - Math.min(r, g, b) > 25) {
        count += 1;
      }
    }
    return count;
  };
  const midY = Math.floor(symCanvas.height * 0.45);
  await expect
    .poll(() => countChromaticInBand(midY + 6, symCanvas.height - 20))
    .toBeGreaterThan(20);
  expect(countChromaticInBand(14, midY - 6)).toBe(0);

  // 3. Close-valued all-positive bucketed bar chart [7624, null, 7640, 7680] keeps visible bar height on minimum non-null bucket.
  const hour = 3_600_000;
  const bucketStart = Date.UTC(2025, 0, 2, 0, 0);
  const closeBarsBlock: Extract<ViewBlock, { kind: "series" }> = {
    kind: "series",
    blockId: "close-positive-bars",
    title: "相近正值分桶图",
    unit: lensUnits.duration,
    bucketSeconds: 3600,
    stale: false,
    from: bucketStart,
    to: bucketStart + 4 * hour,
    lines: [
      {
        label: "耗时",
        nodeId: "n1",
        metricKey: "net.rtt",
        status: "available",
        buckets: [
          [bucketStart, bucketStart + hour, 7624],
          [bucketStart + hour, bucketStart + 2 * hour, null],
          [bucketStart + 2 * hour, bucketStart + 3 * hour, 7640],
          [bucketStart + 3 * hour, bucketStart + 4 * hour, 7680],
        ],
      },
    ],
  };
  await view.rerender({ block: closeBarsBlock });
  const barRegion = page.getByRole("region", { name: "相近正值分桶图" });
  const barCanvas = barRegion.element().querySelector("canvas")!;
  await expect.element(barCanvas).toBeVisible();
  const barCtx = barCanvas.getContext("2d")!;

  const measureRenderedBarClusters = (): Array<{
    readonly startX: number;
    readonly endX: number;
    readonly maxHeight: number;
  }> => {
    const yStart = Math.round(barCanvas.height * 0.12);
    const yEnd = Math.round(barCanvas.height * 0.72);
    const bandHeight = Math.max(1, yEnd - yStart);
    const data = barCtx.getImageData(
      0,
      yStart,
      barCanvas.width,
      bandHeight,
    ).data;
    const colHeights: number[] = [];
    for (let x = 0; x < barCanvas.width; x += 1) {
      let chromaticRows = 0;
      for (let y = 0; y < bandHeight; y += 1) {
        const idx = (y * barCanvas.width + x) * 4;
        const r = data[idx]!;
        const g = data[idx + 1]!;
        const b = data[idx + 2]!;
        if (data[idx + 3]! > 80 && Math.max(r, g, b) - Math.min(r, g, b) > 25) {
          chromaticRows += 1;
        }
      }
      colHeights.push(chromaticRows);
    }

    const clusters: Array<{
      readonly startX: number;
      readonly endX: number;
      readonly maxHeight: number;
    }> = [];
    let currentStart = -1;
    let currentMax = 0;
    for (let x = 0; x < colHeights.length; x += 1) {
      const h = colHeights[x]!;
      if (h > 4) {
        if (currentStart === -1) currentStart = x;
        if (h > currentMax) currentMax = h;
      } else if (currentStart !== -1) {
        clusters.push({
          startX: currentStart,
          endX: x - 1,
          maxHeight: currentMax,
        });
        currentStart = -1;
        currentMax = 0;
      }
    }
    if (currentStart !== -1) {
      clusters.push({
        startX: currentStart,
        endX: colHeights.length - 1,
        maxHeight: currentMax,
      });
    }
    return clusters;
  };

  // All 3 non-null buckets (7624, 7640, 7680) must render as comparable full-height bars
  // above the zero baseline, with the null bucket cleanly separating bar 0 and bar 1.
  await expect.poll(() => measureRenderedBarClusters().length).toBe(3);
  const clusters = measureRenderedBarClusters();
  const [firstBar, secondBar, thirdBar] = clusters;
  expect(firstBar).toBeDefined();
  expect(secondBar).toBeDefined();
  expect(thirdBar).toBeDefined();
  const gapWithNull = secondBar!.startX - firstBar!.endX;
  const adjacentGap = thirdBar!.startX - secondBar!.endX;
  expect(gapWithNull).toBeGreaterThan(adjacentGap * 1.8);
  expect(firstBar!.maxHeight / thirdBar!.maxHeight).toBeGreaterThan(0.9);
  expect(firstBar!.maxHeight).toBeGreaterThan(barCanvas.height * 0.45);

  const rect = barCanvas.getBoundingClientRect();
  const y = Math.round(barCanvas.height * 0.45);
  const centers = clusters.map(({ startX, endX }) =>
    Math.round((startX + endX) / 2),
  );
  const barsAreVisible = () =>
    centers.every((x) => barCtx.getImageData(x, y, 1, 1).data[3]! > 80);
  expect(barsAreVisible()).toBe(true);
  let lostBars = false;
  function sample() {
    if (!barsAreVisible()) lostBars = true;
    frame = requestAnimationFrame(sample);
  }
  let frame = requestAnimationFrame(sample);
  try {
    for (const x of [...centers, ...centers, ...centers]) {
      await page.elementLocator(barCanvas).hover({
        position: {
          x: Math.round((x / barCanvas.width) * rect.width),
          y: Math.round((y / barCanvas.height) * rect.height),
        },
      });
    }
  } finally {
    cancelAnimationFrame(frame);
  }
  expect(lostBars).toBe(false);
});

it("formats winter and summer series tooltip timestamps using each point's own DST offset", async () => {
  await overrideBrowserTimeZone("America/New_York");
  await page.viewport(960, 640);
  const winterAt = Date.UTC(2025, 0, 15, 12, 0, 0); // EST (-05:00) -> 07:00:00
  const summerAt = Date.UTC(2025, 6, 15, 12, 0, 0); // EDT (-04:00) -> 08:00:00
  const block: SeriesSurface = {
    kind: "series",
    blockId: "dst-series",
    title: "跨季延迟",
    unit: lensUnits.duration,
    stale: false,
    from: winterAt,
    to: summerAt,
    lines: [
      {
        label: "主节点",
        nodeId: "ny-1",
        metricKey: "net.latency",
        points: [
          [winterAt, 15],
          [summerAt, 22],
        ],
      },
    ],
  };

  await render(SeriesBlock, { props: { block } });
  const region = page.getByRole("region", { name: "跨季延迟" });
  const canvas = region.element().querySelector("canvas")!;
  await expect.element(canvas).toBeVisible();

  const canvasLocator = page.elementLocator(canvas);
  await canvasLocator.hover({
    position: pointerPositionForTimestamp(canvas, winterAt, winterAt, summerAt),
  });
  await expect
    .element(region.getByText("2025-01-15 07:00:00", { exact: true }))
    .toBeVisible();

  await canvasLocator.hover({
    position: pointerPositionForTimestamp(canvas, summerAt, winterAt, summerAt),
  });
  await expect
    .element(region.getByText("2025-07-15 08:00:00", { exact: true }))
    .toBeVisible();
});

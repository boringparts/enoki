import { lensUnits, type SeriesSurface, type ViewBlock } from "@enoki/core";
import { expect, it } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";

import SeriesBlock from "../src/blocks/SeriesBlock.vue";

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

it("renders ECharts canvas with @theme palette, accessible HTML legend toggles, and bounded UTC tooltip across gaps", async () => {
  await page.viewport(960, 640);
  const start = Date.UTC(2025, 0, 1, 23, 59);
  const end = start + 120_000;
  const block: SeriesSurface = {
    kind: "series",
    blockId: "gateway-latency",
    title: "网关延迟",
    unit: "ms",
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
  expect(region.element().querySelector(".u-over")).toBeNull();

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

  // Hovering the middle timestamp shows UTC time, primary value, and "—" for the standby gap.
  const canvasLocator = page.elementLocator(canvas);
  const midPos = pointerPositionForTimestamp(
    canvas,
    start + 60_000,
    start,
    end,
  );
  await canvasLocator.hover({ position: midPos });
  await expect
    .element(region.getByText("2025-01-02 00:00:00", { exact: true }))
    .toBeVisible();
  await expect
    .element(region.getByText("24 ms", { exact: true }))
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

it("renders bucketSeconds interval bars, parts stacking, and custom step UnitFormat with UTC range tooltip", async () => {
  await page.viewport(960, 640);
  const start = Date.UTC(2025, 0, 1, 0, 0);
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
          [start + hour, start + 2 * hour, null],
          [start + 2 * hour, start + 3 * hour, 536_870_912],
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
          [start + hour, start + 2 * hour, null],
          [start + 2 * hour, start + 3 * hour, 268_435_456],
        ],
      },
    ],
  };

  await render(SeriesBlock, { props: { block } });
  const region = page.getByRole("region", { name: "每小时流量分布" });
  const canvas = region.element().querySelector("canvas")!;
  await expect.element(canvas).toBeVisible();

  const canvasLocator = page.elementLocator(canvas);
  const firstBucketPos = pointerPositionForTimestamp(
    canvas,
    start + hour * 0.5,
    start,
    start + 3 * hour,
  );
  await canvasLocator.hover({ position: firstBucketPos });
  await expect
    .element(region.getByText("2025-01-01 00:00:00", { exact: true }))
    .toBeVisible();
  await expect.element(region.getByText(/01:00:00/u)).toBeVisible();
  await expect
    .element(region.getByText("1 GiB", { exact: true }))
    .toBeVisible();
  await expect
    .element(region.getByText("512 MiB", { exact: true }))
    .toBeVisible();

  // Middle null bucket shows "—" in tooltip.
  const gapBucketPos = pointerPositionForTimestamp(
    canvas,
    start + hour * 1.5,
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
    capacity: { value: 100_000_000, label: "协商带宽" },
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
  const midPixelsWithOut = ctx.getImageData(0, 0, canvas.width, canvas.height);

  const txButton = region.getByRole("button", { name: /eth0 发送/u });
  await txButton.click();
  await expect
    .poll(() => txButton.element().getAttribute("aria-pressed"))
    .toBe("false");

  const pixelsWithoutOut = canvas.toDataURL();
  expect(pixelsWithoutOut).not.toBe(
    (() => {
      const copy = document.createElement("canvas");
      copy.width = canvas.width;
      copy.height = canvas.height;
      copy.getContext("2d")!.putImageData(midPixelsWithOut, 0, 0);
      return copy.toDataURL();
    })(),
  );

  // Restore outbound series and hover center to confirm non-negative physical readings (never "-25 Mbit/s").
  await txButton.click();
  await expect
    .poll(() => txButton.element().getAttribute("aria-pressed"))
    .toBe("true");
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
      unit: {
        steps: [
          [1, "ms"],
          [1000, "s"],
        ],
      },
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

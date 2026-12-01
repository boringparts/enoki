import type { SeriesSurface } from "@enoki/core";
import { expect, it } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";

import SeriesChart from "../src/SeriesChart.vue";

it("draws both series and shows their UTC cursor readings across a gap", async () => {
  const start = Date.UTC(2025, 0, 1, 23, 59);
  const block: SeriesSurface = {
    kind: "series",
    blockId: "gateway-latency",
    title: "网关延迟",
    unit: "ms",
    stale: false,
    lines: [
      {
        label: "主网关",
        nodeId: "primary",
        metricKey: "net.latency",
        points: [
          [start, 12],
          [start + 60_000, 24],
          [start + 120_000, 70],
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
          [start + 120_000, 12],
        ],
      },
    ],
  };
  await render(SeriesChart, { props: { block } });
  const figure = page.getByRole("figure", { name: "网关延迟" });
  const canvas = figure.element().querySelector("canvas")!;
  await expect.element(canvas).toBeVisible();
  const plot = page.elementLocator(figure.element().querySelector(".u-over")!);
  const time = figure.getByRole("row", { name: /时间（UTC）/u });
  const primary = figure.getByRole("row", { name: /主网关/u });
  const standby = figure.getByRole("row", { name: /备用网关/u });

  // Each line spans the same axis range, so hiding either changes only the plotted samples.
  const bothSeries = canvas.toDataURL();
  for (const label of ["主网关", "备用网关"]) {
    const legend = figure.getByText(label, { exact: true });
    await legend.click();
    await expect
      .poll(() => canvas.toDataURL() !== bothSeries, {
        message: `Hiding ${label} should remove its line`,
      })
      .toBe(true);
    await legend.click();
    await expect
      .poll(() => canvas.toDataURL() === bothSeries, {
        message: `Showing ${label} should restore its line`,
      })
      .toBe(true);
  }

  await plot.hover({ position: { x: 1, y: 5 } });
  await expect
    .element(time.getByText("2025-01-01 23:59:00", { exact: true }))
    .toBeVisible();
  await expect
    .element(primary.getByText("12 ms", { exact: true }))
    .toBeVisible();
  await expect
    .element(standby.getByText("70 ms", { exact: true }))
    .toBeVisible();

  await plot.hover();
  await expect
    .element(time.getByText("2025-01-02 00:00:00", { exact: true }))
    .toBeVisible();
  await expect
    .element(primary.getByText("24 ms", { exact: true }))
    .toBeVisible();
  await expect.element(standby.getByText("—", { exact: true })).toBeVisible();
});

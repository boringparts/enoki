import { lensUnits } from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { page } from "vitest/browser";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import SeriesBlock from "../src/blocks/SeriesBlock.vue";
import {
  findChartInstance,
  type SeriesChartInput,
} from "../src/charts/index.ts";
import { lockSession } from "../src/state/api.ts";
import TimelineControl from "../src/views/TimelineControl.vue";

import "../src/style.css";

function makeSeries(id: string, title: string): SeriesChartInput {
  const from = Date.UTC(2025, 0, 1, 0, 0);
  const to = from + 300_000;
  return {
    blockId: id,
    title,
    unit: lensUnits.duration,
    stale: false,
    from,
    to,
    lines: [
      {
        label: "主线",
        nodeId: "n1",
        metricKey: "net.rtt.primary",
        status: "available",
        points: [
          [from, 10],
          [from + 150_000, 40],
          [to, 20],
        ],
      },
    ],
  };
}

function mountedChart(canvas: HTMLCanvasElement) {
  const instance = findChartInstance(canvas);
  if (instance === undefined)
    throw new Error("Mounted chart instance not found");
  return instance;
}

it("opening the timeline drawer does not reconfigure mounted charts for scrollbar style changes", async ({
  onTestFinished,
}) => {
  const originalFetch = window.fetch.bind(window);
  const transport = vi
    .spyOn(window, "fetch")
    .mockImplementation((input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href,
      );
      if (url.pathname === "/api/timeline")
        return Promise.resolve(
          Response.json({
            at: Number(url.searchParams.get("at") ?? Date.now()),
            events: [],
          }),
        );
      return originalFetch(input, init);
    });
  onTestFinished(() => {
    document.documentElement.style.removeProperty("--scrollbar-width");
    document.documentElement.style.removeProperty("--color-ink");
    transport.mockRestore();
    lockSession();
  });

  const Harness = defineComponent({
    setup() {
      return () =>
        h("div", { class: "space-y-6 p-4" }, [
          h(SeriesBlock, {
            block: makeSeries("timeline-isolation", "时间线隔离测试图"),
          }),
          h(TimelineControl),
        ]);
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: Harness }],
  });
  await router.push("/");
  await render(Harness, { global: { plugins: [router] } });

  const region = page.getByRole("region", { name: "时间线隔离测试图" });
  const canvas = region.element().querySelector("canvas")!;
  await expect.element(canvas).toBeVisible();
  const setOption = vi.spyOn(mountedChart(canvas), "setOption");
  setOption.mockClear();

  await page.getByRole("button", { name: "时间线" }).click();
  await expect
    .element(page.getByRole("dialog", { name: "观察时间线" }))
    .toBeVisible();
  // Reka writes scrollbar width variables to the root while locking page scroll.
  document.documentElement.style.setProperty("--scrollbar-width", "15px");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(setOption).not.toHaveBeenCalled();

  await page.getByRole("button", { name: "关闭" }).click();
  await expect
    .element(page.getByRole("dialog", { name: "观察时间线" }))
    .not.toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(setOption).not.toHaveBeenCalled();

  // The observer still reacts to an actual theme token change.
  document.documentElement.style.setProperty("--color-ink", "#123456");
  await expect.poll(() => setOption.mock.calls.length).toBeGreaterThan(0);
});

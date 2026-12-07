import { lensUnits } from "@enoki/core";
import type {
  ActiveAlertsResponse,
  LensBlockOutcome,
  LensResultsCollection,
  ProbeResultsCollection,
} from "@enoki/core";
import { expect, it, vi } from "vitest";
import { render } from "vitest-browser-vue";
import { cdp, page } from "vitest/browser";
import { defineComponent, h, ref } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

import SeriesBlock from "../src/blocks/SeriesBlock.vue";
import SurfaceBlocks from "../src/blocks/SurfaceBlocks.vue";
import type { SeriesChartInput } from "../src/charts/index.ts";
import { lockSession } from "../src/state/api.ts";
import GlobalView from "../src/views/GlobalView.vue";

import "../src/style.css";

function makeSeries(
  id: string,
  title: string,
  from: number,
  to: number,
  values: [number, number, number] = [10, 40, 20],
): SeriesChartInput {
  const mid = Math.round((from + to) / 2);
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
          [from, values[0]],
          [mid, values[1]],
          [to, values[2]],
        ],
      },
      {
        label: "备线",
        nodeId: "n2",
        metricKey: "net.rtt.standby",
        status: "available",
        points: [
          [from, values[2]],
          [mid, values[0]],
          [to, values[1]],
        ],
      },
    ],
  };
}

function makeSeriesOutcome(
  id: string,
  title: string,
  from: number,
  to: number,
): LensBlockOutcome {
  const block = makeSeries(id, title, from, to);
  return {
    status: "available",
    lensId: id,
    blockId: id,
    scope: "global",
    kind: "series",
    title,
    block: {
      kind: "series",
      lensId: id,
      blockId: id,
      title,
      unit: block.unit,
      stale: false,
      from,
      to,
      lines: block.lines.map((line) => ({
        label: line.label,
        nodeId: line.nodeId,
        metricKey: line.metricKey,
        status: line.status,
        points: line.points?.map(
          ([ts, val]) => [ts, val] as [number, number | null],
        ),
      })),
    },
    inputs: [],
  };
}

it("lazy-mounts 80 charts via IntersectionObserver, recycles far offscreen canvases on mobile, and preserves legend state on return", async () => {
  await page.viewport(1280, 800);
  const start = Date.UTC(2025, 0, 1, 0, 0);
  const end = start + 300_000;
  const charts = Array.from({ length: 80 }, (_, index) =>
    makeSeries(`dense-${index}`, `密集图表 ${index}`, start, end),
  );

  const Grid = defineComponent({
    setup() {
      return () =>
        h(
          "div",
          { class: "space-y-4 p-4" },
          charts.map((block) => h(SeriesBlock, { key: block.blockId, block })),
        );
    },
  });

  await render(Grid);
  const firstRegion = page.getByRole("region", { name: "密集图表 0" });
  await expect
    .element(firstRegion.element().querySelector("canvas")!)
    .toBeVisible();

  // Only near-viewport buffer charts should be instantiated initially (far fewer than 80).
  const initialCanvasCount = document.querySelectorAll("canvas").length;
  expect(initialCanvasCount).toBeGreaterThan(0);
  expect(initialCanvasCount).toBeLessThan(20);

  // Toggle legend on chart #0 before scrolling away.
  const firstStandbyBtn = firstRegion.getByRole("button", { name: "备线" });
  await firstStandbyBtn.click();
  expect(firstStandbyBtn.element().getAttribute("aria-pressed")).toBe("false");

  // Scroll to middle chart -> enters near buffer and instantiates its canvas.
  const midRegion = page.getByRole("region", { name: "密集图表 40" }).element();
  midRegion.scrollIntoView({ block: "center" });
  await expect.poll(() => midRegion.querySelector("canvas")).not.toBeNull();

  // Switch to mobile viewport and scroll to bottom (#79): chart #0 (>1200px away) disposes its canvas bitmap.
  await page.viewport(390, 844);
  const lastRegion = page
    .getByRole("region", { name: "密集图表 79" })
    .element();
  lastRegion.scrollIntoView({ block: "center" });
  await expect.poll(() => lastRegion.querySelector("canvas")).not.toBeNull();
  await expect
    .poll(() => firstRegion.element().querySelector("canvas"))
    .toBeNull();

  // Scroll back to top (#0): chart #0 re-mounts its canvas and preserves toggled legend state.
  firstRegion.element().scrollIntoView({ block: "start" });
  await expect
    .poll(() => firstRegion.element().querySelector("canvas"))
    .not.toBeNull();
  expect(firstStandbyBtn.element().getAttribute("aria-pressed")).toBe("false");
});

it("batches multi-chart container resizes cleanly via singleton ResizeObserver", async () => {
  await page.viewport(1000, 700);
  const start = Date.UTC(2025, 0, 1, 0, 0);
  const end = start + 300_000;
  const widthPx = ref(720);

  const Harness = defineComponent({
    setup() {
      return () =>
        h("div", [
          h(
            "button",
            { type: "button", onClick: () => (widthPx.value = 420) },
            "shrink",
          ),
          h(
            "div",
            {
              "data-testid": "resize-wrap",
              style: { width: `${widthPx.value}px` },
              class: "space-y-4",
            },
            [
              h(SeriesBlock, {
                block: makeSeries("r1", "缩放测试 1", start, end),
              }),
              h(SeriesBlock, {
                block: makeSeries("r2", "缩放测试 2", start, end),
              }),
            ],
          ),
        ]);
    },
  });

  await render(Harness);
  const c1 = page
    .getByRole("region", { name: "缩放测试 1" })
    .element()
    .querySelector("canvas")!;
  const c2 = page
    .getByRole("region", { name: "缩放测试 2" })
    .element()
    .querySelector("canvas")!;
  await expect.element(c1).toBeVisible();
  await expect.element(c2).toBeVisible();
  const initialW1 = c1.clientWidth;
  expect(initialW1).toBeGreaterThan(600);

  await page.getByRole("button", { name: "shrink" }).click();
  await expect.poll(() => c1.clientWidth).toBeLessThan(450);
  await expect.poll(() => c2.clientWidth).toBeLessThan(450);
});

it("synchronizes time reference line only across peer charts with matching windows inside the same surface scope", async () => {
  await page.viewport(1280, 960);
  const t0 = Date.UTC(2025, 0, 1, 6, 0);
  const t1 = t0 + 360_000;

  const DualSurfaces = defineComponent({
    setup() {
      return () =>
        h("div", { class: "grid grid-cols-2 gap-6" }, [
          h("section", { "aria-label": "主面板" }, [
            h(SurfaceBlocks, {
              outcomes: [
                makeSeriesOutcome("s-a", "主图 A", t0, t1),
                makeSeriesOutcome("s-b", "同窗图 B", t0, t1),
                makeSeriesOutcome("s-c", "异窗图 C", t0 - 3_600_000, t1),
              ],
            }),
          ]),
          h("aside", { "aria-label": "侧边抽屉" }, [
            h(SurfaceBlocks, {
              outcomes: [makeSeriesOutcome("s-d", "异域图 D", t0, t1)],
            }),
          ]),
        ]);
    },
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: DualSurfaces }],
  });
  await router.push("/");
  await render(DualSurfaces, { global: { plugins: [router] } });

  const figA = page.getByRole("figure", { name: "主图 A" });
  const figB = page.getByRole("figure", { name: "同窗图 B" });
  const figC = page.getByRole("figure", { name: "异窗图 C" });
  const figD = page.getByRole("figure", { name: "异域图 D" });
  const canvasA = figA.element().querySelector("canvas")!;
  await expect.element(canvasA).toBeVisible();
  await expect.element(figB.element().querySelector("canvas")!).toBeVisible();

  // Hover center of Chart A -> Chart B displays synced reference hairline, C and D do not.
  const rectA = canvasA.getBoundingClientRect();
  await page.elementLocator(canvasA).hover({
    position: {
      x: Math.round(rectA.width * 0.5),
      y: Math.round(rectA.height * 0.45),
    },
  });
  await expect
    .poll(() => figB.element().querySelector("[data-sync-cursor]"))
    .not.toBeNull();
  expect(figC.element().querySelector("[data-sync-cursor]")).toBeNull();
  expect(figD.element().querySelector("[data-sync-cursor]")).toBeNull();

  // Moving pointer out clears the synced reference hairline.
  const session = cdp();
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: 2,
    y: 2,
  });
  await expect
    .poll(() => figB.element().querySelector("[data-sync-cursor]"))
    .toBeNull();
});

it("supports desktop horizontal drag-zoom and one-click reset without modifying route observation time", async () => {
  await page.viewport(960, 640);
  const start = Date.UTC(2025, 0, 1, 8, 0);
  const end = start + 600_000;
  const block = makeSeries("zoom-test", "框选缩放图", start, end, [12, 85, 18]);

  const Wrapper = defineComponent({
    setup() {
      return () => h(SeriesBlock, { block });
    },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: Wrapper }],
  });
  await router.push(`/?at=${end}`);
  await render(Wrapper, { global: { plugins: [router] } });

  const region = page.getByRole("region", { name: "框选缩放图" });
  const canvas = region.element().querySelector("canvas")!;
  await expect.element(canvas).toBeVisible();
  const initialPixels = canvas.toDataURL();

  const rect = canvas.getBoundingClientRect();
  const startX = Math.round(rect.left + rect.width * 0.3);
  const endX = Math.round(rect.left + rect.width * 0.72);
  const midY = Math.round(rect.top + rect.height * 0.45);
  const session = cdp();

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
  await expect
    .poll(() => region.element().querySelector("[data-zoom-selection]"))
    .not.toBeNull();
  await session.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: endX,
    y: midY,
    button: "left",
    clickCount: 1,
  });

  const resetBtn = region.getByRole("button", { name: "重置缩放" });
  await expect.element(resetBtn).toBeVisible();
  await expect.poll(() => canvas.toDataURL() !== initialPixels).toBe(true);
  expect(router.currentRoute.value.fullPath).toBe(`/?at=${end}`);

  await resetBtn.click();
  await expect.element(resetBtn).not.toBeInTheDocument();
  await expect.poll(() => canvas.toDataURL() === initialPixels).toBe(true);
  expect(router.currentRoute.value.fullPath).toBe(`/?at=${end}`);
});

it("keeps touch pan-y vertical scroll unblocked and displays bounded tooltip on touch tap and horizontal swipe", async ({
  onTestFinished,
}) => {
  await page.viewport(390, 844);
  const start = Date.UTC(2025, 0, 1, 10, 0);
  const end = start + 120_000;
  const block = makeSeries(
    "touch-test",
    "触屏交互图",
    start,
    end,
    [15, 65, 28],
  );

  const ScrollHost = defineComponent({
    setup() {
      return () =>
        h(
          "div",
          {
            "data-testid": "scroll-box",
            class: "h-96 overflow-y-auto border border-line p-3",
          },
          [
            h("div", { class: "h-12" }, "顶部空间"),
            h(SeriesBlock, { block }),
            h("div", { class: "h-[600px]" }, "底部延展空间"),
          ],
        );
    },
  });

  await render(ScrollHost);
  const scrollBox = page.getByTestId("scroll-box").element();
  const region = page.getByRole("region", { name: "触屏交互图" });
  const canvas = region.element().querySelector("canvas")!;
  await expect.element(canvas).toBeVisible();

  const touchHost = canvas.parentElement!;
  expect(getComputedStyle(touchHost).touchAction).toBe("pan-y");

  let anyDefaultPrevented = false;
  const spyPrevent = (event: Event) => {
    if (event.defaultPrevented) anyDefaultPrevented = true;
  };
  scrollBox.addEventListener("touchstart", spyPrevent);
  scrollBox.addEventListener("touchmove", spyPrevent);
  scrollBox.addEventListener("pointermove", spyPrevent);
  onTestFinished(async () => {
    scrollBox.removeEventListener("touchstart", spyPrevent);
    scrollBox.removeEventListener("touchmove", spyPrevent);
    scrollBox.removeEventListener("pointermove", spyPrevent);
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  });

  const session = cdp();
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });

  const rect = canvas.getBoundingClientRect();
  const cx = Math.round(rect.left + rect.width * 0.5);
  const cy = Math.round(rect.top + rect.height * 0.45);

  // Single-finger vertical drag over chart must never call preventDefault or trigger zoom selection.
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: cx, y: cy }],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ x: cx, y: cy - 110 }],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  expect(anyDefaultPrevented).toBe(false);
  expect(region.element().querySelector("[data-zoom-selection]")).toBeNull();
  expect(region.getByRole("button", { name: "重置缩放" }).query()).toBeNull();

  // Touch tap shows bounded UTC tooltip inside the chart region.
  const tapRect = canvas.getBoundingClientRect();
  const tapX = Math.round(tapRect.left + tapRect.width * 0.5);
  const tapY = Math.round(tapRect.top + tapRect.height * 0.45);
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: tapX, y: tapY }],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await expect
    .element(region.getByText("2025-01-01 10:01:00", { exact: true }))
    .toBeVisible();

  // Horizontal touch scrub moves tooltip cleanly and keeps it bounded within the host container.
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: tapX, y: tapY }],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ x: Math.round(tapRect.right - 22), y: tapY }],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  const tooltip = region
    .element()
    .querySelector<HTMLElement>("[data-chart-tooltip]")!;
  expect(tooltip).not.toBeNull();
  const hostRect = region.element().getBoundingClientRect();
  const tipRect = tooltip.getBoundingClientRect();
  expect(tipRect.left).toBeGreaterThanOrEqual(hostRect.left - 1);
  expect(tipRect.right).toBeLessThanOrEqual(hostRect.right + 1);
  expect(tipRect.top).toBeGreaterThanOrEqual(hostRect.top - 1);
  expect(tipRect.bottom).toBeLessThanOrEqual(hostRect.bottom + 1);
});

it("keeps synced reference cursor visible after touch tap, scrub, and touch pointerleave until outside tap or blur", async ({
  onTestFinished,
}) => {
  await page.viewport(390, 844);
  const t0 = Date.UTC(2025, 0, 1, 11, 0);
  const t1 = t0 + 360_000;

  const TouchBoard = defineComponent({
    setup() {
      return () =>
        h("div", { class: "space-y-4 p-3" }, [
          h("button", { type: "button" }, "图表外部区域"),
          h(SurfaceBlocks, {
            outcomes: [
              makeSeriesOutcome("touch-a", "触屏同窗 A", t0, t1),
              makeSeriesOutcome("touch-b", "触屏同窗 B", t0, t1),
            ],
          }),
        ]);
    },
  });

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", component: TouchBoard }],
  });
  await router.push("/");
  await render(TouchBoard, { global: { plugins: [router] } });

  const session = cdp();
  await session.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  onTestFinished(async () => {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  });

  const figA = page.getByRole("figure", { name: "触屏同窗 A" });
  const figB = page.getByRole("figure", { name: "触屏同窗 B" });
  const canvasA = figA.element().querySelector("canvas")!;
  await expect.element(canvasA).toBeVisible();
  await expect.element(figB.element().querySelector("canvas")!).toBeVisible();

  const rect = canvasA.getBoundingClientRect();
  const tapX = Math.round(rect.left + rect.width * 0.45);
  const tapY = Math.round(rect.top + rect.height * 0.45);

  // Tap chart A -> peer chart B displays synced cursor line.
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: tapX, y: tapY }],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await expect
    .poll(() => figB.element().querySelector("[data-sync-cursor]"))
    .not.toBeNull();

  // Touch browsers often fire pointerout / pointerleave with pointerType="touch" right after lift; cursor must remain visible.
  const chartHostA = canvasA.closest(".relative")!;
  canvasA.dispatchEvent(
    new PointerEvent("pointerout", { pointerType: "touch", bubbles: true }),
  );
  chartHostA.dispatchEvent(
    new PointerEvent("pointerleave", { pointerType: "touch", bubbles: false }),
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(figB.element().querySelector("[data-sync-cursor]")).not.toBeNull();

  // Horizontal touch scrub shifts the cursor and still keeps it pinned after finger lift + touch leave.
  const firstLeft = figB
    .element()
    .querySelector<HTMLElement>("[data-sync-cursor]")!.style.left;
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: tapX, y: tapY }],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ x: Math.round(rect.left + rect.width * 0.72), y: tapY }],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  chartHostA.dispatchEvent(
    new PointerEvent("pointerleave", { pointerType: "touch", bubbles: false }),
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  const movedCursor = figB
    .element()
    .querySelector<HTMLElement>("[data-sync-cursor]");
  expect(movedCursor).not.toBeNull();
  expect(movedCursor!.style.left).not.toBe(firstLeft);

  // Tapping outside the chart clears both the synced cursor and chart tooltip.
  const outsideBtn = page.getByRole("button", { name: "图表外部区域" });
  const outsideRect = outsideBtn.element().getBoundingClientRect();
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [
      {
        x: Math.round(outsideRect.left + outsideRect.width * 0.5),
        y: Math.round(outsideRect.top + outsideRect.height * 0.5),
      },
    ],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await expect
    .poll(() => figB.element().querySelector("[data-sync-cursor]"))
    .toBeNull();

  // Re-tap to pin again, then window blur clears the cursor cleanly.
  await session.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: tapX, y: tapY }],
  });
  await session.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await expect
    .poll(() => figB.element().querySelector("[data-sync-cursor]"))
    .not.toBeNull();
  window.dispatchEvent(new Event("blur"));
  await expect
    .poll(() => figB.element().querySelector("[data-sync-cursor]"))
    .toBeNull();
});

it("reuses mounted viewport-pool canvases in place while keeping offscreen buffered charts unmounted across 30s polling updates", async ({
  onTestFinished,
}) => {
  await page.viewport(1280, 800);
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout"],
    shouldAdvanceTime: false,
  });
  const baseAt = Date.UTC(2025, 0, 1, 14, 0, 0);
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
        const from = baseAt - 300_000 + delta;
        const to = baseAt + delta;
        const roundStat: LensBlockOutcome = {
          status: "available",
          lensId: "pool-round",
          blockId: '["lenses/pool-round.ts",null,"pool-round"]',
          scope: "global",
          kind: "stat",
          title: "池轮询轮次",
          block: {
            kind: "stat",
            lensId: "pool-round",
            blockId: '["lenses/pool-round.ts",null,"pool-round"]',
            title: "池轮询轮次",
            value: round === 1 ? "R1" : "R2",
            stale: false,
          },
          inputs: [],
        };
        const seriesOutcomes = Array.from({ length: 40 }, (_, index) =>
          makeSeriesOutcome(`pool-${index}`, `视口池轮询图 ${index}`, from, to),
        );
        return Promise.resolve(
          Response.json({
            at,
            scope: "global",
            versionScope: "current",
            items: [roundStat, ...seriesOutcomes],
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
  const firstFig = page.getByRole("figure", { name: "视口池轮询图 0" });
  const lastFig = page.getByRole("figure", { name: "视口池轮询图 39" });
  const initialFirstCanvas = firstFig.element().querySelector("canvas");
  expect(initialFirstCanvas).not.toBeNull();
  expect(document.querySelectorAll("canvas").length).toBeLessThan(20);
  expect(lastFig.element().querySelector("canvas")).toBeNull();

  // Trigger 30s polling tick.
  round = 2;
  await vi.advanceTimersByTimeAsync(30_000);
  await expect.element(page.getByText("R2", { exact: true })).toBeVisible();

  // Mounted chart reuses its exact <canvas> node in place, while unvisited far offscreen cards stay unmounted.
  expect(firstFig.element().querySelector("canvas")).toBe(initialFirstCanvas);
  expect(lastFig.element().querySelector("canvas")).toBeNull();
  expect(document.querySelectorAll("canvas").length).toBeLessThan(20);

  // Scrolling down to the last card lazily instantiates its canvas cleanly after polling.
  lastFig.element().scrollIntoView({ block: "center" });
  await expect
    .poll(() => lastFig.element().querySelector("canvas"))
    .not.toBeNull();
});

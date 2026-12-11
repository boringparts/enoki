<script setup lang="ts">
import {
  computed,
  onMounted,
  onUnmounted,
  ref,
  shallowRef,
  useId,
  useTemplateRef,
  watch,
} from "vue";

import { buildComparisonOption } from "./comparison-options.ts";
import { useCursorSyncScope } from "./cursor-sync.ts";
import {
  createEChart,
  getChartReadingTargets,
  observeChartResize,
  observeThemeTokens,
  resolveChartTheme,
  type ChartReadingTarget,
  type EnokiChartInstance,
  type EnokiChartOption,
} from "./echarts-runtime.ts";
import { buildSeriesOption, getSeriesTimeWindow } from "./series-options.ts";
import type { ChartRenderSpec, ChartZoomRange } from "./types.ts";
import { observeChartViewport } from "./viewport-pool.ts";

const props = withDefaults(
  defineProps<{
    spec: ChartRenderSpec;
    /** Decorative chart beneath a state overlay, excluded from cursor sync. */
    underlay?: boolean | undefined;
    hiddenKeys?: ReadonlySet<string> | undefined;
    enableZoom?: boolean | undefined;
    heightClass?: string | undefined;
    heightPx?: number | undefined;
  }>(),
  {
    enableZoom: false,
    heightClass: "h-52",
  },
);

const instanceId = useId();
const readingHelpId = useId();
const hostRef = useTemplateRef<HTMLDivElement>("host");
const canvasRef = useTemplateRef<HTMLDivElement>("canvas");

const zoomRange = ref<ChartZoomRange | undefined>(undefined);
const selectionBox = ref<
  { left: number; width: number; top: number; height: number } | undefined
>(undefined);
const syncCursor = ref<
  { left: number; top: number; height: number } | undefined
>(undefined);

const chart = shallowRef<EnokiChartInstance | undefined>(undefined);
const inNearBuffer = ref(false);
let themeVersion = ref(0);
let stopResizeObserver: (() => void) | undefined;
let stopThemeObserver: (() => void) | undefined;
let stopViewportObserver: (() => void) | undefined;
let stopCursorScope: (() => void) | undefined;
let lastSyncedTime: number | undefined;
let lastPointerType: string | undefined;
let pinnedTouchCursor = false;
let readingTargets: ChartReadingTarget[] | undefined;
let readingPosition: Pick<ChartReadingTarget, "key" | "order"> | undefined;

function disarmTouchCursorDismiss(): void {
  window.removeEventListener(
    "pointerdown",
    handleWindowOutsidePointerDown,
    true,
  );
  window.removeEventListener("blur", handleWindowBlur);
}

function clearTouchCursor(): void {
  const wasPinned = pinnedTouchCursor;
  pinnedTouchCursor = false;
  disarmTouchCursorDismiss();
  if (!wasPinned) return;
  chart.value?.dispatchAction({ type: "hideTip" });
  cursorScope?.broadcast(instanceId, undefined);
}

function armTouchCursorDismiss(): void {
  if (pinnedTouchCursor) return;
  pinnedTouchCursor = true;
  window.addEventListener("pointerdown", handleWindowOutsidePointerDown, true);
  window.addEventListener("blur", handleWindowBlur);
}

function handleWindowOutsidePointerDown(event: PointerEvent): void {
  if (!pinnedTouchCursor) return;
  const host = hostRef.value;
  const target = event.target;
  if (host !== null && target instanceof Node && host.contains(target)) {
    return;
  }
  clearTouchCursor();
}

function handleWindowBlur(): void {
  clearTouchCursor();
}

const cursorScope = useCursorSyncScope();

const timeWindow = computed(() =>
  props.spec.kind === "series"
    ? getSeriesTimeWindow(props.spec.data)
    : undefined,
);

type GridBounds = {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
};

let cachedGridBounds: GridBounds | undefined;

function probeAxisEdge(
  instance: EnokiChartInstance,
  fixedCoord: number,
  low: number,
  high: number,
  axis: "x" | "y",
  wantMin: boolean,
): number {
  let lo = low;
  let hi = high;
  for (let step = 0; step < 10; step += 1) {
    const mid = (lo + hi) / 2;
    const inside = instance.containPixel(
      "grid",
      axis === "x" ? [mid, fixedCoord] : [fixedCoord, mid],
    );
    if (wantMin) {
      if (inside) hi = mid;
      else lo = mid;
    } else {
      if (inside) lo = mid;
      else hi = mid;
    }
  }
  return Math.round(wantMin ? hi : lo);
}

function measureGridBounds(): GridBounds | undefined {
  const instance = chart.value;
  const host = canvasRef.value;
  if (instance === undefined || host === null) return undefined;
  const width = host.clientWidth;
  const height = host.clientHeight;
  if (width <= 0 || height <= 0) return undefined;
  const probeX = Math.round(width * 0.55);
  const probeY = Math.round(height * 0.45);
  if (!instance.containPixel("grid", [probeX, probeY])) return undefined;
  const left = probeAxisEdge(instance, probeY, 0, probeX, "x", true);
  const right = probeAxisEdge(instance, probeY, probeX, width, "x", false);
  const top = probeAxisEdge(instance, probeX, 0, probeY, "y", true);
  const bottom = probeAxisEdge(instance, probeX, probeY, height, "y", false);
  cachedGridBounds = { left, right, top, bottom };
  return cachedGridBounds;
}

function buildOption(): EnokiChartOption {
  // Touch themeVersion so theme token changes trigger recomputation.
  void themeVersion.value;
  const theme = resolveChartTheme(hostRef.value);
  const hidden = props.hiddenKeys ?? new Set<string>();
  switch (props.spec.kind) {
    case "series":
      return buildSeriesOption(
        props.spec.data,
        theme,
        hidden,
        props.enableZoom ? zoomRange.value : undefined,
      );
    case "comparison":
      return buildComparisonOption(props.spec.data, theme, hidden);
    default: {
      const exhaustive: never = props.spec;
      return exhaustive;
    }
  }
}

function renderSyncCursor(at: number | undefined): void {
  lastSyncedTime = at;
  const instance = chart.value;
  if (
    at === undefined ||
    props.underlay ||
    instance === undefined ||
    props.spec.kind !== "series"
  ) {
    syncCursor.value = undefined;
    return;
  }
  const bounds = cachedGridBounds ?? measureGridBounds();
  if (bounds === undefined) {
    syncCursor.value = undefined;
    return;
  }
  const rawX = instance.convertToPixel({ xAxisIndex: 0 }, at);
  if (
    typeof rawX !== "number" ||
    !Number.isFinite(rawX) ||
    rawX < bounds.left ||
    rawX > bounds.right
  ) {
    syncCursor.value = undefined;
    return;
  }
  syncCursor.value = {
    left: rawX,
    top: bounds.top,
    height: Math.max(0, bounds.bottom - bounds.top),
  };
}

function syncOption(): void {
  const instance = chart.value;
  if (instance === undefined) return;
  updateChartReadings(instance, () => {
    instance.setOption(buildOption(), {
      notMerge: false,
      // Replay and retries can replace a Cartesian chart with a donut or change the axis bounds.
      // Apply synchronously so replaceMerge never leaves axis models unbound before ECharts tooltip refresh timers fire.
      replaceMerge: ["series", "grid", "xAxis", "yAxis"],
      lazyUpdate: false,
    });
  });
  cachedGridBounds = undefined;
  if (lastSyncedTime !== undefined) {
    requestAnimationFrame(() => renderSyncCursor(lastSyncedTime));
  }
}

function extractPointerTimestamp(
  instance: EnokiChartInstance,
  localX: number,
  localY: number,
): number | undefined {
  if (props.spec.kind !== "series") return undefined;
  const bounds = cachedGridBounds ?? measureGridBounds();
  if (bounds === undefined) return undefined;
  if (localX < bounds.left || localX > bounds.right) return undefined;
  const converted = instance.convertFromPixel(
    { xAxisIndex: 0 },
    localX,
  ) as unknown;
  if (typeof converted === "number" && Number.isFinite(converted)) {
    return converted;
  }
  if (
    Array.isArray(converted) &&
    typeof converted[0] === "number" &&
    Number.isFinite(converted[0])
  ) {
    return converted[0];
  }
  void localY;
  return undefined;
}

function mountChart(): void {
  const target = canvasRef.value;
  if (target === null || chart.value !== undefined) return;
  const instance = createEChart(target);
  chart.value = instance;

  instance.on("updateAxisPointer", (rawEvent) => {
    if (props.spec.kind !== "series" || cursorScope === undefined) return;
    const event = rawEvent as {
      axesInfo?: ReadonlyArray<{ value?: unknown }>;
    };
    const axisVal = event.axesInfo?.[0]?.value;
    if (typeof axisVal === "number" && Number.isFinite(axisVal)) {
      cursorScope.broadcast(instanceId, axisVal);
    }
  });

  instance.on("globalout", () => {
    if (lastPointerType === "touch" || pinnedTouchCursor) return;
    cursorScope?.broadcast(instanceId, undefined);
  });

  stopResizeObserver = observeChartResize(target, () => {
    updateChartReadings(instance, () => instance.resize());
    cachedGridBounds = undefined;
    if (lastSyncedTime !== undefined) renderSyncCursor(lastSyncedTime);
  });

  syncOption();
  target.style.touchAction = "pan-y";
  for (const child of target.querySelectorAll<HTMLElement>("div, canvas")) {
    child.style.touchAction = "pan-y";
  }
}

function disposeChart(): void {
  stopResizeObserver?.();
  stopResizeObserver = undefined;
  clearTouchCursor();
  clearKeyboardReading();
  const instance = chart.value;
  if (instance !== undefined) {
    instance.dispose();
    chart.value = undefined;
  }
  cachedGridBounds = undefined;
  syncCursor.value = undefined;
}

// Reset active zoom when switching to a different block, or when the window moves past it.
watch(
  () => props.spec.data.blockId,
  () => {
    zoomRange.value = undefined;
    clearKeyboardReading();
  },
  { flush: "sync" },
);

watch(
  timeWindow,
  (nextWindow) => {
    if (zoomRange.value === undefined || nextWindow === undefined) return;
    if (
      zoomRange.value.endValue < nextWindow.from ||
      zoomRange.value.startValue > nextWindow.to
    ) {
      zoomRange.value = undefined;
    }
  },
  { flush: "sync" },
);

watch(
  [
    () => props.spec,
    () => props.hiddenKeys,
    () => props.underlay,
    () => props.enableZoom,
    themeVersion,
  ],
  () => {
    if (chart.value !== undefined) syncOption();
  },
  { flush: "post" },
);

onMounted(() => {
  const element = hostRef.value;
  if (element === null) return;
  stopViewportObserver = observeChartViewport(element, {
    onEnterBuffer() {
      inNearBuffer.value = true;
      mountChart();
    },
    onExitFarBuffer() {
      inNearBuffer.value = false;
      disposeChart();
    },
  });
});

if (cursorScope !== undefined) {
  stopCursorScope = cursorScope.register({
    id: instanceId,
    getWindow: () => (props.underlay ? undefined : timeWindow.value),
    onSyncTime: renderSyncCursor,
  });
}

stopThemeObserver = observeThemeTokens(() => {
  themeVersion.value += 1;
});

onUnmounted(() => {
  stopCursorScope?.();
  stopViewportObserver?.();
  stopThemeObserver?.();
  disposeChart();
});

// Desktop mouse horizontal brush-zoom and mobile touch horizontal scrub / tap tooltip.
type DragState =
  | {
      readonly kind: "mouse-zoom";
      readonly startX: number;
      currentX: number;
      active: boolean;
      readonly bounds: GridBounds;
    }
  | {
      readonly kind: "touch-scrub";
      readonly startX: number;
      readonly startY: number;
      scrubbing: boolean;
      readonly bounds: GridBounds;
    };

let activeDrag: DragState | undefined;

function resetZoom(): void {
  zoomRange.value = undefined;
  const instance = chart.value;
  if (instance === undefined) return;
  instance.dispatchAction({ type: "dataZoom", start: 0, end: 100 });
  syncOption();
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function hideKeyboardTooltip(): void {
  chart.value?.dispatchAction({
    type: "updateAxisPointer",
    currTrigger: "leave",
  });
  chart.value?.dispatchAction({ type: "hideTip" });
  cursorScope?.broadcast(instanceId, undefined);
}

function clearKeyboardReading(): void {
  readingTargets = undefined;
  if (readingPosition === undefined) return;
  readingPosition = undefined;
  hideKeyboardTooltip();
}

function keyboardReadingTargets(
  instance: EnokiChartInstance,
): ChartReadingTarget[] {
  const zoom = zoomRange.value;
  const range =
    zoom === undefined
      ? timeWindow.value
      : { from: zoom.startValue, to: zoom.endValue };
  return (readingTargets ??= getChartReadingTargets(instance, range));
}

function showKeyboardReading(
  instance: EnokiChartInstance,
  { key, order, seriesIndex, dataIndex }: ChartReadingTarget,
): void {
  readingPosition = { key, order };
  instance.dispatchAction({ type: "showTip", seriesIndex, dataIndex });
}

function updateChartReadings(
  instance: EnokiChartInstance,
  update: () => void,
): void {
  readingTargets = undefined;
  const position = readingPosition;
  if (position !== undefined) hideKeyboardTooltip();
  update();
  if (position === undefined) return;

  // Resizing and new data can change the rendered indices for the same reading.
  const target = keyboardReadingTargets(instance).find(
    ({ key }) => key === position.key,
  );
  if (target !== undefined) showKeyboardReading(instance, target);
}

function handleChartKeydown(event: KeyboardEvent): void {
  if (props.underlay || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === "Escape" && readingPosition !== undefined) {
    event.preventDefault();
    event.stopPropagation();
    clearKeyboardReading();
    return;
  }

  const steps: Readonly<Record<string, number>> = {
    Enter: 0,
    ArrowLeft: -1,
    ArrowUp: -1,
    ArrowRight: 1,
    ArrowDown: 1,
  };
  const instance = chart.value;
  if (!Object.hasOwn(steps, event.key) || instance === undefined) return;
  const step = steps[event.key]!;

  const targets = keyboardReadingTargets(instance);
  if (targets.length === 0) return;

  event.preventDefault();
  const lastIndex = targets.length - 1;
  let index = step < 0 ? lastIndex : 0;
  const position = readingPosition;
  if (position !== undefined) {
    const current = targets.findIndex(({ key }) => key === position.key);
    if (current >= 0) {
      index = current + step;
    } else {
      // When the old reading is no longer drawn, continue from its position.
      const next = targets.findIndex(({ order }) => order >= position.order);
      const insertionIndex = next >= 0 ? next : targets.length;
      index = step < 0 ? insertionIndex - 1 : insertionIndex;
    }
  }
  showKeyboardReading(instance, targets[clamp(index, 0, lastIndex)]!);
}

function handlePointerDown(event: PointerEvent): void {
  lastPointerType = event.pointerType;
  if (event.pointerType !== "touch" && pinnedTouchCursor) {
    pinnedTouchCursor = false;
    disarmTouchCursorDismiss();
  }
  const instance = chart.value;
  const target = canvasRef.value;
  if (instance === undefined || target === null) return;
  const rect = target.getBoundingClientRect();
  const localX = event.clientX - rect.left;
  const localY = event.clientY - rect.top;
  const bounds = cachedGridBounds ?? measureGridBounds();
  if (bounds === undefined) return;

  if (
    props.enableZoom &&
    props.spec.kind === "series" &&
    event.pointerType === "mouse" &&
    event.button === 0 &&
    instance.containPixel("grid", [localX, localY])
  ) {
    activeDrag = {
      kind: "mouse-zoom",
      startX: clamp(localX, bounds.left, bounds.right),
      currentX: clamp(localX, bounds.left, bounds.right),
      active: false,
      bounds,
    };
    window.addEventListener("pointermove", handleWindowPointerMove);
    window.addEventListener("pointerup", handleWindowPointerUp);
    window.addEventListener("pointercancel", handleWindowPointerCancel);
    return;
  }

  if (event.pointerType === "touch") {
    activeDrag = {
      kind: "touch-scrub",
      startX: localX,
      startY: localY,
      scrubbing: false,
      bounds,
    };
    window.addEventListener("pointermove", handleWindowPointerMove, {
      passive: true,
    });
    window.addEventListener("pointerup", handleWindowPointerUp, {
      passive: true,
    });
    window.addEventListener("pointercancel", handleWindowPointerCancel, {
      passive: true,
    });
  }
}

function cleanupWindowDrag(): void {
  window.removeEventListener("pointermove", handleWindowPointerMove);
  window.removeEventListener("pointerup", handleWindowPointerUp);
  window.removeEventListener("pointercancel", handleWindowPointerCancel);
}

function handleWindowPointerMove(event: PointerEvent): void {
  const target = canvasRef.value;
  const instance = chart.value;
  if (activeDrag === undefined || target === null || instance === undefined) {
    return;
  }
  const rect = target.getBoundingClientRect();
  const localX = event.clientX - rect.left;
  const localY = event.clientY - rect.top;

  if (activeDrag.kind === "mouse-zoom") {
    const clampedX = clamp(
      localX,
      activeDrag.bounds.left,
      activeDrag.bounds.right,
    );
    activeDrag.currentX = clampedX;
    if (Math.abs(clampedX - activeDrag.startX) >= 6) {
      activeDrag.active = true;
    }
    if (activeDrag.active) {
      const left = Math.min(activeDrag.startX, activeDrag.currentX);
      const width = Math.abs(activeDrag.currentX - activeDrag.startX);
      selectionBox.value = {
        left,
        width,
        top: activeDrag.bounds.top,
        height: Math.max(0, activeDrag.bounds.bottom - activeDrag.bounds.top),
      };
    }
    return;
  }

  const dx = localX - activeDrag.startX;
  const dy = localY - activeDrag.startY;
  if (
    !activeDrag.scrubbing &&
    Math.abs(dx) > 6 &&
    Math.abs(dx) > Math.abs(dy)
  ) {
    activeDrag.scrubbing = true;
  }
  if (activeDrag.scrubbing) {
    const clampedX = clamp(
      localX,
      activeDrag.bounds.left,
      activeDrag.bounds.right,
    );
    const clampedY = clamp(
      localY,
      activeDrag.bounds.top,
      activeDrag.bounds.bottom,
    );
    instance.dispatchAction({ type: "showTip", x: clampedX, y: clampedY });
    const ts = extractPointerTimestamp(instance, clampedX, clampedY);
    if (ts !== undefined) {
      armTouchCursorDismiss();
      cursorScope?.broadcast(instanceId, ts);
    }
  }
}

function handleWindowPointerUp(event: PointerEvent): void {
  const drag = activeDrag;
  activeDrag = undefined;
  selectionBox.value = undefined;
  cleanupWindowDrag();
  const target = canvasRef.value;
  const instance = chart.value;
  if (drag === undefined || target === null || instance === undefined) return;

  if (drag.kind === "mouse-zoom") {
    if (!drag.active) return;
    const leftX = Math.min(drag.startX, drag.currentX);
    const rightX = Math.max(drag.startX, drag.currentX);
    const startValue = extractPointerTimestamp(
      instance,
      leftX,
      drag.bounds.top,
    );
    const endValue = extractPointerTimestamp(instance, rightX, drag.bounds.top);
    if (
      startValue !== undefined &&
      endValue !== undefined &&
      endValue > startValue
    ) {
      zoomRange.value = { startValue, endValue };
      instance.dispatchAction({ type: "dataZoom", startValue, endValue });
      syncOption();
    }
    return;
  }

  const rect = target.getBoundingClientRect();
  const localX = event.clientX - rect.left;
  const localY = event.clientY - rect.top;
  const dx = localX - drag.startX;
  const dy = localY - drag.startY;
  if (!drag.scrubbing && Math.abs(dx) <= 8 && Math.abs(dy) <= 8) {
    const clampedX = clamp(localX, drag.bounds.left, drag.bounds.right);
    const clampedY = clamp(localY, drag.bounds.top, drag.bounds.bottom);
    if (instance.containPixel("grid", [clampedX, clampedY])) {
      instance.dispatchAction({ type: "showTip", x: clampedX, y: clampedY });
      const ts = extractPointerTimestamp(instance, clampedX, clampedY);
      if (ts !== undefined) {
        armTouchCursorDismiss();
        cursorScope?.broadcast(instanceId, ts);
      }
    }
  }
}

function handleWindowPointerCancel(): void {
  activeDrag = undefined;
  selectionBox.value = undefined;
  cleanupWindowDrag();
}

function handleHostPointerMove(event: PointerEvent): void {
  lastPointerType = event.pointerType;
  if (event.pointerType !== "touch" && pinnedTouchCursor) {
    pinnedTouchCursor = false;
    disarmTouchCursorDismiss();
  }
}

function handlePointerLeave(event: PointerEvent): void {
  // Touch interactions emit pointerleave right on finger lift; keep the synced cursor until outside tap or blur.
  if (event.pointerType === "touch" || pinnedTouchCursor) return;
  cursorScope?.broadcast(instanceId, undefined);
}

watch(
  () => props.underlay,
  (underlay) => {
    if (!underlay) return;
    handleWindowPointerCancel();
    clearKeyboardReading();
    clearTouchCursor();
    renderSyncCursor(undefined);
  },
);

onUnmounted(() => {
  cleanupWindowDrag();
  disarmTouchCursorDismiss();
});
</script>

<template>
  <div
    ref="host"
    class="relative w-full min-w-0 select-none"
    :class="[
      heightPx === undefined ? heightClass : undefined,
      { '[--color-line:var(--color-chart-grid)]': underlay },
    ]"
    :style="heightPx !== undefined ? { height: `${heightPx}px` } : undefined"
    @pointermove="handleHostPointerMove"
    @pointerleave="handlePointerLeave"
  >
    <div
      ref="canvas"
      class="h-full w-full touch-pan-y focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-action"
      :tabindex="underlay ? undefined : 0"
      :role="underlay ? undefined : 'group'"
      :aria-label="underlay ? undefined : '图表读数'"
      :aria-describedby="underlay ? undefined : readingHelpId"
      @focus="mountChart"
      @blur="clearKeyboardReading"
      @keydown="handleChartKeydown"
      @pointerdown="handlePointerDown"
    />
    <p v-if="!underlay" :id="readingHelpId" class="sr-only">
      按 Enter 键查看读数，按方向键切换，按 Esc 键关闭。
    </p>
    <div
      v-if="selectionBox"
      data-zoom-selection
      aria-hidden="true"
      class="pointer-events-none absolute border-x border-ink/45 bg-ink/10"
      :style="{
        left: `${selectionBox.left}px`,
        width: `${selectionBox.width}px`,
        top: `${selectionBox.top}px`,
        height: `${selectionBox.height}px`,
      }"
    />
    <div
      v-if="syncCursor"
      data-sync-cursor
      aria-hidden="true"
      class="pointer-events-none absolute border-l border-dashed border-ink/50"
      :style="{
        left: `${syncCursor.left}px`,
        top: `${syncCursor.top}px`,
        height: `${syncCursor.height}px`,
      }"
    />
    <button
      v-if="enableZoom && zoomRange !== undefined"
      type="button"
      class="absolute top-1.5 right-2 z-10 cursor-pointer rounded border border-line bg-panel/95 px-2 py-0.5 text-[11px] font-medium text-action shadow-xs hover:border-ink/40 hover:bg-paper focus-visible:ring-2 focus-visible:ring-action/50"
      @click="resetZoom"
    >
      重置缩放
    </button>
  </div>
</template>

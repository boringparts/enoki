import {
  BarChart,
  LineChart,
  PieChart,
  type BarSeriesOption,
  type LineSeriesOption,
  type PieSeriesOption,
} from "echarts/charts";
import {
  DataZoomInsideComponent,
  GridComponent,
  MarkLineComponent,
  TooltipComponent,
  type DataZoomComponentOption,
  type GridComponentOption,
  type MarkLineComponentOption,
  type TooltipComponentOption,
} from "echarts/components";
import {
  init,
  registerAction,
  use,
  type ComposeOption,
  type EChartsType,
} from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";

import type { ChartTimeWindow } from "./types.ts";

export type EnokiChartOption = ComposeOption<
  | LineSeriesOption
  | BarSeriesOption
  | PieSeriesOption
  | GridComponentOption
  | TooltipComponentOption
  | MarkLineComponentOption
  | DataZoomComponentOption
>;

export type EnokiChartInstance = EChartsType;

export type ChartThemePalette = {
  readonly paper: string;
  readonly panel: string;
  readonly line: string;
  readonly ink: string;
  readonly muted: string;
  readonly action: string;
  readonly fontFamily: string;
  readonly fontSize: number;
  readonly palette: readonly string[];
  readonly stalePalette: readonly string[];
  readonly unallocated: string;
  readonly staleUnallocated: string;
};

use([
  LineChart,
  BarChart,
  PieChart,
  GridComponent,
  TooltipComponent,
  MarkLineComponent,
  DataZoomInsideComponent,
  CanvasRenderer,
]);

export type ChartReadingTarget = {
  key: number | string;
  order: number;
  seriesIndex: number;
  dataIndex: number;
};
type ReadChartTargets = {
  range?: ChartTimeWindow | undefined;
  receive: (targets: ChartReadingTarget[]) => void;
};

// The action receives the processed series, including any ECharts downsampling.
const readChartTargets = "enokiReadChartTargets";
registerAction({ type: readChartTargets, update: "none" }, (action, model) => {
  const { range, receive } = action as typeof action & ReadChartTargets;
  const targets = new Map<number, ChartReadingTarget>();
  model.eachSeries((series) => {
    if (series.get("silent")) return;
    const data = series.getData();
    for (let index = 0; index < data.count(); index += 1) {
      const item: unknown = data.getRawDataItem(index);
      const reading =
        item !== null && typeof item === "object" && "value" in item
          ? item.value
          : item;
      const dataIndex = data.getRawIndex(index);
      const [position, value]: [unknown, unknown] = Array.isArray(reading)
        ? [reading[0], reading[1]]
        : [dataIndex, reading];
      if (typeof position !== "number" || !Number.isFinite(value)) continue;
      if (range && (position < range.from || position > range.to)) continue;
      if (targets.has(position)) continue;
      targets.set(position, {
        key: Array.isArray(reading) ? position : data.getId(index),
        order: position,
        seriesIndex: series.seriesIndex,
        dataIndex,
      });
    }
  });
  receive([...targets.values()].sort((a, b) => a.order - b.order));
});

/** Returns one tooltip anchor per displayed time or category in reading order. */
export function getChartReadingTargets(
  instance: EnokiChartInstance,
  range?: ChartTimeWindow,
): ChartReadingTarget[] {
  let targets: ChartReadingTarget[] = [];
  instance.dispatchAction(
    {
      type: readChartTargets,
      range,
      receive: (readings: ChartReadingTarget[]) => {
        targets = readings;
      },
    },
    { silent: true },
  );
  return targets;
}

const defaultPalette = [
  "#26633f",
  "#245d91",
  "#9a4c33",
  "#76568d",
  "#705700",
  "#2a6f73",
  "#7f4f24",
  "#475569",
] as const;

const defaultStalePalette = [
  "#5e6670",
  "#7a828c",
  "#969ea8",
  "#464d56",
  "#b2bac4",
  "#6b7280",
] as const;

const darkPalette = [
  "#79cfa4",
  "#81baf7",
  "#f4a487",
  "#cbb0ed",
  "#e4c56f",
  "#78cad0",
  "#e9b48a",
  "#b7b7b7",
] as const;

const darkStalePalette = [
  "#aaaaaa",
  "#929292",
  "#bdbdbd",
  "#828282",
  "#b2b2b2",
  "#989898",
] as const;

function readCssVar(
  styles: CSSStyleDeclaration,
  name: string,
  fallback: string,
): string {
  const value = styles.getPropertyValue(name).trim();
  return value || fallback;
}

/** Reads `@theme` CSS tokens and the chart host's line color and typography. */
export function resolveChartTheme(
  element?: HTMLElement | null,
): ChartThemePalette {
  if (typeof document === "undefined") {
    return {
      paper: "#f7f7f7",
      panel: "#ffffff",
      line: "#dedede",
      ink: "#171717",
      muted: "#555555",
      action: "#262626",
      fontFamily: "ui-sans-serif, system-ui, sans-serif",
      fontSize: 12,
      palette: defaultPalette,
      stalePalette: defaultStalePalette,
      unallocated: "#cbd5e1",
      staleUnallocated: "#b2bac4",
    };
  }
  const root = document.documentElement;
  const dark = root.dataset.theme === "dark";
  const rootStyles = getComputedStyle(root);
  const hostStyles = element ? getComputedStyle(element) : rootStyles;
  const parsedSize = Number.parseFloat(hostStyles.fontSize);
  return {
    paper: readCssVar(rootStyles, "--color-paper", "#f7f7f7"),
    panel: readCssVar(rootStyles, "--color-panel", "#ffffff"),
    line: readCssVar(hostStyles, "--color-line", "#dedede"),
    ink: readCssVar(rootStyles, "--color-ink", "#171717"),
    muted: readCssVar(rootStyles, "--color-muted", "#555555"),
    action: readCssVar(rootStyles, "--color-action", "#262626"),
    fontFamily: hostStyles.fontFamily || "ui-sans-serif, system-ui, sans-serif",
    fontSize: Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : 12,
    palette: dark ? darkPalette : defaultPalette,
    stalePalette: dark ? darkStalePalette : defaultStalePalette,
    unallocated: dark ? "#c4c4c4" : "#cbd5e1",
    staleUnallocated: dark ? "#a8a8a8" : "#b2bac4",
  };
}

export function pickChartColor(
  index: number,
  stale: boolean,
  theme: ChartThemePalette,
): string {
  const colors = stale ? theme.stalePalette : theme.palette;
  return colors[index % colors.length]!;
}

export function createEChart(container: HTMLElement): EChartsType {
  return init(container, undefined, {
    renderer: "canvas",
  });
}

// Singleton ResizeObserver that batches all container resizes into one rAF pass.
const resizeCallbacks = new Map<Element, () => void>();
const pendingResizeTargets = new Set<Element>();
let sharedResizeObserver: ResizeObserver | undefined;
let resizeRafId: number | undefined;

function flushResizes(): void {
  resizeRafId = undefined;
  const targets = [...pendingResizeTargets];
  pendingResizeTargets.clear();
  for (const target of targets) {
    resizeCallbacks.get(target)?.();
  }
}

function ensureResizeObserver(): ResizeObserver | undefined {
  if (typeof ResizeObserver === "undefined") return undefined;
  if (sharedResizeObserver === undefined) {
    sharedResizeObserver = new ResizeObserver((entries) => {
      let queued = false;
      for (const entry of entries) {
        if (
          entry.contentRect.width > 0 &&
          entry.contentRect.height > 0 &&
          resizeCallbacks.has(entry.target)
        ) {
          pendingResizeTargets.add(entry.target);
          queued = true;
        }
      }
      if (queued && resizeRafId === undefined) {
        resizeRafId = requestAnimationFrame(flushResizes);
      }
    });
  }
  return sharedResizeObserver;
}

/** Registers a chart container on the module-level batched ResizeObserver. */
export function observeChartResize(
  element: HTMLElement,
  onResize: () => void,
): () => void {
  const observer = ensureResizeObserver();
  if (observer === undefined) return () => {};
  resizeCallbacks.set(element, onResize);
  observer.observe(element);
  return () => {
    resizeCallbacks.delete(element);
    pendingResizeTargets.delete(element);
    observer.unobserve(element);
    if (resizeCallbacks.size === 0 && resizeRafId !== undefined) {
      cancelAnimationFrame(resizeRafId);
      resizeRafId = undefined;
    }
  };
}

// Shared theme mutation observer so token changes resync mounted charts.
const themeListeners = new Set<() => void>();
let rootThemeObserver: MutationObserver | undefined;
let colorSchemeQuery: MediaQueryList | undefined;
let lastThemeSignature: string | undefined;

const observedThemeTokens = [
  "--color-paper",
  "--color-panel",
  "--color-line",
  "--color-ink",
  "--color-muted",
  "--color-action",
] as const;

function readThemeSignature(): string {
  const styles = getComputedStyle(document.documentElement);
  return [
    ...observedThemeTokens.map((name) => styles.getPropertyValue(name).trim()),
    styles.fontFamily,
    styles.fontSize,
  ].join("\u0000");
}

function notifyThemeListeners(): void {
  for (const listener of themeListeners) listener();
}

/**
 * Reconfigures charts only when resolved theme tokens actually change. Modal
 * scroll locking mutates root inline styles (for example `--scrollbar-width`),
 * which must not invalidate every mounted chart.
 */
function notifyThemeChange(): void {
  const next = readThemeSignature();
  if (next === lastThemeSignature) return;
  lastThemeSignature = next;
  notifyThemeListeners();
}

export function observeThemeTokens(listener: () => void): () => void {
  themeListeners.add(listener);
  if (typeof document !== "undefined" && rootThemeObserver === undefined) {
    lastThemeSignature = readThemeSignature();
    rootThemeObserver = new MutationObserver(notifyThemeChange);
    rootThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class", "data-theme"],
    });
    if (typeof window !== "undefined" && "matchMedia" in window) {
      colorSchemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
      colorSchemeQuery.addEventListener("change", notifyThemeChange);
    }
  }
  return () => {
    themeListeners.delete(listener);
    if (themeListeners.size === 0) {
      rootThemeObserver?.disconnect();
      rootThemeObserver = undefined;
      colorSchemeQuery?.removeEventListener("change", notifyThemeChange);
      colorSchemeQuery = undefined;
      lastThemeSignature = undefined;
    }
  };
}

export function escapeChartHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Formats an epoch millisecond timestamp as `YYYY-MM-DD HH:mm:ss` in UTC. */
export function formatUtcTimestamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

export function formatUtcShortTime(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

export type TooltipCardRow = {
  readonly color?: string | undefined;
  readonly label: string;
  readonly valueText: string;
  readonly valueTitle?: string | undefined;
};

/** Renders a bounded Tailwind HTML tooltip card consuming active `@theme` tokens. */
export function renderTooltipCardHtml(
  headerHtml: string,
  rows: readonly TooltipCardRow[],
  theme: ChartThemePalette,
): string {
  const rowsHtml = rows
    .map((row) => {
      const absoluteValue =
        row.valueTitle === undefined ? "" : escapeChartHtml(row.valueTitle);
      const title = absoluteValue ? ` title="${absoluteValue}"` : "";
      const deadline = absoluteValue
        ? `<span class="block text-[11px]" style="color:${escapeChartHtml(theme.muted)}">${absoluteValue}</span>`
        : "";
      const swatch = row.color
        ? `<span class="inline-block size-2 shrink-0 rounded-full" style="background-color:${escapeChartHtml(row.color)}"></span>`
        : "";
      return `<div class="flex items-baseline justify-between gap-4"><span class="inline-flex min-w-0 items-center gap-1.5" style="color:${escapeChartHtml(theme.muted)}">${swatch}<span class="truncate">${escapeChartHtml(row.label)}</span></span><span class="shrink-0 text-right font-medium tabular-nums" style="color:${escapeChartHtml(theme.ink)}"><span${title}>${escapeChartHtml(row.valueText)}</span>${deadline}</span></div>`;
    })
    .join("");
  return `<div role="tooltip" data-chart-tooltip class="min-w-40 max-w-72 space-y-1.5 rounded-lg border px-2.5 py-2 text-xs shadow-md" style="background:${escapeChartHtml(theme.panel)};border-color:${escapeChartHtml(theme.line)};color:${escapeChartHtml(theme.ink)};font-family:${escapeChartHtml(theme.fontFamily)}">${headerHtml}<div class="space-y-1">${rowsHtml}</div></div>`;
}

export function baseHtmlTooltipOptions(): Pick<
  TooltipComponentOption,
  | "confine"
  | "appendToBody"
  | "renderMode"
  | "backgroundColor"
  | "borderWidth"
  | "padding"
  | "extraCssText"
> {
  return {
    confine: true,
    appendToBody: false,
    renderMode: "html",
    backgroundColor: "transparent",
    borderWidth: 0,
    padding: 0,
    extraCssText: "box-shadow:none;",
  };
}

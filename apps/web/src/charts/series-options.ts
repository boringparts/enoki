import { formatUnitValue } from "@enoki/core";
import type { BarSeriesOption, LineSeriesOption } from "echarts/charts";
import type {
  DataZoomComponentOption,
  MarkLineComponentOption,
} from "echarts/components";

import { formatReading } from "../blocks/unit-format.ts";
import { isSeriesLineAvailable } from "./chart-data.ts";
import {
  baseHtmlTooltipOptions,
  escapeChartHtml,
  formatUtcShortTime,
  formatUtcTimestamp,
  pickChartColor,
  renderTooltipCardHtml,
  type ChartThemePalette,
  type EnokiChartOption,
  type TooltipCardRow,
} from "./echarts-runtime.ts";
import type {
  ChartLegendItem,
  ChartTimeWindow,
  ChartZoomRange,
  SeriesChartInput,
  SeriesChartLine,
} from "./types.ts";

export function seriesLineKey(line: SeriesChartLine, index: number): string {
  return `${index}:${line.nodeId}:${line.metricKey}:${line.direction ?? ""}:${line.label}`;
}

export function isBucketedSeries(spec: SeriesChartInput): boolean {
  return (
    spec.bucketSeconds !== undefined ||
    spec.lines.some(
      (line) => line.buckets !== undefined && line.points === undefined,
    )
  );
}

/** Resolves the effective `[from, to]` time window in epoch milliseconds. */
export function getSeriesTimeWindow(
  spec: SeriesChartInput,
): ChartTimeWindow | undefined {
  if (spec.from !== undefined && spec.to !== undefined && spec.to > spec.from) {
    return { from: spec.from, to: spec.to };
  }
  let minTs = Infinity;
  let maxTs = -Infinity;
  for (const line of spec.lines) {
    for (const [ts] of line.points ?? []) {
      if (ts < minTs) minTs = ts;
      if (ts > maxTs) maxTs = ts;
    }
    for (const [bFrom, bTo] of line.buckets ?? []) {
      if (bFrom < minTs) minTs = bFrom;
      if (bTo > maxTs) maxTs = bTo;
    }
  }
  if (!Number.isFinite(minTs) || !Number.isFinite(maxTs)) {
    const to = spec.to ?? spec.at;
    if (to === undefined || spec.windowSeconds === undefined) return undefined;
    const from = Math.max(
      -8_640_000_000_000_000,
      to - spec.windowSeconds * 1000,
    );
    return from < to ? { from, to } : undefined;
  }
  if (minTs === maxTs) {
    const halfSpan = (spec.windowSeconds ?? 2) * 500;
    return { from: minTs - halfSpan, to: maxTs + halfSpan };
  }
  return { from: minTs, to: maxTs };
}

export function getSeriesLegendItems(
  spec: SeriesChartInput,
  theme: ChartThemePalette,
): ChartLegendItem[] {
  return spec.lines.map((line, index) => ({
    key: seriesLineKey(line, index),
    label: line.label,
    color: pickChartColor(index, spec.stale, theme),
    missing: !isSeriesLineAvailable(line),
  }));
}

type LineSampleLookup = {
  readonly line: SeriesChartLine;
  readonly color: string;
  readonly byTimestamp: Map<
    number,
    {
      readonly rawValue: number | null;
      readonly from?: number;
      readonly to?: number;
    }
  >;
};

function signedPlotValue(
  value: number | null,
  relation: SeriesChartInput["relation"],
  direction: SeriesChartLine["direction"],
): number | null {
  if (value === null) return null;
  if (relation === "bidirectional") {
    const magnitude = Math.abs(value);
    return direction === "out" ? -magnitude : magnitude;
  }
  return value;
}

function buildTooltipHtml(
  anchorTs: number,
  bucketRange: { readonly from: number; readonly to: number } | undefined,
  visibleLookups: readonly LineSampleLookup[],
  spec: SeriesChartInput,
  theme: ChartThemePalette,
): string {
  const startText = formatUtcTimestamp(
    bucketRange ? bucketRange.from : anchorTs,
  );
  const rangeSuffix = bucketRange
    ? (() => {
        const startDate = startText.slice(0, 10);
        const endFull = formatUtcTimestamp(bucketRange.to);
        const endPart =
          endFull.slice(0, 10) === startDate
            ? formatUtcShortTime(bucketRange.to)
            : endFull;
        return ` – ${endPart}`;
      })()
    : "";

  const rows: TooltipCardRow[] = visibleLookups.map(
    ({ line, color, byTimestamp }) => {
      const sample = byTimestamp.get(anchorTs);
      const raw = sample?.rawValue ?? null;
      const reading = formatReading(
        raw !== null && spec.relation === "bidirectional" ? Math.abs(raw) : raw,
        spec.unit,
        spec.at,
      );
      return {
        color,
        label: line.label,
        valueText: reading.text,
        valueTitle: reading.title,
      };
    },
  );
  const headerHtml = `<div class="flex items-center justify-between gap-3 border-b pb-1 text-[11px]" style="border-color:${escapeChartHtml(theme.line)}"><span><span class="font-medium tabular-nums">${escapeChartHtml(startText)}</span>${rangeSuffix ? `<span class="tabular-nums">${escapeChartHtml(rangeSuffix)}</span>` : ""}</span><span style="color:${escapeChartHtml(theme.muted)}">UTC</span></div>`;

  return renderTooltipCardHtml(headerHtml, rows, theme);
}

function computeSeriesYAxisRange(
  relation: SeriesChartInput["relation"],
  bucketed: boolean,
  capacityValue: number | undefined,
  dataMin: number,
  dataMax: number,
): { readonly min: number; readonly max: number } {
  const hasMin = Number.isFinite(dataMin);
  const hasMax = Number.isFinite(dataMax);
  if (relation === "bidirectional") {
    const maxAbsData = Math.max(
      hasMin ? Math.abs(dataMin) : 0,
      hasMax ? Math.abs(dataMax) : 0,
    );
    const bound = Math.max(maxAbsData, capacityValue ?? 0);
    const symmetricBound = bound > 0 ? bound : 1;
    return { min: -symmetricBound, max: symmetricBound };
  }
  if (bucketed || relation === "parts") {
    const cap = capacityValue ?? 0;
    if (!hasMin || !hasMax) {
      return { min: 0, max: cap > 0 ? cap : 1 };
    }
    const resolvedMin = dataMin < 0 ? dataMin : 0;
    const rawMax = Math.max(0, dataMax, cap);
    const resolvedMax = rawMax > resolvedMin ? rawMax : resolvedMin + 1;
    return { min: resolvedMin, max: resolvedMax };
  }
  const baseMin = hasMin ? dataMin : 0;
  const baseMax = hasMax ? dataMax : 1;
  if (capacityValue !== undefined) {
    const resolvedMin = hasMin ? Math.min(baseMin, capacityValue) : 0;
    const resolvedMax = hasMax
      ? Math.max(baseMax, capacityValue)
      : capacityValue > 0
        ? capacityValue
        : 1;
    return {
      min: resolvedMin,
      max: resolvedMax > resolvedMin ? resolvedMax : resolvedMin + 1,
    };
  }
  return { min: baseMin, max: baseMax };
}

/** Builds the ECharts option for a hydrated `series` block. */
export function buildSeriesOption(
  spec: SeriesChartInput,
  theme: ChartThemePalette,
  hiddenKeys: ReadonlySet<string>,
  zoomRange?: ChartZoomRange,
): EnokiChartOption {
  const bucketed = isBucketedSeries(spec);
  const relation = spec.relation ?? "independent";
  const { capacity } = spec;
  const window = getSeriesTimeWindow(spec);
  const hasScale =
    (capacity ?? 0) > 0 || spec.lines.some(isSeriesLineAvailable);

  const visibleLookups: LineSampleLookup[] = [];
  const seriesOptions: Array<LineSeriesOption | BarSeriesOption> = [];

  const inCount = spec.lines.filter((line) => line.direction === "in").length;
  const outCount = spec.lines.filter((line) => line.direction === "out").length;
  const canMirrorStackBars =
    bucketed && relation === "bidirectional" && inCount <= 1 && outCount <= 1;

  for (const [index, line] of spec.lines.entries()) {
    const key = seriesLineKey(line, index);
    const color = pickChartColor(index, spec.stale, theme);
    const hidden = hiddenKeys.has(key);
    const byTimestamp = new Map<
      number,
      {
        readonly rawValue: number | null;
        readonly from?: number;
        readonly to?: number;
      }
    >();

    if (bucketed) {
      const data: Array<[number, number | null]> = [];
      for (const [bFrom, bTo, value] of line.buckets ?? []) {
        const center = (bFrom + bTo) / 2;
        const plotted = signedPlotValue(value, relation, line.direction);
        byTimestamp.set(center, { rawValue: value, from: bFrom, to: bTo });
        data.push([center, plotted]);
      }
      if (!hidden) {
        visibleLookups.push({ line, color, byTimestamp });
      }
      seriesOptions.push({
        id: key,
        name: line.label,
        type: "bar",
        color,
        itemStyle: {
          color,
          borderRadius: relation === "parts" ? 0 : [2, 2, 0, 0],
        },
        ...(relation === "parts"
          ? { stack: "total" }
          : canMirrorStackBars
            ? { stack: "mirror" }
            : {}),
        barMaxWidth: 44,
        data: hidden ? [] : data,
      });
    } else {
      const rawPoints = line.points ?? [];
      const data: Array<
        | [number, number | null]
        | { value: [number, number]; symbol: "circle"; symbolSize: number }
      > = [];
      let nonNullCount = 0;
      for (const [, value] of rawPoints) {
        if (value !== null) nonNullCount += 1;
      }
      const showAllDots = nonNullCount < 3;
      for (let i = 0; i < rawPoints.length; i += 1) {
        const [at, value] = rawPoints[i]!;
        const plotted = signedPlotValue(value, relation, line.direction);
        byTimestamp.set(at, { rawValue: value });
        const prevVal = i > 0 ? rawPoints[i - 1]![1] : null;
        const nextVal = i + 1 < rawPoints.length ? rawPoints[i + 1]![1] : null;
        const isolated =
          plotted !== null && prevVal === null && nextVal === null;
        if (plotted !== null && (showAllDots || isolated)) {
          data.push({
            value: [at, plotted],
            symbol: "circle",
            symbolSize: 5,
          });
        } else {
          data.push([at, plotted]);
        }
      }
      if (!hidden) {
        visibleLookups.push({ line, color, byTimestamp });
      }
      const useArea =
        relation === "parts" ||
        relation === "bidirectional" ||
        spec.lines.length === 1;
      seriesOptions.push({
        id: key,
        name: line.label,
        type: "line",
        color,
        showSymbol: true,
        symbolSize: showAllDots ? 5 : 0,
        connectNulls: false,
        lineStyle: { width: 1.75, color },
        itemStyle: { color },
        ...(relation === "parts" ? { stack: "total" } : {}),
        ...(useArea
          ? {
              areaStyle: {
                color,
                opacity: relation === "parts" ? 0.24 : 0.14,
              },
            }
          : {}),
        ...(data.length > 240 ? { sampling: "lttb" } : {}),
        data: hidden ? [] : data,
      });
    }
  }

  // Keep objective physical capacity reference lines visible even when all lines are toggled off.
  if (capacity !== undefined) {
    const labelText = formatUnitValue(capacity, spec.unit, { at: spec.at });
    const markLineData: NonNullable<MarkLineComponentOption["data"]> =
      relation === "bidirectional" && capacity > 0
        ? [
            { yAxis: capacity },
            {
              yAxis: -capacity,
              label: { position: "insideEndTop", formatter: labelText },
            },
          ]
        : [{ yAxis: capacity }];
    const markLine: MarkLineComponentOption = {
      symbol: ["none", "none"],
      silent: true,
      animation: false,
      lineStyle: {
        color: theme.muted,
        type: "dashed",
        width: 1.25,
      },
      label: {
        show: true,
        position: "insideEndTop",
        formatter: labelText,
        color: theme.muted,
        fontFamily: theme.fontFamily,
        fontSize: 10,
      },
      data: markLineData,
    };
    seriesOptions.push({
      id: "__capacity__",
      name: "容量上限",
      type: "line",
      data: [],
      silent: true,
      tooltip: { show: false },
      markLine,
    });
  }

  const dataZoom: DataZoomComponentOption = {
    type: "inside",
    xAxisIndex: 0,
    filterMode: "none",
    zoomOnMouseWheel: false,
    moveOnMouseMove: false,
    moveOnMouseWheel: false,
    ...(zoomRange !== undefined
      ? { startValue: zoomRange.startValue, endValue: zoomRange.endValue }
      : { start: 0, end: 100 }),
  };

  return {
    useUTC: true,
    animation: false,
    textStyle: {
      color: theme.ink,
      fontFamily: theme.fontFamily,
      fontSize: 11,
    },
    grid: {
      top: 14,
      right: 16,
      bottom: 8,
      left: 8,
      outerBoundsMode: "same",
      outerBoundsContain: "all",
    },
    tooltip: {
      trigger: "axis",
      ...baseHtmlTooltipOptions(),
      axisPointer: {
        type: bucketed ? "shadow" : "line",
        lineStyle: { color: theme.muted, width: 1, type: "dashed" },
      },
      formatter: (rawParams) => {
        const list = Array.isArray(rawParams) ? rawParams : [rawParams];
        if (list.length === 0 || visibleLookups.length === 0) return "";
        const first = list[0] as unknown as { axisValue?: unknown } | undefined;
        const axisValue =
          typeof first?.axisValue === "number" ? first.axisValue : undefined;
        let anchorTs: number | undefined;
        let bestDist = Infinity;
        for (const entry of list) {
          const val = (entry as { value?: unknown }).value;
          const ts =
            Array.isArray(val) && typeof val[0] === "number"
              ? val[0]
              : undefined;
          if (ts === undefined) continue;
          const dist = axisValue === undefined ? 0 : Math.abs(ts - axisValue);
          if (dist < bestDist) {
            bestDist = dist;
            anchorTs = ts;
          }
        }
        if (anchorTs === undefined) return "";
        let bucketRange:
          | { readonly from: number; readonly to: number }
          | undefined;
        if (bucketed) {
          for (const lookup of visibleLookups) {
            const sample = lookup.byTimestamp.get(anchorTs);
            if (sample?.from !== undefined && sample.to !== undefined) {
              bucketRange = { from: sample.from, to: sample.to };
              break;
            }
          }
        }
        return buildTooltipHtml(
          anchorTs,
          bucketRange,
          visibleLookups,
          spec,
          theme,
        );
      },
    },
    xAxis: {
      type: "time",
      ...(window !== undefined ? { min: window.from, max: window.to } : {}),
      axisLine: { lineStyle: { color: theme.line } },
      axisTick: {
        show: window !== undefined,
        lineStyle: { color: theme.line },
      },
      axisLabel: {
        show: window !== undefined,
        color: theme.muted,
        fontFamily: theme.fontFamily,
        fontSize: 11,
        hideOverlap: true,
      },
      splitLine: { show: false },
    },
    yAxis: {
      type: "value",
      min: ({ min, max }) =>
        computeSeriesYAxisRange(relation, bucketed, capacity, min, max).min,
      max: ({ min, max }) =>
        computeSeriesYAxisRange(relation, bucketed, capacity, min, max).max,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        show: hasScale,
        color: theme.muted,
        fontFamily: theme.fontFamily,
        fontSize: 11,
        formatter: (value: number) =>
          formatUnitValue(
            relation === "bidirectional" ? Math.abs(value) : value,
            spec.unit,
            { at: spec.at, compact: true },
          ),
      },
      splitLine: {
        lineStyle: { color: theme.line, type: "dashed" },
      },
    },
    dataZoom: [dataZoom],
    series: seriesOptions,
  };
}

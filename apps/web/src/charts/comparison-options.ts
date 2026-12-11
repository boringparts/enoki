import { formatUnitValue } from "@enoki/core";
import type { BarSeriesOption, PieSeriesOption } from "echarts/charts";

import { formatReading } from "../blocks/unit-format.ts";
import { hasComparisonValues, isMultiMetricItem } from "./chart-data.ts";
import {
  baseHtmlTooltipOptions,
  escapeChartHtml,
  pickChartColor,
  renderTooltipCardHtml,
  type ChartThemePalette,
  type EnokiChartOption,
  type TooltipCardRow,
} from "./echarts-runtime.ts";
import type {
  ChartLegendItem,
  ComparisonChartField,
  ComparisonChartInput,
  ComparisonChartItem,
} from "./types.ts";

export type ComparisonVisualMode =
  | "rank-bar"
  | "parts-donut"
  | "parts-bar"
  | "multi-independent"
  | "multi-parts";

const percentFormat = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 2,
});

const unallocatedKey = "__unallocated__";

export function resolveComparisonMode(
  spec: ComparisonChartInput,
): ComparisonVisualMode {
  const hasFields = (spec.fields?.length ?? 0) > 0;
  const isParts = spec.composition === "parts";
  if (hasFields) {
    return isParts ? "multi-parts" : "multi-independent";
  }
  if (isParts) {
    return spec.items.length <= 8 ? "parts-donut" : "parts-bar";
  }
  return "rank-bar";
}

function unallocatedColor(theme: ChartThemePalette, stale: boolean): string {
  return stale ? theme.staleUnallocated : theme.unallocated;
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function singleItemValue(item: ComparisonChartItem): number | undefined {
  if (isMultiMetricItem(item)) return undefined;
  return isFiniteNumber(item.value) ? item.value : undefined;
}

/** Returns true when a comparison block or any declared field has missing data. */
export function hasIncompleteParts(spec: ComparisonChartInput): boolean {
  if (spec.partial) return true;
  const fields = spec.fields ?? [];
  if (fields.length > 0) {
    return spec.items.some(
      (item) =>
        isMultiMetricItem(item) &&
        fields.some((field) => !isFiniteNumber(item.values[field.key])),
    );
  }
  return spec.items.some(
    (item) => !isMultiMetricItem(item) && !isFiniteNumber(item.value),
  );
}

function singlePartsEntries(spec: ComparisonChartInput): {
  readonly entries: Array<{
    readonly key: string;
    readonly label: string;
    readonly value: number | undefined;
    readonly isUnallocated: boolean;
  }>;
  readonly denominator: number | undefined;
  readonly incomplete: boolean;
} {
  const incomplete = hasIncompleteParts(spec);
  const entries: Array<{
    readonly key: string;
    readonly label: string;
    readonly value: number | undefined;
    readonly isUnallocated: boolean;
  }> = [];
  let sum = 0;
  for (const [index, item] of spec.items.entries()) {
    const value = singleItemValue(item);
    if (value === undefined) {
      entries.push({
        key: `${index}:${item.label}`,
        label: item.label,
        value: undefined,
        isUnallocated: false,
      });
      continue;
    }
    const clamped = Math.max(0, value);
    sum += clamped;
    entries.push({
      key: `${index}:${item.label}`,
      label: item.label,
      value: clamped,
      isUnallocated: false,
    });
  }
  // Never synthesize an "unallocated" slice from `total - sum` while parts are partial or missing.
  if (!incomplete && spec.total !== undefined && spec.total > sum) {
    const remainder = spec.total - sum;
    entries.push({
      key: unallocatedKey,
      label: "未分配",
      value: remainder,
      isUnallocated: true,
    });
    sum += remainder;
  }
  const denominator = incomplete
    ? spec.total !== undefined && spec.total > 0
      ? Math.max(spec.total, sum)
      : undefined
    : sum;
  return { entries, denominator, incomplete };
}

function computeMultiItemRemainder(
  item: Extract<
    ComparisonChartItem,
    { values: Readonly<Record<string, number | null>> }
  >,
  fields: readonly ComparisonChartField[],
): number {
  if (item.total === undefined) return 0;
  let sum = 0;
  for (const field of fields) {
    const val = item.values[field.key];
    if (!isFiniteNumber(val)) return 0;
    sum += Math.max(0, val);
  }
  return Math.max(0, item.total - sum);
}

function multiPartsHasUnallocated(spec: ComparisonChartInput): boolean {
  if (hasIncompleteParts(spec)) return false;
  const fields = spec.fields ?? [];
  return spec.items.some(
    (item) =>
      isMultiMetricItem(item) && computeMultiItemRemainder(item, fields) > 0,
  );
}

export function getComparisonLegendItems(
  spec: ComparisonChartInput,
  theme: ChartThemePalette,
): ChartLegendItem[] {
  const mode = resolveComparisonMode(spec);
  if (mode === "parts-donut") {
    const { entries, denominator } = singlePartsEntries(spec);
    return entries.map((entry, index) => {
      if (entry.value === undefined) {
        return {
          key: entry.key,
          label: entry.label,
          color: pickChartColor(index, spec.stale, theme),
          missing: true,
        };
      }
      const reading = formatReading(entry.value, spec.unit, spec.at);
      const detail =
        denominator !== undefined && denominator > 0
          ? `${reading.text} (${percentFormat.format((entry.value / denominator) * 100)}%)`
          : reading.text;
      return {
        key: entry.key,
        label: entry.label,
        color: entry.isUnallocated
          ? unallocatedColor(theme, spec.stale)
          : pickChartColor(index, spec.stale, theme),
        detail,
        detailTitle: reading.title,
      };
    });
  }
  if (mode === "multi-independent" || mode === "multi-parts") {
    const fields = spec.fields ?? [];
    const multiItems = spec.items.filter(isMultiMetricItem);
    const items: ChartLegendItem[] = fields.map((field, index) => {
      const allMissing =
        multiItems.length > 0 &&
        multiItems.every((item) => !isFiniteNumber(item.values[field.key]));
      return {
        key: field.key,
        label: field.label,
        color: pickChartColor(index, spec.stale, theme),
        ...(allMissing ? { missing: true } : {}),
      };
    });
    if (mode === "multi-parts" && multiPartsHasUnallocated(spec)) {
      items.push({
        key: unallocatedKey,
        label: "未分配",
        color: unallocatedColor(theme, spec.stale),
      });
    }
    return items;
  }
  return [];
}

function buildTooltipCard(
  title: string,
  rows: readonly TooltipCardRow[],
  theme: ChartThemePalette,
): string {
  const headerHtml = `<div class="border-b pb-1 font-medium" style="border-color:${escapeChartHtml(theme.line)}">${escapeChartHtml(title)}</div>`;
  return renderTooltipCardHtml(headerHtml, rows, theme);
}

function buildSingleBarOption(
  spec: ComparisonChartInput,
  theme: ChartThemePalette,
  showPercentages: boolean,
): EnokiChartOption {
  const entries: Array<{
    readonly label: string;
    readonly value: number | undefined;
    readonly isUnallocated: boolean;
  }> = [];
  let sum = 0;
  for (const item of spec.items) {
    const value = singleItemValue(item);
    if (value !== undefined && showPercentages) sum += Math.max(0, value);
    entries.push({ label: item.label, value, isUnallocated: false });
  }
  entries.sort((a, b) => {
    if (a.value === undefined && b.value === undefined) return 0;
    if (a.value === undefined) return 1;
    if (b.value === undefined) return -1;
    return b.value - a.value;
  });
  const incompleteParts = showPercentages && hasIncompleteParts(spec);
  if (
    showPercentages &&
    !incompleteParts &&
    spec.total !== undefined &&
    spec.total > sum
  ) {
    entries.push({
      label: "未分配",
      value: spec.total - sum,
      isUnallocated: true,
    });
  }
  const denominator = incompleteParts
    ? spec.total !== undefined && spec.total > 0
      ? Math.max(spec.total, sum)
      : undefined
    : spec.total !== undefined && spec.total > sum
      ? spec.total
      : sum;
  const hasValues = entries.some((entry) => entry.value !== undefined);
  const knownMaximum = showPercentages ? (spec.total ?? 0) : 0;
  const barColor = pickChartColor(0, spec.stale, theme);
  const pctFor = (value: number | undefined): string | undefined => {
    if (value === undefined || denominator === undefined || denominator <= 0) {
      return undefined;
    }
    return `${percentFormat.format((Math.max(0, value) / denominator) * 100)}%`;
  };

  return {
    animation: false,
    textStyle: {
      color: theme.ink,
      fontFamily: theme.fontFamily,
      fontSize: 11,
    },
    grid: {
      top: 10,
      right: showPercentages ? 116 : 20,
      bottom: 10,
      left: 10,
      outerBoundsMode: "same",
      outerBoundsContain: "all",
    },
    tooltip: {
      trigger: "axis",
      ...baseHtmlTooltipOptions(),
      axisPointer: { type: "shadow", axis: "y" },
      formatter: (rawParams) => {
        const list = Array.isArray(rawParams) ? rawParams : [rawParams];
        const first = list[0] as { dataIndex?: number } | undefined;
        const entry =
          first?.dataIndex !== undefined ? entries[first.dataIndex] : undefined;
        if (!entry) return "";
        const pct = pctFor(entry.value);
        const reading = formatReading(entry.value, spec.unit, spec.at);
        const valueText =
          entry.value === undefined
            ? showPercentages
              ? "无样本"
              : "—"
            : showPercentages && pct !== undefined
              ? `${reading.text} (${pct})`
              : reading.text;
        return buildTooltipCard(
          entry.label,
          [
            {
              color: entry.isUnallocated
                ? unallocatedColor(theme, spec.stale)
                : barColor,
              label: spec.title,
              valueText,
              valueTitle: reading.title,
            },
          ],
          theme,
        );
      },
    },
    xAxis: {
      type: "value",
      // Give ECharts a grid extent for empty slots without labeling its fallback range.
      ...(hasValues ? {} : { min: 0, max: knownMaximum || 1 }),
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        show: hasValues || knownMaximum > 0,
        color: theme.muted,
        fontFamily: theme.fontFamily,
        fontSize: 11,
        formatter: (value: number) =>
          formatUnitValue(value, spec.unit, { at: spec.at, compact: true }),
      },
      splitLine: { lineStyle: { color: theme.line, type: "dashed" } },
    },
    yAxis: {
      type: "category",
      inverse: true,
      data: entries.map((entry) => entry.label),
      axisLine: { lineStyle: { color: theme.line } },
      axisTick: { show: false },
      axisLabel: {
        color: theme.ink,
        fontFamily: theme.fontFamily,
        fontSize: 11,
      },
    },
    series: [
      {
        id: "comparison-single",
        name: spec.title,
        type: "bar",
        barMaxWidth: 22,
        data: entries.map((entry) => ({
          value: entry.value ?? null,
          itemStyle: {
            color: entry.isUnallocated
              ? unallocatedColor(theme, spec.stale)
              : barColor,
            borderRadius: [0, 3, 3, 0],
          },
        })),
        ...(showPercentages
          ? {
              label: {
                show: true,
                position: "right",
                color: theme.muted,
                fontFamily: theme.fontFamily,
                fontSize: 11,
                formatter: (params: { dataIndex: number }) => {
                  const entry = entries[params.dataIndex];
                  if (entry?.value === undefined) return "无样本";
                  const pct = pctFor(entry.value);
                  const value = formatUnitValue(entry.value, spec.unit, {
                    at: spec.at,
                  });
                  return pct !== undefined ? `${value} (${pct})` : value;
                },
              },
            }
          : {}),
      },
    ],
  };
}

function buildDonutOption(
  spec: ComparisonChartInput,
  theme: ChartThemePalette,
  hiddenKeys: ReadonlySet<string>,
): EnokiChartOption {
  const { entries: allEntries, denominator } = singlePartsEntries(spec);
  const visibleData = allEntries
    .map((entry, index) => ({
      ...entry,
      color: entry.isUnallocated
        ? unallocatedColor(theme, spec.stale)
        : pickChartColor(index, spec.stale, theme),
    }))
    .filter(
      (entry): entry is typeof entry & { readonly value: number } =>
        entry.value !== undefined && !hiddenKeys.has(entry.key),
    );

  const seriesOption: PieSeriesOption = {
    id: "comparison-donut",
    name: spec.title,
    type: "pie",
    radius: ["52%", "78%"],
    center: ["50%", "50%"],
    emptyCircleStyle: { color: theme.line },
    avoidLabelOverlap: true,
    itemStyle: {
      borderColor: theme.panel,
      borderWidth: 2,
    },
    label: { show: false },
    data: visibleData.map((entry) => ({
      name: entry.label,
      value: entry.value,
      itemStyle: { color: entry.color },
    })),
  };

  return {
    animation: false,
    textStyle: {
      color: theme.ink,
      fontFamily: theme.fontFamily,
      fontSize: 11,
    },
    tooltip: {
      trigger: "item",
      ...baseHtmlTooltipOptions(),
      formatter: (rawParam) => {
        const param = rawParam as {
          name?: string;
          value?: number;
          color?: string;
          percent?: number;
        };
        if (param.name === undefined) return "";
        const val = typeof param.value === "number" ? param.value : 0;
        const label =
          denominator !== undefined && denominator > 0
            ? `${percentFormat.format((val / denominator) * 100)}%`
            : spec.title;
        const reading = formatReading(val, spec.unit, spec.at);
        return buildTooltipCard(
          param.name,
          [
            {
              color: typeof param.color === "string" ? param.color : undefined,
              label,
              valueText: reading.text,
              valueTitle: reading.title,
            },
          ],
          theme,
        );
      },
    },
    series: [seriesOption],
  };
}

function buildMultiMetricOption(
  spec: ComparisonChartInput,
  theme: ChartThemePalette,
  hiddenKeys: ReadonlySet<string>,
  isParts: boolean,
): EnokiChartOption {
  const fields: readonly ComparisonChartField[] = spec.fields ?? [];
  const hasBidirectional =
    !isParts && fields.some((field) => field.direction !== undefined);
  const inCount = fields.filter((field) => field.direction === "in").length;
  const outCount = fields.filter((field) => field.direction === "out").length;
  const canMirrorStack = hasBidirectional && inCount <= 1 && outCount <= 1;

  const multiItems = spec.items.filter(isMultiMetricItem);
  const hasValues = hasComparisonValues(spec);
  const knownMaximum = isParts
    ? multiItems.reduce(
        (max, item) => Math.max(max, item.total ?? 0),
        spec.total ?? 0,
      )
    : 0;
  const categories = multiItems.map((item) => item.label);
  const series: BarSeriesOption[] = [];

  for (const [index, field] of fields.entries()) {
    const color = pickChartColor(index, spec.stale, theme);
    const hidden = hiddenKeys.has(field.key);
    series.push({
      id: field.key,
      name: field.label,
      type: "bar",
      color,
      barMaxWidth: 20,
      ...(isParts
        ? { stack: "total" }
        : canMirrorStack
          ? { stack: "mirror" }
          : {}),
      itemStyle: {
        color,
        borderRadius: isParts
          ? 0
          : field.direction === "out"
            ? [3, 0, 0, 3]
            : [0, 3, 3, 0],
      },
      data: hidden
        ? []
        : multiItems.map((item) => {
            const raw = item.values[field.key];
            if (raw === null || raw === undefined || !Number.isFinite(raw)) {
              return null;
            }
            if (hasBidirectional) {
              const mag = Math.abs(raw);
              return field.direction === "out" ? -mag : mag;
            }
            return isParts ? Math.max(0, raw) : raw;
          }),
    });
  }

  const showUnallocated = isParts && multiPartsHasUnallocated(spec);
  if (showUnallocated) {
    const hidden = hiddenKeys.has(unallocatedKey);
    const color = unallocatedColor(theme, spec.stale);
    series.push({
      id: unallocatedKey,
      name: "未分配",
      type: "bar",
      color,
      stack: "total",
      barMaxWidth: 20,
      itemStyle: { color, borderRadius: [0, 3, 3, 0] },
      data: hidden
        ? []
        : multiItems.map((item) => computeMultiItemRemainder(item, fields)),
    });
  }

  return {
    animation: false,
    textStyle: {
      color: theme.ink,
      fontFamily: theme.fontFamily,
      fontSize: 11,
    },
    grid: {
      top: 10,
      right: 18,
      bottom: 10,
      left: 10,
      outerBoundsMode: "same",
      outerBoundsContain: "all",
    },
    tooltip: {
      trigger: "axis",
      ...baseHtmlTooltipOptions(),
      axisPointer: { type: "shadow", axis: "y" },
      formatter: (rawParams) => {
        const list = Array.isArray(rawParams) ? rawParams : [rawParams];
        const first = list[0] as { dataIndex?: number } | undefined;
        const item =
          first?.dataIndex !== undefined
            ? multiItems[first.dataIndex]
            : undefined;
        if (!item) return "";
        const rows: TooltipCardRow[] = [];
        for (const [index, field] of fields.entries()) {
          if (hiddenKeys.has(field.key)) continue;
          const raw = item.values[field.key];
          const reading = formatReading(
            typeof raw === "number" && hasBidirectional ? Math.abs(raw) : raw,
            spec.unit,
            spec.at,
          );
          rows.push({
            color: pickChartColor(index, spec.stale, theme),
            label: field.label,
            valueText: reading.text,
            valueTitle: reading.title,
          });
        }
        if (showUnallocated && !hiddenKeys.has(unallocatedKey)) {
          const rem = computeMultiItemRemainder(item, fields);
          if (rem > 0) {
            const reading = formatReading(rem, spec.unit, spec.at);
            rows.push({
              color: unallocatedColor(theme, spec.stale),
              label: "未分配",
              valueText: reading.text,
              valueTitle: reading.title,
            });
          }
        }
        return buildTooltipCard(item.label, rows, theme);
      },
    },
    xAxis: {
      type: "value",
      ...(hasBidirectional
        ? {
            min: ({ min, max }: { min: number; max: number }) => {
              const bound = Math.max(
                Number.isFinite(min) ? Math.abs(min) : 0,
                Number.isFinite(max) ? Math.abs(max) : 0,
              );
              return bound > 0 ? -bound : -1;
            },
            max: ({ min, max }: { min: number; max: number }) => {
              const bound = Math.max(
                Number.isFinite(min) ? Math.abs(min) : 0,
                Number.isFinite(max) ? Math.abs(max) : 0,
              );
              return bound > 0 ? bound : 1;
            },
          }
        : hasValues
          ? {}
          : { min: 0, max: knownMaximum || 1 }),
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        show: hasValues || knownMaximum > 0,
        color: theme.muted,
        fontFamily: theme.fontFamily,
        fontSize: 11,
        formatter: (value: number) =>
          formatUnitValue(
            hasBidirectional ? Math.abs(value) : value,
            spec.unit,
            { at: spec.at, compact: true },
          ),
      },
      splitLine: { lineStyle: { color: theme.line, type: "dashed" } },
    },
    yAxis: {
      type: "category",
      inverse: true,
      data: categories,
      axisLine: { lineStyle: { color: theme.line } },
      axisTick: { show: false },
      axisLabel: {
        color: theme.ink,
        fontFamily: theme.fontFamily,
        fontSize: 11,
      },
    },
    series,
  };
}

/** Builds the ECharts option for a `comparison` block across all supported morphologies. */
export function buildComparisonOption(
  spec: ComparisonChartInput,
  theme: ChartThemePalette,
  hiddenKeys: ReadonlySet<string>,
): EnokiChartOption {
  const mode = resolveComparisonMode(spec);
  switch (mode) {
    case "rank-bar":
      return buildSingleBarOption(spec, theme, false);
    case "parts-bar":
      return buildSingleBarOption(spec, theme, true);
    case "parts-donut":
      return buildDonutOption(spec, theme, hiddenKeys);
    case "multi-independent":
      return buildMultiMetricOption(spec, theme, hiddenKeys, false);
    case "multi-parts":
      return buildMultiMetricOption(spec, theme, hiddenKeys, true);
    default: {
      const exhaustive: never = mode;
      return exhaustive;
    }
  }
}

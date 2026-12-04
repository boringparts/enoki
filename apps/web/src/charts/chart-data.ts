import type {
  ComparisonChartInput,
  ComparisonChartItem,
  SeriesChartLine,
} from "./types.ts";

export function isSeriesLineAvailable(line: SeriesChartLine): boolean {
  if (line.status === "insufficient") return false;
  return (
    (line.points?.some(([, value]) => value !== null) ?? false) ||
    (line.buckets?.some(([, , value]) => value !== null) ?? false)
  );
}

export function isMultiMetricItem(
  item: ComparisonChartItem,
): item is Extract<
  ComparisonChartItem,
  { values: Readonly<Record<string, number | null>> }
> {
  return "values" in item;
}

export function hasComparisonValues(spec: ComparisonChartInput): boolean {
  for (const item of spec.items) {
    if (isMultiMetricItem(item)) {
      if (
        Object.values(item.values).some(
          (val) => val !== null && Number.isFinite(val),
        )
      ) {
        return true;
      }
    } else if (item.value !== undefined && Number.isFinite(item.value)) {
      return true;
    }
  }
  return false;
}

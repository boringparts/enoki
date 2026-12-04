export { default as EChartsCanvas } from "./EChartsCanvas.vue";
export { isSeriesLineAvailable } from "./chart-data.ts";
export { provideCursorSyncScope, useCursorSyncScope } from "./cursor-sync.ts";
export {
  buildComparisonOption,
  getComparisonLegendItems,
  hasIncompleteParts,
  resolveComparisonMode,
  type ComparisonVisualMode,
} from "./comparison-options.ts";
export {
  observeThemeTokens,
  resolveChartTheme,
  type ChartThemePalette,
} from "./echarts-runtime.ts";
export {
  getSeriesLegendItems,
  getSeriesTimeWindow,
  isBucketedSeries,
  seriesLineKey,
} from "./series-options.ts";
export type {
  ChartLegendItem,
  ChartRenderSpec,
  ChartTimeWindow,
  ChartZoomRange,
  ComparisonChartField,
  ComparisonChartInput,
  ComparisonChartItem,
  SeriesChartCapacity,
  SeriesChartInput,
  SeriesChartLine,
} from "./types.ts";
export { useChartLegend } from "./use-chart-legend.ts";

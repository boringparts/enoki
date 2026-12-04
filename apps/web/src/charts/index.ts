export { default as EChartsCanvas } from "./EChartsCanvas.vue";
export { provideCursorSyncScope, useCursorSyncScope } from "./cursor-sync.ts";
export {
  buildComparisonOption,
  getComparisonLegendItems,
  hasComparisonValues,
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
  isSeriesLineAvailable,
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

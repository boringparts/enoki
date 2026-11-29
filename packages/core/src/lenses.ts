import { z } from "zod";

import { metricWindowSchema } from "./metrics.ts";
import { metricUnitSchema } from "./observation-envelope.ts";

const requiredText = z.string().trim().min(1);
const block = {
  blockId: requiredText,
  title: requiredText,
  stale: z.boolean(),
};
const statBlock = z.strictObject({
  ...block,
  kind: z.literal("stat"),
  value: requiredText,
  subtitle: z.string().optional(),
});
const meterBlock = z.strictObject({
  ...block,
  kind: z.literal("meter"),
  current: z.number().nonnegative(),
  max: z.number().nonnegative(),
  ratio: z.number().min(0).max(1),
  unit: metricUnitSchema.optional(),
  displayCurrent: z.string().optional(),
  displayMax: z.string().optional(),
});
const tableBlock = z.strictObject({
  ...block,
  kind: z.literal("table"),
  columns: z
    .array(
      z.strictObject({
        key: requiredText,
        label: requiredText,
        align: z.enum(["left", "right"]).optional(),
      }),
    )
    .min(1),
  rows: z.array(z.record(requiredText, z.union([z.string(), z.number()]))),
});
const seriesLine = z.strictObject({
  label: requiredText,
  nodeId: requiredText,
  metricKey: requiredText,
  transform: z.enum(["raw", "rate", "cumulative_delta"]).optional(),
});
const seriesBlock = z.strictObject({
  ...block,
  kind: z.literal("series"),
  unit: metricUnitSchema,
  mode: z.enum(["line", "area"]).optional(),
  lines: z.array(seriesLine).min(1),
});

/** Lens results are semantic blocks. Series carry bindings until the center reads their points. */
export const viewBlockSchema = z.discriminatedUnion("kind", [
  statBlock,
  meterBlock,
  tableBlock,
  seriesBlock,
]);
export type ViewBlock = z.infer<typeof viewBlockSchema>;

export const seriesSurfaceSchema = seriesBlock.extend({
  lines: z
    .array(
      seriesLine.extend({
        points: z.array(z.tuple([z.number(), z.number().nullable()])),
      }),
    )
    .min(1),
});
export type SeriesSurface = z.infer<typeof seriesSurfaceSchema>;

export const fallbackMetricGroupSchema = z.object({
  groupId: z.string(),
  title: z.string(),
  series: z.array(seriesSurfaceSchema),
});
export type FallbackMetricGroup = z.infer<typeof fallbackMetricGroupSchema>;

export const lensScopeSchema = z.enum(["node", "global"]);
export type LensScope = z.infer<typeof lensScopeSchema>;

const previewNode = z.object({
  nodeId: z.string(),
  title: z.string(),
  blocks: z.array(viewBlockSchema),
});
export const lensPreviewSchema = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("node"), nodes: z.array(previewNode) }),
  z.object({ scope: z.literal("global"), blocks: z.array(viewBlockSchema) }),
]);
export type LensPreview = z.infer<typeof lensPreviewSchema>;

/** Presentation for a user-selected fallback metric window. */
export const metricWindowSurfaceSchema = metricWindowSchema.extend({
  series: seriesSurfaceSchema,
});

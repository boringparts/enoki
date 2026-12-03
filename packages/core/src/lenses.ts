import { z } from "zod";

import { metricWindowSchema } from "./metrics.ts";
import { metricUnitSchema, provenanceSchema } from "./observation-envelope.ts";

const requiredText = z.string().trim().min(1);
const lensPathSchema = z
  .string()
  .regex(/^lenses\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.ts$/u);

export const lensBlockKindSchema = z.enum(["stat", "meter", "table", "series"]);
export type LensBlockKind = z.infer<typeof lensBlockKindSchema>;

export const lensScopeSchema = z.enum(["node", "global"]);
export type LensScope = z.infer<typeof lensScopeSchema>;

export const lensHeaderSchema = z.strictObject({
  scope: lensScopeSchema,
  kind: lensBlockKindSchema,
  id: requiredText.optional(),
  title: requiredText,
});
export type LensHeader = z.infer<typeof lensHeaderSchema>;

const block = {
  lensId: requiredText.optional(),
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

export const lensInputWindowSchema = z.object({
  from: z.number(),
  to: z.number(),
});
export type LensInputWindow = z.infer<typeof lensInputWindowSchema>;

export const lensInputEvidenceSchema = z.object({
  nodeId: requiredText,
  kind: z.enum(["attr", "metric", "counter"]),
  key: requiredText,
  stale: z.boolean(),
  provenance: provenanceSchema.optional(),
  window: lensInputWindowSchema.optional(),
});
export type LensInputEvidence = z.infer<typeof lensInputEvidenceSchema>;

export const lensMetricRefSchema = z.object({
  nodeId: requiredText,
  key: requiredText,
});
export type LensMetricRef = z.infer<typeof lensMetricRefSchema>;

export const lensPartialSchema = z.object({
  value: z.string().optional(),
  subtitle: z.string().optional(),
  current: z.number().nonnegative().optional(),
  max: z.number().nonnegative().optional(),
  ratio: z.number().min(0).max(1).optional(),
  unit: metricUnitSchema.optional(),
  displayCurrent: z.string().optional(),
  displayMax: z.string().optional(),
  columns: z
    .array(
      z.strictObject({
        key: requiredText,
        label: requiredText,
        align: z.enum(["left", "right"]).optional(),
      }),
    )
    .optional(),
  rows: z
    .array(z.record(requiredText, z.union([z.string(), z.number()])))
    .optional(),
  mode: z.enum(["line", "area"]).optional(),
  lines: z.array(seriesLine).optional(),
});
export type LensPartial = z.infer<typeof lensPartialSchema>;

const lensCardBase = {
  lensId: requiredText,
  blockId: requiredText,
  scope: lensScopeSchema,
  nodeId: requiredText.optional(),
  kind: lensBlockKindSchema,
  title: requiredText,
};

export const lensCardOutcomeSchema = z.discriminatedUnion("status", [
  z.object({
    ...lensCardBase,
    status: z.literal("available"),
    block: viewBlockSchema,
    inputs: z.array(lensInputEvidenceSchema),
    presentedMetrics: z.array(lensMetricRefSchema),
  }),
  z.object({
    ...lensCardBase,
    status: z.literal("insufficient"),
    stale: z.boolean().optional(),
    partial: lensPartialSchema.optional(),
    inputs: z.array(lensInputEvidenceSchema).optional(),
    presentedMetrics: z.array(lensMetricRefSchema).optional(),
  }),
  z.object({
    ...lensCardBase,
    status: z.literal("not_applicable"),
  }),
  z.object({
    ...lensCardBase,
    status: z.literal("failed"),
    errorCode: z.literal("lens_evaluation_failed"),
    error: z.string(),
  }),
]);
export type LensCardOutcome = z.infer<typeof lensCardOutcomeSchema>;

export const lensCatalogEntrySchema = z.object({
  lensId: requiredText,
  path: lensPathSchema,
  scope: lensScopeSchema,
  kind: lensBlockKindSchema,
  id: requiredText,
  title: requiredText,
  hash: z.string(),
});
export type LensCatalogEntry = z.infer<typeof lensCatalogEntrySchema>;

export const lensCatalogResponseSchema = z.object({
  versionScope: z.literal("current"),
  lenses: z.array(lensCatalogEntrySchema),
});
export type LensCatalogResponse = z.infer<typeof lensCatalogResponseSchema>;

export const lensDefinitionResponseSchema = lensCatalogEntrySchema.extend({
  versionScope: z.literal("current"),
  source: z.string(),
});
export type LensDefinitionResponse = z.infer<
  typeof lensDefinitionResponseSchema
>;

export const lensResultResponseSchema = z.object({
  at: z.number(),
  versionScope: z.literal("current"),
  item: lensCardOutcomeSchema,
  series: seriesSurfaceSchema.optional(),
});
export type LensResultResponse = z.infer<typeof lensResultResponseSchema>;

export const lensResultsCollectionSchema = z.object({
  at: z.number(),
  scope: lensScopeSchema,
  versionScope: z.literal("current"),
  items: z.array(lensCardOutcomeSchema),
  series: z.array(seriesSurfaceSchema).optional(),
  fallbackMetrics: z.array(fallbackMetricGroupSchema).optional(),
});
export type LensResultsCollection = z.infer<typeof lensResultsCollectionSchema>;

export const fallbackSeriesResponseSchema = z.object({
  at: z.number(),
  scope: lensScopeSchema,
  fallbackMetrics: z.array(fallbackMetricGroupSchema),
});
export type FallbackSeriesResponse = z.infer<
  typeof fallbackSeriesResponseSchema
>;

const previewNode = z.object({
  nodeId: z.string(),
  title: z.string(),
  outcome: lensCardOutcomeSchema,
});
export const lensPreviewSchema = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("node"), nodes: z.array(previewNode) }),
  z.object({ scope: z.literal("global"), outcome: lensCardOutcomeSchema }),
]);
export type LensPreview = z.infer<typeof lensPreviewSchema>;

/** Presentation for a user-selected fallback metric window. */
export const metricWindowSurfaceSchema = metricWindowSchema.extend({
  series: seriesSurfaceSchema,
});

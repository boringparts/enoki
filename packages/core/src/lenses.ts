import { z } from "zod";

import { metricWindowSchema } from "./metrics.ts";
import { provenanceSchema } from "./observation-envelope.ts";

const requiredText = z.string().trim().min(1);
const lensPathSchema = z
  .string()
  .regex(/^lenses\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.ts$/u);

const unitBaseSchema = z.strictObject({
  base: z.number().finite().gt(1),
  units: z.tuple([z.string()]).rest(z.string()),
});
const unitStepSchema = z.tuple([z.number().finite().positive(), z.string()]);
const unitStepsSchema = z
  .strictObject({
    steps: z.tuple([unitStepSchema]).rest(unitStepSchema),
  })
  .superRefine(({ steps }, ctx) => {
    for (let index = 1; index < steps.length; index++) {
      if (steps[index]![0] <= steps[index - 1]![0]) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, 0],
          message: "Unit steps thresholds must be strictly increasing.",
        });
      }
    }
  });

export const unitFormatSchema = z.union([
  z.string(),
  unitBaseSchema,
  unitStepsSchema,
]);
export type UnitFormat = z.infer<typeof unitFormatSchema>;

export interface LensUnits {
  readonly bytes: UnitFormat;
  readonly bytesPerSec: UnitFormat;
  readonly bitsPerSec: UnitFormat;
  readonly duration: UnitFormat;
}

export const lensUnits: LensUnits = Object.freeze({
  bytes: Object.freeze({
    base: 1024,
    units: Object.freeze(["B", "KiB", "MiB", "GiB", "TiB"]) as unknown as [
      string,
      ...string[],
    ],
  }),
  bytesPerSec: Object.freeze({
    base: 1024,
    units: Object.freeze([
      "B/s",
      "KiB/s",
      "MiB/s",
      "GiB/s",
      "TiB/s",
    ]) as unknown as [string, ...string[]],
  }),
  bitsPerSec: Object.freeze({
    base: 1000,
    units: Object.freeze([
      "bit/s",
      "Kbit/s",
      "Mbit/s",
      "Gbit/s",
      "Tbit/s",
    ]) as unknown as [string, ...string[]],
  }),
  duration: Object.freeze({
    steps: Object.freeze([
      Object.freeze([1, "s"]) as unknown as [number, string],
      Object.freeze([60, "min"]) as unknown as [number, string],
      Object.freeze([3600, "h"]) as unknown as [number, string],
      Object.freeze([86400, "d"]) as unknown as [number, string],
    ]) as unknown as [[number, string], ...Array<[number, string]>],
  }),
});

const unitNumberFormat = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 2,
});

function withUnitSuffix(formatted: string, suffix: string): string {
  if (suffix === "") return formatted;
  if (suffix === "%") return `${formatted}%`;
  return `${formatted} ${suffix}`;
}

/** Formats a numeric reading using a declarative UnitFormat rule. */
export function formatUnitValue(value: number, unit?: UnitFormat): string {
  if (!Number.isFinite(value)) return "—";
  const normalize = (num: number): number => (Object.is(num, -0) ? 0 : num);
  if (unit === undefined) {
    return unitNumberFormat.format(normalize(value));
  }
  if (typeof unit === "string") {
    return withUnitSuffix(unitNumberFormat.format(normalize(value)), unit);
  }
  if ("base" in unit) {
    let scaled = Math.abs(value);
    let index = 0;
    while (scaled >= unit.base && index < unit.units.length - 1) {
      scaled /= unit.base;
      index++;
    }
    const signed = value < 0 ? -scaled : scaled;
    return withUnitSuffix(
      unitNumberFormat.format(normalize(signed)),
      unit.units[index]!,
    );
  }
  const abs = Math.abs(value);
  let chosen = unit.steps[0];
  for (let index = 1; index < unit.steps.length; index++) {
    const candidate = unit.steps[index]!;
    if (abs >= candidate[0]) chosen = candidate;
    else break;
  }
  return withUnitSuffix(
    unitNumberFormat.format(normalize(value / chosen[0])),
    chosen[1],
  );
}

export const maxSeriesWindowSeconds = 365 * 86_400;

export const lensBlockKindSchema = z.enum([
  "stat",
  "meter",
  "table",
  "series",
  "comparison",
]);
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
  current: z.number().finite().nonnegative(),
  max: z.number().finite().nonnegative(),
  ratio: z.number().min(0).max(1),
  unit: unitFormatSchema.optional(),
  detail: z.string().optional(),
});
const tableColumnSchema = z.strictObject({
  key: requiredText,
  label: requiredText,
  unit: unitFormatSchema.optional(),
  align: z.enum(["left", "right"]).optional(),
});
const tableRowSchema = z.record(
  requiredText,
  z.union([z.string(), z.number().finite()]),
);
const tableBlock = z.strictObject({
  ...block,
  kind: z.literal("table"),
  columns: z.array(tableColumnSchema).min(1),
  rows: z.array(tableRowSchema),
});

export const seriesTransformSchema = z.enum([
  "raw",
  "rate",
  "delta",
  "cumulative_delta",
]);
export type SeriesTransform = z.infer<typeof seriesTransformSchema>;

export const seriesRelationSchema = z.enum([
  "independent",
  "parts",
  "bidirectional",
]);
export type SeriesRelation = z.infer<typeof seriesRelationSchema>;

export const seriesDirectionSchema = z.enum(["in", "out"]);
export type SeriesDirection = z.infer<typeof seriesDirectionSchema>;

const seriesCapacitySchema = z.strictObject({
  value: z.number().finite().nonnegative(),
  label: requiredText.optional(),
});
const seriesPointSchema = z.tuple([
  z.number().finite(),
  z.number().finite().nullable(),
]);
const seriesBucketSchema = z.tuple([
  z.number().finite(),
  z.number().finite(),
  z.number().finite().nullable(),
]);

const seriesLine = z.strictObject({
  label: requiredText,
  nodeId: requiredText,
  metricKey: requiredText,
  transform: seriesTransformSchema.optional(),
  scale: z.number().finite().positive().optional(),
  direction: seriesDirectionSchema.optional(),
  status: z.enum(["available", "insufficient"]).optional(),
  points: z.array(seriesPointSchema).optional(),
  buckets: z.array(seriesBucketSchema).optional(),
});
const seriesBlockBase = z.strictObject({
  ...block,
  kind: z.literal("series"),
  unit: unitFormatSchema,
  windowSeconds: z
    .number()
    .int()
    .positive()
    .max(maxSeriesWindowSeconds)
    .optional(),
  bucketSeconds: z.number().int().positive().optional(),
  relation: seriesRelationSchema.optional(),
  capacity: seriesCapacitySchema.optional(),
  from: z.number().finite().optional(),
  to: z.number().finite().optional(),
  lines: z.array(seriesLine).min(1),
});

export const comparisonCompositionSchema = z.enum(["independent", "parts"]);
export type ComparisonComposition = z.infer<typeof comparisonCompositionSchema>;

const comparisonFieldSchema = z.strictObject({
  key: requiredText,
  label: requiredText,
  direction: seriesDirectionSchema.optional(),
});
const comparisonSingleItemSchema = z.strictObject({
  label: requiredText,
  value: z.number().finite(),
});
const comparisonMultiItemSchema = z.strictObject({
  label: requiredText,
  values: z.record(requiredText, z.number().finite()),
  total: z.number().finite().nonnegative().optional(),
});
const comparisonBlockBase = z.strictObject({
  ...block,
  kind: z.literal("comparison"),
  unit: unitFormatSchema,
  composition: comparisonCompositionSchema.optional(),
  total: z.number().finite().nonnegative().optional(),
  fields: z.array(comparisonFieldSchema).min(1).optional(),
  items: z.array(
    z.union([comparisonSingleItemSchema, comparisonMultiItemSchema]),
  ),
});

function validateSeriesConstraints(
  value: {
    windowSeconds?: number | undefined;
    bucketSeconds?: number | undefined;
    relation?: SeriesRelation | undefined;
    lines?:
      | ReadonlyArray<{
          direction?: SeriesDirection | undefined;
          points?: unknown;
          buckets?: unknown;
        }>
      | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const effectiveWindow = value.windowSeconds ?? 86_400;
  if (
    value.bucketSeconds !== undefined &&
    value.bucketSeconds > effectiveWindow
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["bucketSeconds"],
      message: "Series bucketSeconds must not exceed windowSeconds.",
    });
  }
  const isBidirectional = value.relation === "bidirectional";
  for (const [index, line] of (value.lines ?? []).entries()) {
    if (isBidirectional && line.direction === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["lines", index, "direction"],
        message: "Bidirectional series lines require a direction.",
      });
    } else if (!isBidirectional && line.direction !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["lines", index, "direction"],
        message:
          "Series line direction is only valid when relation is 'bidirectional'.",
      });
    }
    if (line.points !== undefined && line.buckets !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["lines", index],
        message: "A series line cannot contain both points and buckets.",
      });
    }
  }
}

function validateComparisonConstraints(
  value: {
    composition?: ComparisonComposition | undefined;
    fields?: ReadonlyArray<{ key: string }> | undefined;
    items?:
      | ReadonlyArray<{
          value?: number | undefined;
          values?: Record<string, number | null> | undefined;
        }>
      | undefined;
  },
  ctx: z.RefinementCtx,
  allowPartialValues = false,
): void {
  const isParts = value.composition === "parts";
  if (value.fields === undefined) {
    for (const [index, item] of (value.items ?? []).entries()) {
      if ("values" in item && item.values !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["items", index],
          message:
            "Single-metric comparison items cannot provide 'values' without 'fields'.",
        });
        continue;
      }
      if (!allowPartialValues && item.value === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["items", index, "value"],
          message: "Single-metric comparison items require 'value'.",
        });
      }
      if (isParts && item.value !== undefined && item.value < 0) {
        ctx.addIssue({
          code: "custom",
          path: ["items", index, "value"],
          message: "Parts comparison item values must be non-negative.",
        });
      }
    }
    return;
  }

  const fieldKeys = new Set<string>();
  for (const [index, field] of value.fields.entries()) {
    if (fieldKeys.has(field.key)) {
      ctx.addIssue({
        code: "custom",
        path: ["fields", index, "key"],
        message: `Duplicate comparison field key: ${field.key}.`,
      });
    }
    fieldKeys.add(field.key);
  }
  for (const [index, item] of (value.items ?? []).entries()) {
    if (!("values" in item) || item.values === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["items", index],
        message:
          "Multi-metric comparison items must provide 'values' matching 'fields'.",
      });
      continue;
    }
    const keys = Object.keys(item.values);
    if (
      keys.length !== fieldKeys.size ||
      [...fieldKeys].some((key) => !Object.hasOwn(item.values!, key))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["items", index, "values"],
        message:
          "Comparison item 'values' keys must match declared 'fields' keys.",
      });
      continue;
    }
    if (isParts) {
      for (const key of keys) {
        const entry = item.values[key];
        if (entry !== null && entry !== undefined && entry < 0) {
          ctx.addIssue({
            code: "custom",
            path: ["items", index, "values", key],
            message: "Parts comparison values must be non-negative.",
          });
        }
      }
    }
  }
}

/** Lens results are semantic blocks. Series carry bindings until the center hydrates their points or buckets. */
export const viewBlockSchema = z
  .discriminatedUnion("kind", [
    statBlock,
    meterBlock,
    tableBlock,
    seriesBlockBase,
    comparisonBlockBase,
  ])
  .superRefine((value, ctx) => {
    if (value.kind === "series") validateSeriesConstraints(value, ctx);
    else if (value.kind === "comparison")
      validateComparisonConstraints(value, ctx);
  });
export type ViewBlock = z.infer<typeof viewBlockSchema>;

export const seriesSurfaceSchema = seriesBlockBase
  .extend({
    lines: z
      .array(
        seriesLine.extend({
          points: z.array(seriesPointSchema),
        }),
      )
      .min(1),
  })
  .superRefine((value, ctx) => {
    validateSeriesConstraints(value, ctx);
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

const partialComparisonSingleItemSchema = z.strictObject({
  label: requiredText,
  value: z.number().finite().optional(),
});
const partialComparisonMultiItemSchema = z.strictObject({
  label: requiredText,
  values: z.record(requiredText, z.number().finite().nullable()),
  total: z.number().finite().nonnegative().optional(),
});

export const lensPartialSchema = z
  .strictObject({
    value: z.string().optional(),
    subtitle: z.string().optional(),
    current: z.number().finite().nonnegative().optional(),
    max: z.number().finite().nonnegative().optional(),
    ratio: z.number().min(0).max(1).optional(),
    unit: unitFormatSchema.optional(),
    detail: z.string().optional(),
    columns: z.array(tableColumnSchema).optional(),
    rows: z.array(tableRowSchema).optional(),
    windowSeconds: z
      .number()
      .int()
      .positive()
      .max(maxSeriesWindowSeconds)
      .optional(),
    bucketSeconds: z.number().int().positive().optional(),
    relation: seriesRelationSchema.optional(),
    capacity: seriesCapacitySchema.optional(),
    from: z.number().finite().optional(),
    to: z.number().finite().optional(),
    lines: z.array(seriesLine).optional(),
    composition: comparisonCompositionSchema.optional(),
    total: z.number().finite().nonnegative().optional(),
    fields: z.array(comparisonFieldSchema).min(1).optional(),
    items: z
      .array(
        z.union([
          partialComparisonSingleItemSchema,
          partialComparisonMultiItemSchema,
        ]),
      )
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.lines !== undefined ||
      value.bucketSeconds !== undefined ||
      value.windowSeconds !== undefined ||
      value.relation !== undefined
    ) {
      validateSeriesConstraints(value, ctx);
    }
    if (value.items !== undefined || value.fields !== undefined) {
      validateComparisonConstraints(value, ctx, true);
    }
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

import { z } from "zod";

import { metricWindowSchema } from "./metrics.ts";
import { provenanceSchema } from "./observation-envelope.ts";

const requiredText = z.string().trim().min(1);
const lensPathSchema = z
  .string()
  .regex(/^lenses\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.ts$/u);

export const semanticUnitKinds = Object.freeze([
  "bytes",
  "bytesPerSec",
  "bitsPerSec",
  "duration",
  "timestamp",
  "countdown",
  "percent",
  "celsius",
  "watts",
  "volts",
] as const);
export type SemanticUnitKind = (typeof semanticUnitKinds)[number];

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

const customUnitKind = { kind: z.literal("custom") };
const customUnitSchema = z.union([
  z.strictObject({ ...customUnitKind, suffix: requiredText }),
  unitBaseSchema.extend(customUnitKind),
  unitStepsSchema.safeExtend(customUnitKind),
]);
type CustomUnit = z.infer<typeof customUnitSchema>;
export type CustomUnitSpec =
  | { suffix: string }
  | z.infer<typeof unitBaseSchema>
  | z.infer<typeof unitStepsSchema>;

export const semanticUnitSchema = z.union([
  z.strictObject({ kind: z.enum(semanticUnitKinds) }),
  customUnitSchema,
]);
export type SemanticUnitFormat = z.infer<typeof semanticUnitSchema>;
export const unitFormatSchema = z.union([
  semanticUnitSchema,
  z.string(),
  unitBaseSchema,
  unitStepsSchema,
]);
export type UnitFormat = z.infer<typeof unitFormatSchema>;

export type LensUnits = {
  readonly [Kind in SemanticUnitKind]: { readonly kind: Kind };
} & { readonly custom: (spec: CustomUnitSpec) => CustomUnit };

const semanticUnits = Object.fromEntries(
  semanticUnitKinds.map((kind) => [kind, Object.freeze({ kind })]),
) as Omit<LensUnits, "custom">;

export const lensUnits: LensUnits = Object.freeze({
  ...semanticUnits,
  custom(spec: CustomUnitSpec) {
    const unit = customUnitSchema.parse({ ...spec, kind: "custom" });
    if ("units" in unit) Object.freeze(unit.units);
    if ("steps" in unit) {
      unit.steps.forEach(Object.freeze);
      Object.freeze(unit.steps);
    }
    return Object.freeze(unit);
  },
});

const unitNumberFormat = new Intl.NumberFormat("zh-CN", {
  maximumFractionDigits: 2,
});

function withUnitSuffix(formatted: string, suffix: string): string {
  if (suffix === "") return formatted;
  if (suffix === "%") return `${formatted}%`;
  return `${formatted} ${suffix}`;
}

function formatNumber(value: number): string {
  return unitNumberFormat.format(Object.is(value, -0) ? 0 : value);
}

function formatScaled(
  value: number,
  base: number,
  units: readonly string[],
): string {
  let scaled = Math.abs(value);
  let index = 0;
  while (scaled >= base && index < units.length - 1) {
    scaled /= base;
    index++;
  }
  return withUnitSuffix(
    formatNumber(value < 0 ? -scaled : scaled),
    units[index]!,
  );
}

const durationSteps = [
  [1_000, "秒"],
  [60_000, "分钟"],
  [3_600_000, "小时"],
  [86_400_000, "天"],
  [31_536_000_000, "年"],
] as const;

function formatDuration(value: number, compact = false): string {
  if (value === 0) return "0 秒";
  const sign = value < 0 ? "-" : "";
  const magnitude = Math.abs(value);
  const index = durationSteps.findLastIndex(([step]) => magnitude >= step);
  if (index < 0)
    return `${sign}${formatNumber(magnitude)} ${compact ? "ms" : "毫秒"}`;

  const [step, unit] = durationSteps[index]!;
  if (compact) return `${sign}${formatNumber(magnitude / step)} ${unit}`;
  const lead = `${sign}${formatNumber(Math.floor(magnitude / step))} ${unit}`;
  const next = durationSteps[index - 1];
  if (next === undefined) return lead;
  const tail = Math.floor((magnitude % step) / next[0]);
  return tail === 0 ? lead : `${lead} ${formatNumber(tail)} ${next[1]}`;
}

function formatTimestamp(value: number): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  const fullYear = date.getUTCFullYear();
  const year = `${fullYear < 0 ? "-" : ""}${String(Math.abs(fullYear)).padStart(4, "0")}`;
  const day = `${year}年${date.getUTCMonth() + 1}月${date.getUTCDate()}日`;
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  if (
    hours === 0 &&
    minutes === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0
  )
    return day;
  return `${day} ${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")} UTC`;
}

export type UnitFormatContext = {
  at?: number | undefined;
  compact?: boolean | undefined;
};

/** Formats numeric readings. A countdown needs the query's observation time in milliseconds. */
export function formatUnitValue(
  value: number,
  unit?: UnitFormat,
  { at, compact }: UnitFormatContext = {},
): string {
  if (!Number.isFinite(value)) return "—";
  if (unit === undefined) return formatNumber(value);
  if (typeof unit === "string")
    return withUnitSuffix(formatNumber(value), unit);
  if ("kind" in unit && unit.kind !== "custom") {
    switch (unit.kind) {
      case "bytes":
        return formatScaled(value, 1024, ["B", "KiB", "MiB", "GiB", "TiB"]);
      case "bytesPerSec":
        return formatScaled(value, 1024, [
          "B/s",
          "KiB/s",
          "MiB/s",
          "GiB/s",
          "TiB/s",
        ]);
      case "bitsPerSec":
        return formatScaled(value, 1000, [
          "bit/s",
          "Kbit/s",
          "Mbit/s",
          "Gbit/s",
          "Tbit/s",
        ]);
      case "duration":
        return formatDuration(value, compact);
      case "timestamp":
        return formatTimestamp(value);
      case "countdown": {
        if (at === undefined || !Number.isFinite(value - at)) return "—";
        const delta = value - at;
        if (delta < 0) return `已过期 ${formatDuration(-delta, compact)}`;
        return delta < 60_000
          ? "即将到期"
          : `剩余 ${formatDuration(delta, compact)}`;
      }
      case "percent":
        return withUnitSuffix(formatNumber(value), "%");
      case "celsius":
        return withUnitSuffix(formatNumber(value), "°C");
      case "watts":
        return formatScaled(value, 1000, ["W", "kW", "MW"]);
      case "volts":
        return withUnitSuffix(formatNumber(value), "V");
    }
  }
  if ("suffix" in unit) return withUnitSuffix(formatNumber(value), unit.suffix);
  if ("base" in unit) return formatScaled(value, unit.base, unit.units);
  const steps = unit.steps;
  const [threshold, suffix] =
    steps.findLast(([step]) => Math.abs(value) >= step) ?? steps[0];
  return withUnitSuffix(formatNumber(value / threshold), suffix);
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

export const lensDescriptionSchema = z
  .string()
  .refine((value) => !/[\r\n]/u.test(value) && value.trim().length > 0, {
    message: "Lens description must be a non-blank single line.",
  })
  .trim();

export const lensHeaderSchema = z.strictObject({
  scope: lensScopeSchema,
  kind: lensBlockKindSchema,
  id: requiredText.optional(),
  title: requiredText,
  description: lensDescriptionSchema.optional(),
});
export type LensHeader = z.infer<typeof lensHeaderSchema>;

const block = {
  lensId: requiredText.optional(),
  blockId: requiredText,
  title: requiredText,
  stale: z.boolean(),
};
const discreteStatValue = z.union([requiredText, z.boolean()]);
const statFields = {
  ...block,
  kind: z.literal("stat"),
  subtitle: z.string().optional(),
};
const numericStatBlock = z.strictObject({
  ...statFields,
  value: z.number().finite(),
  unit: semanticUnitSchema.optional(),
});
const discreteStatBlock = z.strictObject({
  ...statFields,
  value: discreteStatValue,
  unit: z.never().optional(),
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
  z.union([z.string(), z.number().finite(), z.boolean(), z.null()]),
);
const tableBlock = z.strictObject({
  ...block,
  kind: z.literal("table"),
  columns: z.array(tableColumnSchema).min(1),
  rows: z.array(tableRowSchema),
});

function validateTableUnits(
  {
    columns = [],
    rows = [],
  }: {
    columns?: ReadonlyArray<z.infer<typeof tableColumnSchema>> | undefined;
    rows?: ReadonlyArray<z.infer<typeof tableRowSchema>> | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const unitKeys = columns
    .filter(({ unit }) => unit !== undefined)
    .map(({ key }) => key);
  for (const [index, row] of rows.entries()) {
    for (const key of unitKeys) {
      const value = row[key];
      if (value === undefined || value === null || typeof value === "number")
        continue;
      ctx.addIssue({
        code: "custom",
        path: ["rows", index, key],
        message:
          "Table cells need a finite number or null when the column declares a unit.",
      });
    }
  }
}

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

const seriesCapacitySchema = z.union([
  z.number().finite().nonnegative(),
  z.strictObject({
    value: z.number().finite().nonnegative(),
    label: requiredText.optional(),
  }),
]);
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
  unit: unitFormatSchema.optional(),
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
  unit: unitFormatSchema.optional(),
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
  .union([
    numericStatBlock,
    discreteStatBlock,
    z.discriminatedUnion("kind", [
      meterBlock,
      tableBlock,
      seriesBlockBase,
      comparisonBlockBase,
    ]),
  ])
  .superRefine((value, ctx) => {
    if (value.kind === "series") validateSeriesConstraints(value, ctx);
    else if (value.kind === "table") validateTableUnits(value, ctx);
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

const partialComparisonSingleItemSchema = z.strictObject({
  label: requiredText,
  value: z.number().finite().optional(),
});
const partialComparisonMultiItemSchema = z.strictObject({
  label: requiredText,
  values: z.record(requiredText, z.number().finite().nullable()),
  total: z.number().finite().nonnegative().optional(),
});

const lensPartialFields = z.strictObject({
  subtitle: z.string().optional(),
  current: z.number().finite().nonnegative().optional(),
  max: z.number().finite().nonnegative().optional(),
  ratio: z.number().min(0).max(1).optional(),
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
});

export const lensPartialSchema = z
  .union([
    lensPartialFields.extend({
      value: z.number().finite(),
      unit: semanticUnitSchema.optional(),
    }),
    lensPartialFields.extend({
      value: discreteStatValue,
      unit: z.never().optional(),
    }),
    lensPartialFields.extend({
      value: z.never().optional(),
      unit: unitFormatSchema.optional(),
    }),
  ])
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
    if (value.columns !== undefined && value.rows !== undefined) {
      validateTableUnits(value, ctx);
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
  }),
  z.object({
    ...lensCardBase,
    status: z.literal("insufficient"),
    stale: z.boolean().optional(),
    partial: lensPartialSchema.optional(),
    inputs: z.array(lensInputEvidenceSchema).optional(),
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
  description: lensDescriptionSchema.optional(),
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
});
export type LensResultResponse = z.infer<typeof lensResultResponseSchema>;

export const lensResultsCollectionSchema = z.object({
  at: z.number(),
  scope: lensScopeSchema,
  versionScope: z.literal("current"),
  items: z.array(lensCardOutcomeSchema),
});
export type LensResultsCollection = z.infer<typeof lensResultsCollectionSchema>;

const previewNode = z.object({
  nodeId: z.string(),
  title: z.string(),
  outcome: lensCardOutcomeSchema,
});
export const lensPreviewSchema = z.discriminatedUnion("scope", [
  z.object({
    scope: z.literal("node"),
    description: lensDescriptionSchema.optional(),
    nodes: z.array(previewNode),
  }),
  z.object({
    scope: z.literal("global"),
    description: lensDescriptionSchema.optional(),
    outcome: lensCardOutcomeSchema,
  }),
]);
export type LensPreview = z.infer<typeof lensPreviewSchema>;

/** Presentation for a user-selected raw metric window. */
export const metricWindowSurfaceSchema = metricWindowSchema.extend({
  series: seriesSurfaceSchema,
});
export type MetricWindowSurface = z.infer<typeof metricWindowSurfaceSchema>;

import { z } from "zod";

import {
  metricSampleSchema,
  observedAtSchema,
  provenanceSchema,
} from "./observation-envelope.ts";

export const metricDescriptorSchema = metricSampleSchema.omit({ value: true });
export type MetricDescriptor = z.infer<typeof metricDescriptorSchema>;

export const metricReadingSchema = metricSampleSchema.extend({
  observedAt: z.number(),
  observerId: z.string(),
  collectorId: z.string(),
  granularity: z.enum(["raw", "hour"]),
});
export type MetricReading = z.infer<typeof metricReadingSchema>;

const coverageSchema = z.object({ from: z.number(), to: z.number() });
const rawSegmentSchema = coverageSchema.extend({
  granularity: z.literal("raw"),
  points: z.array(
    z.object({
      sampleRef: z.string(),
      observedAt: z.number(),
      value: z.number(),
      delta: z.number().optional(),
    }),
  ),
});
const hourSegmentSchema = coverageSchema.extend({
  granularity: z.literal("hour"),
  points: z.array(
    z.object({
      from: z.number(),
      min: z.number().optional(),
      avg: z.number().optional(),
      max: z.number().optional(),
      delta: z.number().optional(),
    }),
  ),
});

export const metricWindowSchema = metricDescriptorSchema.extend({
  ...coverageSchema.shape,
  status: z.enum(["available", "insufficient"]),
  latestAt: z.number().optional(),
  delta: z.number().optional(),
  segments: z.array(
    z.discriminatedUnion("granularity", [rawSegmentSchema, hourSegmentSchema]),
  ),
  gaps: z.array(coverageSchema),
});
/** Raw coverage is inclusive and historical coverage includes only whole hours. */
export type MetricWindow = z.infer<typeof metricWindowSchema>;

export const nodeMetricsResponseSchema = z.object({
  at: z.number(),
  nodeId: z.string(),
  retiredAt: z.number().optional(),
  snapshotAt: z.number().optional(),
  billingAvailable: z.boolean(),
  metrics: z.array(metricDescriptorSchema),
});
export type NodeMetricsResponse = z.infer<typeof nodeMetricsResponseSchema>;

export const metricHourlySummarySchema = z.object({
  hourFrom: z.number(),
  hourTo: z.number(),
  min: z.number().optional(),
  avg: z.number().optional(),
  max: z.number().optional(),
  delta: z.number().optional(),
});
export type MetricHourlySummary = z.infer<typeof metricHourlySummarySchema>;

export const metricPointInsufficientReasonSchema = z.enum([
  "before_first_sample",
  "retention_expired",
  "hourly_summary_only",
]);
export type MetricPointInsufficientReason = z.infer<
  typeof metricPointInsufficientReasonSchema
>;

export const metricPointResponseSchema = z.discriminatedUnion("status", [
  metricDescriptorSchema.extend({
    at: z.number(),
    nodeId: z.string(),
    retiredAt: z.number().optional(),
    snapshotAt: z.number().optional(),
    status: z.literal("available"),
    sample: z.object({
      sampleRef: z.string(),
      observedAt: z.number(),
      value: z.number(),
      provenance: provenanceSchema,
    }),
  }),
  metricDescriptorSchema.extend({
    at: z.number(),
    nodeId: z.string(),
    retiredAt: z.number().optional(),
    snapshotAt: z.number().optional(),
    status: z.literal("insufficient"),
    reason: metricPointInsufficientReasonSchema,
    retainedFrom: z.number(),
    hourlySummary: metricHourlySummarySchema.optional(),
  }),
]);
export type MetricPointResponse = z.infer<typeof metricPointResponseSchema>;

export const metricSampleResponseSchema = metricDescriptorSchema.extend({
  nodeId: z.string(),
  sampleRef: z.string(),
  observedAt: z.number(),
  value: z.number(),
  delta: z.number().optional(),
  provenance: provenanceSchema,
});
export type MetricSampleResponse = z.infer<typeof metricSampleResponseSchema>;

const base64UrlAlphabet =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function encodeUtf8Base64Url(text: string): string {
  const escaped = encodeURIComponent(text);
  const bytes: number[] = [];
  for (let i = 0; i < escaped.length; i++) {
    if (escaped[i] === "%") {
      bytes.push(Number.parseInt(escaped.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(escaped.charCodeAt(i));
    }
  }
  let output = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    const combined = (a << 16) | (b << 8) | c;
    output +=
      base64UrlAlphabet[(combined >> 18) & 63]! +
      base64UrlAlphabet[(combined >> 12) & 63]!;
    if (i + 1 < bytes.length)
      output += base64UrlAlphabet[(combined >> 6) & 63]!;
    if (i + 2 < bytes.length) output += base64UrlAlphabet[combined & 63]!;
  }
  return output;
}

function decodeUtf8Base64Url(encoded: string): string | undefined {
  if (encoded.length === 0 || encoded.length % 4 === 1) return undefined;
  const values: number[] = [];
  for (const ch of encoded) {
    const index = base64UrlAlphabet.indexOf(ch);
    if (index === -1) return undefined;
    values.push(index);
  }
  const bytes: number[] = [];
  for (let i = 0; i < values.length; i += 4) {
    const c0 = values[i]!;
    const c1 = values[i + 1]!;
    const c2 = values[i + 2] ?? 0;
    const c3 = values[i + 3] ?? 0;
    const combined = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    bytes.push((combined >> 16) & 255);
    if (i + 2 < values.length) bytes.push((combined >> 8) & 255);
    if (i + 3 < values.length) bytes.push(combined & 255);
  }
  try {
    let escaped = "";
    for (const byte of bytes)
      escaped += `%${byte.toString(16).padStart(2, "0")}`;
    return decodeURIComponent(escaped);
  } catch {
    return undefined;
  }
}

export type DecodedMetricSampleRef = {
  seriesId: number;
  observedAt: number;
  envelopeId: string;
  sampleIndex: number;
};

/** Encodes a stable URL-safe reference for one recorded metric sample. */
export function encodeMetricSampleRef(
  seriesId: number,
  observedAt: number,
  envelopeId: string,
  sampleIndex: number,
): string {
  return `ms_${encodeUtf8Base64Url(JSON.stringify([seriesId, observedAt, envelopeId, sampleIndex]))}`;
}

/** Decodes and validates a metric sample reference, returning undefined on malformed tokens. */
export function decodeMetricSampleRef(
  ref: string,
): DecodedMetricSampleRef | undefined {
  if (!ref.startsWith("ms_")) return undefined;
  const json = decodeUtf8Base64Url(ref.slice(3));
  if (json === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length !== 4) return undefined;
  const [seriesId, observedAt, envelopeId, sampleIndex] = parsed as unknown[];
  if (
    typeof seriesId !== "number" ||
    !Number.isSafeInteger(seriesId) ||
    seriesId <= 0 ||
    typeof observedAt !== "number" ||
    !observedAtSchema.safeParse(observedAt).success ||
    typeof envelopeId !== "string" ||
    envelopeId.length === 0 ||
    typeof sampleIndex !== "number" ||
    !Number.isSafeInteger(sampleIndex) ||
    sampleIndex < 0
  ) {
    return undefined;
  }
  if (
    encodeMetricSampleRef(seriesId, observedAt, envelopeId, sampleIndex) !== ref
  )
    return undefined;
  return { seriesId, observedAt, envelopeId, sampleIndex };
}

const dayMs = 86_400_000;

/** Starts a monthly counter window at UTC midnight. Short months use their final day. */
export function counterWindowStart(
  at: number,
  window: { windowSeconds: number } | { monthlyResetDayAttr: string },
  resetDay?: unknown,
): number | undefined {
  if ("windowSeconds" in window) {
    const from = at - window.windowSeconds * 1000;
    return Number.isSafeInteger(from) && window.windowSeconds > 0
      ? from
      : undefined;
  }
  if (
    typeof resetDay !== "number" ||
    !Number.isInteger(resetDay) ||
    resetDay < 1 ||
    resetDay > 31
  )
    return undefined;
  const date = new Date(at);
  const reset = resetDay;
  function start(monthOffset: number): number {
    const result = new Date(0);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + monthOffset;
    const lastDay = new Date(0);
    lastDay.setUTCFullYear(year, month + 1, 1);
    const days = new Date(lastDay.getTime() - dayMs).getUTCDate();
    return result.setUTCFullYear(year, month, Math.min(reset, days));
  }
  const current = start(0);
  return current <= at ? current : start(-1);
}

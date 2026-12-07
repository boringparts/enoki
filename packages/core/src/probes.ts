import { z } from "zod";

import { decodeUtf8Base64Url, encodeUtf8Base64Url } from "./base64url.ts";
import { unitFormatSchema } from "./lenses.ts";
import { observedAtSchema } from "./observation-envelope.ts";

const singleLineNonBlank = (field: string) =>
  z
    .string()
    .refine((value) => !/[\r\n]/u.test(value) && value.trim().length > 0, {
      message: `${field} must be a non-blank single line.`,
    })
    .trim();

export const probePathSchema = z
  .string()
  .regex(/^probes\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.ts$/u);

/** Structured reading emitted by probes (and alerts) without runtime prose sentences. */
export const programmaticReadingSchema = z.union([
  z.strictObject({
    value: z.number().finite(),
    unit: unitFormatSchema.optional(),
  }),
  z.strictObject({
    value: z.union([singleLineNonBlank("Reading string value"), z.boolean()]),
  }),
]);
export type ProgrammaticReading = z.infer<typeof programmaticReadingSchema>;

export const probeStateSchema = z.enum(["up", "down", "unknown"]);
export type ProbeState = z.infer<typeof probeStateSchema>;

export const probeVerdictSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("up"),
    reading: programmaticReadingSchema.optional(),
  }),
  z.strictObject({
    state: z.literal("down"),
    reading: programmaticReadingSchema.optional(),
  }),
  z.strictObject({
    state: z.literal("unknown"),
  }),
]);
export type ProbeVerdict = z.infer<typeof probeVerdictSchema>;

export const probeTargetSchema = z.union([
  z.strictObject({ node: z.string().trim().min(1) }),
  z.strictObject({
    address: z.string().trim().min(1),
    scope: z.string().trim().min(1).optional(),
  }),
]);
export type ProbeTarget = z.infer<typeof probeTargetSchema>;

export const probeHeaderSchema = z.strictObject({
  name: singleLineNonBlank("Probe name"),
  source: z.string().trim().min(1),
  target: probeTargetSchema.optional(),
  ttlSeconds: z
    .number()
    .int()
    .positive()
    .max(Math.floor(Number.MAX_SAFE_INTEGER / 1000))
    .optional(),
});
export type ProbeHeader = z.infer<typeof probeHeaderSchema>;

export const probeCountsSchema = z.object({
  up: z.number().int().nonnegative(),
  down: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
});
export type ProbeCounts = z.infer<typeof probeCountsSchema>;

export const probeAvailabilityGapSchema = z.object({
  from: z.number(),
  to: z.number(),
});
export type ProbeAvailabilityGap = z.infer<typeof probeAvailabilityGapSchema>;

export const probeAvailabilityStatusSchema = z.enum([
  "available",
  "partial",
  "insufficient",
]);
export type ProbeAvailabilityStatus = z.infer<
  typeof probeAvailabilityStatusSchema
>;

export const probeDailyCountSchema = z.object({
  from: z.number(),
  counts: probeCountsSchema,
});
export type ProbeDailyCount = z.infer<typeof probeDailyCountSchema>;

/** 90-UTC-day availability window statistics; denominator includes only up and down. */
export const probeAvailabilitySummarySchema = z.object({
  from: z.number(),
  to: z.number(),
  status: probeAvailabilityStatusSchema,
  availability: z.number().nullable(),
  counts: probeCountsSchema,
  days: z.array(probeDailyCountSchema),
  gaps: z.array(probeAvailabilityGapSchema),
});
export type ProbeAvailabilitySummary = z.infer<
  typeof probeAvailabilitySummarySchema
>;

export const probeAvailabilityDetailSchema =
  probeAvailabilitySummarySchema.extend({
    at: z.number(),
    probeId: z.string(),
  });
export type ProbeAvailabilityDetail = z.infer<
  typeof probeAvailabilityDetailSchema
>;

/** Returns known verdict count (`up + down`), excluding unknown and failed attempts. */
export function knownProbeCount(counts: ProbeCounts): number {
  return counts.up + counts.down;
}

/** Computes `up / (up + down)`, or `null` when no known verdicts exist. */
export function calculateProbeAvailability(counts: ProbeCounts): number | null {
  const known = knownProbeCount(counts);
  return known === 0 ? null : counts.up / known;
}

/** Classifies 90-day availability pill thresholds using exact integer cross-multiplication. */
export function probeAvailabilityTier(
  counts: ProbeCounts,
): "unknown" | "healthy" | "warning" | "critical" {
  const known = knownProbeCount(counts);
  if (known === 0) return "unknown";
  if (counts.up * 100 >= known * 99) return "healthy";
  if (counts.up * 100 >= known * 95) return "warning";
  return "critical";
}

const probeEvaluatedOutcomeFields = {
  status: z.literal("evaluated"),
  verdict: probeVerdictSchema,
};

const probeFailedOutcomeFields = {
  status: z.literal("failed"),
  errorCode: z.literal("probe_evaluation_failed"),
  error: z.string(),
};

const probeInsufficientOutcomeFields = {
  status: z.literal("insufficient"),
  coverage: z.object({
    retainedFrom: z.number(),
  }),
};

const probeLinkIdentity = {
  kind: z.literal("probe"),
  linkId: z.string().regex(/^probe:/u),
  probeId: z.string(),
  name: z.string(),
  sourceId: z.string(),
  targetId: z.string(),
};

export const probeLinkSchema = z.discriminatedUnion("status", [
  z.object({
    ...probeLinkIdentity,
    ...probeEvaluatedOutcomeFields,
  }),
  z.object({
    ...probeLinkIdentity,
    ...probeFailedOutcomeFields,
  }),
  z.object({
    ...probeLinkIdentity,
    ...probeInsufficientOutcomeFields,
  }),
]);
export type ProbeLink = z.infer<typeof probeLinkSchema>;

export const probeRevisionEntrySchema = z.object({
  revisionId: z.number(),
  activatedAt: z.number(),
  endedAt: z.number().optional(),
  source: z.string(),
});
export type ProbeRevisionEntry = z.infer<typeof probeRevisionEntrySchema>;

export const probeCatalogItemSchema = z.object({
  probeId: z.string(),
  revisionId: z.number(),
  activatedAt: z.number(),
  name: z.string(),
  sourceId: z.string(),
  targetId: z.string().optional(),
  target: probeTargetSchema.optional(),
  ttlSeconds: probeHeaderSchema.shape.ttlSeconds,
});
export type ProbeCatalogItem = z.infer<typeof probeCatalogItemSchema>;

export const probeCatalogResponseSchema = z.object({
  at: z.number(),
  probes: z.array(probeCatalogItemSchema),
});
export type ProbeCatalogResponse = z.infer<typeof probeCatalogResponseSchema>;

export const probeHistoryResponseSchema = z.discriminatedUnion("status", [
  z.object({
    at: z.number(),
    probeId: z.string(),
    status: z.literal("active"),
    revisionId: z.number(),
    activatedAt: z.number(),
    endedAt: z.number().optional(),
    name: z.string(),
    sourceId: z.string(),
    targetId: z.string().optional(),
    target: probeTargetSchema.optional(),
    ttlSeconds: probeHeaderSchema.shape.ttlSeconds,
    revisions: z.array(probeRevisionEntrySchema),
  }),
  z.object({
    at: z.number(),
    probeId: z.string(),
    status: z.literal("inactive"),
    firstActivatedAt: z.number(),
    latestEndedAt: z.number().optional(),
    revisions: z.array(probeRevisionEntrySchema),
  }),
]);
export type ProbeHistoryResponse = z.infer<typeof probeHistoryResponseSchema>;

export const probeDefinitionResponseSchema = z.discriminatedUnion("status", [
  z.object({
    at: z.number(),
    probeId: z.string(),
    status: z.literal("active"),
    revisionId: z.number(),
    activatedAt: z.number(),
    endedAt: z.number().optional(),
    header: probeHeaderSchema,
    sourceId: z.string(),
    targetId: z.string().optional(),
    source: z.string(),
    revisions: z.array(probeRevisionEntrySchema),
  }),
  z.object({
    at: z.number(),
    probeId: z.string(),
    status: z.literal("inactive"),
    firstActivatedAt: z.number(),
    latestEndedAt: z.number().optional(),
    revisions: z.array(probeRevisionEntrySchema),
  }),
]);
export type ProbeDefinitionResponse = z.infer<
  typeof probeDefinitionResponseSchema
>;

export const probeRevisionResponseSchema = z.object({
  probeId: z.string(),
  revisionId: z.number(),
  activatedAt: z.number(),
  endedAt: z.number().optional(),
  header: probeHeaderSchema,
  source: z.string(),
  previousRevisionId: z.number().optional(),
  previousSource: z.string().optional(),
});
export type ProbeRevisionResponse = z.infer<typeof probeRevisionResponseSchema>;

export const recordedProbeEvaluationOutcomeSchema = z.discriminatedUnion(
  "status",
  [
    z.object({
      status: z.literal("evaluated"),
      verdict: probeVerdictSchema,
    }),
    z.object({
      status: z.literal("failed"),
      errorCode: z.literal("probe_evaluation_failed"),
      error: z.string(),
    }),
  ],
);
export type RecordedProbeEvaluationOutcome = z.infer<
  typeof recordedProbeEvaluationOutcomeSchema
>;

export const recordedProbeEvaluationSchema = z.object({
  evaluationId: z.string(),
  probeId: z.string(),
  observedAt: z.number(),
  revisionId: z.number(),
  outcome: recordedProbeEvaluationOutcomeSchema,
});
export type RecordedProbeEvaluation = z.infer<
  typeof recordedProbeEvaluationSchema
>;

export const probeEvaluationGapSchema = z.object({
  from: z.number(),
  to: z.number(),
  reason: z.enum(["retention", "hourly_only"]),
});
export type ProbeEvaluationGap = z.infer<typeof probeEvaluationGapSchema>;

/** Ordered descending by `(observedAt DESC, trigger DESC)`. */
export const probeEvaluationsResponseSchema = z.object({
  at: z.number(),
  from: z.number(),
  probeId: z.string(),
  status: z.enum(["available", "partial", "insufficient"]),
  evaluations: z.array(recordedProbeEvaluationSchema),
  gaps: z.array(probeEvaluationGapSchema),
  nextCursor: z.string().optional(),
});
export type ProbeEvaluationsResponse = z.infer<
  typeof probeEvaluationsResponseSchema
>;

/** Maximum recent evaluations returned per probe and rendered across a status strip. */
export const recentProbeEvaluationLimit = 180;

/** Ordered ascending by `(observedAt ASC, trigger ASC)` with at most `recentProbeEvaluationLimit` recent evaluations. */
export const recentProbeEvaluationsSchema = z.object({
  evaluations: z.array(recordedProbeEvaluationSchema),
  hasLegacyGap: z.boolean(),
  outOfRetention: z.boolean().optional(),
});
export type RecentProbeEvaluations = z.infer<
  typeof recentProbeEvaluationsSchema
>;

const probeExtras = {
  recent: recentProbeEvaluationsSchema.optional(),
  availability: probeAvailabilitySummarySchema.optional(),
};

const probeResultItemIdentity = {
  probeId: z.string(),
  revisionId: z.number(),
  name: z.string(),
  sourceId: z.string(),
  targetId: z.string().optional(),
  ownerNodeId: z.string(),
};

export const probeResultCollectionItemSchema = z.discriminatedUnion("status", [
  z.object({
    ...probeResultItemIdentity,
    ...probeEvaluatedOutcomeFields,
    ...probeExtras,
  }),
  z.object({
    ...probeResultItemIdentity,
    ...probeFailedOutcomeFields,
    ...probeExtras,
  }),
  z.object({
    ...probeResultItemIdentity,
    ...probeInsufficientOutcomeFields,
    ...probeExtras,
  }),
]);
export type ProbeResultCollectionItem = z.infer<
  typeof probeResultCollectionItemSchema
>;

export const probeResultResponseSchema = z.discriminatedUnion("status", [
  z.object({
    at: z.number(),
    ...probeResultItemIdentity,
    ...probeEvaluatedOutcomeFields,
    ...probeExtras,
  }),
  z.object({
    at: z.number(),
    ...probeResultItemIdentity,
    ...probeFailedOutcomeFields,
    ...probeExtras,
  }),
  z.object({
    at: z.number(),
    ...probeResultItemIdentity,
    ...probeInsufficientOutcomeFields,
    ...probeExtras,
  }),
  z.object({
    at: z.number(),
    probeId: z.string(),
    status: z.literal("inactive"),
    firstActivatedAt: z.number().optional(),
    latestEndedAt: z.number().optional(),
    retiredAt: z.number().optional(),
    ...probeExtras,
  }),
]);
export type ProbeResultResponse = z.infer<typeof probeResultResponseSchema>;

export const probeResultsCollectionSchema = z.object({
  at: z.number(),
  items: z.array(probeResultCollectionItemSchema),
});
export type ProbeResultsCollection = z.infer<
  typeof probeResultsCollectionSchema
>;

export type DecodedProbeEvaluationKey = {
  observedAt: number;
  trigger: string;
};

function encodeProbeToken(
  prefix: string,
  observedAt: number,
  trigger: string,
): string {
  return `${prefix}${encodeUtf8Base64Url(JSON.stringify([observedAt, trigger]))}`;
}

function decodeProbeToken(
  prefix: string,
  token: string,
): DecodedProbeEvaluationKey | undefined {
  if (!token.startsWith(prefix)) return undefined;
  const json = decodeUtf8Base64Url(token.slice(prefix.length));
  if (json === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return undefined;
  const [observedAt, trigger] = parsed as unknown[];
  if (
    typeof observedAt !== "number" ||
    !observedAtSchema.safeParse(observedAt).success ||
    typeof trigger !== "string" ||
    trigger.length === 0
  ) {
    return undefined;
  }
  if (encodeProbeToken(prefix, observedAt, trigger) !== token) return undefined;
  return { observedAt, trigger };
}

/** Encodes a stable URL-safe identifier for one recorded probe evaluation. */
export function encodeProbeEvaluationId(
  observedAt: number,
  trigger: string,
): string {
  return encodeProbeToken("pe_", observedAt, trigger);
}

/** Decodes and validates a recorded probe evaluation ID, returning undefined on malformed tokens. */
export function decodeProbeEvaluationId(
  evaluationId: string,
): DecodedProbeEvaluationKey | undefined {
  return decodeProbeToken("pe_", evaluationId);
}

/** Encodes a pagination cursor positioned at `(observedAt, trigger)` for descending probe evaluation pages. */
export function encodeProbeEvaluationCursor(
  observedAt: number,
  trigger: string,
): string {
  return encodeProbeToken("pec_", observedAt, trigger);
}

/** Decodes and validates a probe evaluation pagination cursor, returning undefined on malformed tokens. */
export function decodeProbeEvaluationCursor(
  cursor: string,
): DecodedProbeEvaluationKey | undefined {
  return decodeProbeToken("pec_", cursor);
}

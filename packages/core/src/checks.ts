import { z } from "zod";

import { alertPreviewSchema } from "./alerts.ts";
import { decodeUtf8Base64Url, encodeUtf8Base64Url } from "./base64url.ts";
import { lensPreviewSchema } from "./lenses.ts";
import { notificationPolicyPreviewSchema } from "./notifications.ts";
import { observedAtSchema } from "./observation-envelope.ts";
import { probeVerdictSchema } from "./probes.ts";
import { previewMeasurementSchema } from "./rules.ts";

export const checkStateSchema = z.enum(["up", "degraded", "down", "unknown"]);
export type CheckState = z.infer<typeof checkStateSchema>;

export const checkVerdictSchema = z.object({
  state: checkStateSchema,
  detail: z.string(),
});
export type CheckVerdict = z.infer<typeof checkVerdictSchema>;

export const checkHeaderSchema = z.strictObject({
  name: z.string().trim().min(1),
  source: z.string().min(1),
  target: z
    .union([
      z.strictObject({ node: z.string().min(1) }),
      z.strictObject({
        address: z.string().min(1),
        scope: z.string().min(1).optional(),
      }),
    ])
    .optional(),
  ttlSeconds: z
    .number()
    .positive()
    .max(Number.MAX_SAFE_INTEGER / 1000),
  debounce: z.number().int().min(1).optional(),
});
export type CheckHeader = z.infer<typeof checkHeaderSchema>;

export const checkCountsSchema = z.object({
  up: z.number().int().nonnegative(),
  degraded: z.number().int().nonnegative(),
  down: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
});
export type CheckCounts = z.infer<typeof checkCountsSchema>;

export const checkAvailabilityGapSchema = z.object({
  from: z.number(),
  to: z.number(),
});
export type CheckAvailabilityGap = z.infer<typeof checkAvailabilityGapSchema>;

export const checkAvailabilityStatusSchema = z.enum([
  "available",
  "partial",
  "insufficient",
]);
export type CheckAvailabilityStatus = z.infer<
  typeof checkAvailabilityStatusSchema
>;

export const checkDailyCountSchema = z.object({
  from: z.number(),
  counts: checkCountsSchema,
});
export type CheckDailyCount = z.infer<typeof checkDailyCountSchema>;

/** 90-UTC-day availability window statistics; denominator includes only up, degraded, and down. */
export const checkAvailabilitySummarySchema = z.object({
  from: z.number(),
  to: z.number(),
  status: checkAvailabilityStatusSchema,
  availability: z.number().nullable(),
  counts: checkCountsSchema,
  days: z.array(checkDailyCountSchema),
  gaps: z.array(checkAvailabilityGapSchema),
});
export type CheckAvailabilitySummary = z.infer<
  typeof checkAvailabilitySummarySchema
>;

export const checkAvailabilityDetailSchema =
  checkAvailabilitySummarySchema.extend({
    at: z.number(),
    checkId: z.string(),
  });
export type CheckAvailabilityDetail = z.infer<
  typeof checkAvailabilityDetailSchema
>;

export const lastConfirmedVerdictSchema = z.object({
  verdict: checkVerdictSchema,
  revisionId: z.number(),
  confirmedAt: z.number(),
});
export type LastConfirmedVerdict = z.infer<typeof lastConfirmedVerdictSchema>;

const checkEvaluatedOutcomeFields = {
  status: z.literal("evaluated"),
  verdict: checkVerdictSchema,
};

const checkFailedOutcomeFields = {
  status: z.literal("failed"),
  errorCode: z.literal("check_evaluation_failed"),
  error: z.string(),
  lastConfirmed: lastConfirmedVerdictSchema.optional(),
};

const checkInsufficientOutcomeFields = {
  status: z.literal("insufficient"),
  coverage: z.object({
    retainedFrom: z.number(),
  }),
};

const checkSurfaceIdentity = {
  checkId: z.string(),
  revisionId: z.number(),
  name: z.string(),
  sourceId: z.string(),
  targetId: z.string().optional(),
};

export const checkSurfaceEvaluatedSchema = z.object({
  ...checkSurfaceIdentity,
  ...checkEvaluatedOutcomeFields,
});

export const checkSurfaceFailedSchema = z.object({
  ...checkSurfaceIdentity,
  ...checkFailedOutcomeFields,
});

export const checkSurfaceInsufficientSchema = z.object({
  ...checkSurfaceIdentity,
  ...checkInsufficientOutcomeFields,
});

export const checkSurfaceSchema = z.discriminatedUnion("status", [
  checkSurfaceEvaluatedSchema,
  checkSurfaceFailedSchema,
  checkSurfaceInsufficientSchema,
]);
export type CheckSurface = z.infer<typeof checkSurfaceSchema>;

/** Returns known verdict count (`up + degraded + down`), excluding unknown and failed attempts. */
export function knownCheckCount(counts: CheckCounts): number {
  return counts.up + counts.degraded + counts.down;
}

/** Computes availability over known verdicts, or `null` when no known verdicts exist. */
export function calculateCheckAvailability(counts: CheckCounts): number | null {
  const known = knownCheckCount(counts);
  return known === 0 ? null : counts.up / known;
}

/** Classifies 90-day availability pill thresholds using exact integer cross-multiplication. */
export function checkAvailabilityTier(
  counts: CheckCounts,
): "unknown" | "healthy" | "warning" | "critical" {
  const known = knownCheckCount(counts);
  if (known === 0) return "unknown";
  if (counts.up * 100 >= known * 99) return "healthy";
  if (counts.up * 100 >= known * 95) return "warning";
  return "critical";
}

const checkLinkIdentity = {
  linkId: z.string(),
  checkId: z.string(),
  name: z.string(),
  sourceId: z.string(),
  targetId: z.string(),
};

export const checkLinkEvaluatedSchema = z.object({
  ...checkLinkIdentity,
  ...checkEvaluatedOutcomeFields,
});

export const checkLinkFailedSchema = z.object({
  ...checkLinkIdentity,
  ...checkFailedOutcomeFields,
});

export const checkLinkInsufficientSchema = z.object({
  ...checkLinkIdentity,
  ...checkInsufficientOutcomeFields,
});

export const checkLinkSchema = z.discriminatedUnion("status", [
  checkLinkEvaluatedSchema,
  checkLinkFailedSchema,
  checkLinkInsufficientSchema,
]);
export type CheckLink = z.infer<typeof checkLinkSchema>;

export const transitionEventSchema = z.object({
  kind: z.literal("transitionEvent"),
  eventId: z.string(),
  observedAt: z.number(),
  checkId: z.string(),
  name: z.string(),
  nodeId: z.string(),
  previousRevisionId: z.number(),
  revisionId: z.number(),
  before: checkVerdictSchema,
  after: checkVerdictSchema,
  transitionCause: z.enum(["realityChange", "standardChange", "both"]),
});
export type TransitionEvent = z.infer<typeof transitionEventSchema>;

export const rulePathSchema = z
  .string()
  .regex(
    /^(?:(checks|alerts|probes|lenses)\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.ts|notifications\.ts)$/u,
  );
export const ruleSourcesSchema = z.record(rulePathSchema, z.string());
export const ruleDiagnosticSchema = z.object({
  path: rulePathSchema.optional(),
  code: z.number().optional(),
  line: z.number().optional(),
  column: z.number().optional(),
  message: z.string(),
});

export type RuleDiagnostic = z.infer<typeof ruleDiagnosticSchema>;

export const workspaceStateSchema = z.strictObject({
  version: z.literal(1),
  hashes: z.record(rulePathSchema, z.string().regex(/^[a-f0-9]{64}$/u)),
});
export type WorkspaceState = z.infer<typeof workspaceStateSchema>;

export const workspacePullSchema = z.object({
  files: ruleSourcesSchema,
  state: workspaceStateSchema,
  sdk: z.string(),
  tsconfig: z.string(),
});

export const workspacePushSchema = z.strictObject({
  state: workspaceStateSchema,
  files: ruleSourcesSchema,
  dryRun: z.boolean().optional(),
  ignoreWarnings: z.boolean().optional(),
  at: z.iso.datetime({ offset: true }).optional(),
});
export type WorkspacePush = z.infer<typeof workspacePushSchema>;

export const workspacePushResultSchema = z.object({
  state: workspaceStateSchema,
  at: observedAtSchema,
  changes: z.array(
    z.union([
      z.object({
        path: rulePathSchema.regex(/^checks\//u),
        before: checkVerdictSchema.nullable(),
        after: checkVerdictSchema.nullable(),
        measurement: previewMeasurementSchema,
      }),
      z.object({
        path: rulePathSchema.regex(/^alerts\//u),
        before: alertPreviewSchema.nullable(),
        after: alertPreviewSchema.nullable(),
        measurement: previewMeasurementSchema,
      }),
      z.object({
        path: rulePathSchema.regex(/^probes\//u),
        before: probeVerdictSchema.nullable(),
        after: probeVerdictSchema.nullable(),
        measurement: previewMeasurementSchema,
      }),
      z.object({
        path: rulePathSchema.regex(/^lenses\//u),
        before: lensPreviewSchema.nullable(),
        after: lensPreviewSchema.nullable(),
        measurement: previewMeasurementSchema,
      }),
      z.object({
        path: z.literal("notifications.ts"),
        before: notificationPolicyPreviewSchema.nullable(),
        after: notificationPolicyPreviewSchema.nullable(),
        measurement: previewMeasurementSchema,
      }),
    ]),
  ),
  /** Warnings for the whole merged workspace, including unchanged files. */
  warnings: z.array(ruleDiagnosticSchema),
  /** Whether files added or content-modified by this push produced a warning. */
  changedWarnings: z.boolean(),
});
export type WorkspacePushResult = z.infer<typeof workspacePushResultSchema>;

export const notificationSinkSchema = z.strictObject({
  url: z.url({ protocol: /^https?$/u }).nullable(),
});

export const notificationSinkResponseSchema = z.object({
  url: z.string().nullable(),
});
export type NotificationSinkResponse = z.infer<
  typeof notificationSinkResponseSchema
>;

export const checkHistorySchema = z.object({
  checkId: z.string(),
  revisions: z.array(
    z.object({
      revisionId: z.number(),
      activatedAt: z.number(),
      endedAt: z.number().optional(),
      source: z.string(),
    }),
  ),
});
export type CheckHistory = z.infer<typeof checkHistorySchema>;

export const checkCatalogItemSchema = z.object({
  checkId: z.string(),
  revisionId: z.number(),
  activatedAt: z.number(),
  name: z.string(),
  sourceId: z.string(),
  targetId: z.string().optional(),
  target: checkHeaderSchema.shape.target,
  ttlSeconds: z.number(),
  debounce: z.number().int().min(1),
});
export type CheckCatalogItem = z.infer<typeof checkCatalogItemSchema>;

export const checkCatalogResponseSchema = z.object({
  at: z.number(),
  checks: z.array(checkCatalogItemSchema),
});
export type CheckCatalogResponse = z.infer<typeof checkCatalogResponseSchema>;

export const checkDefinitionResponseSchema = z.discriminatedUnion("status", [
  z.object({
    at: z.number(),
    checkId: z.string(),
    status: z.literal("active"),
    revisionId: z.number(),
    activatedAt: z.number(),
    endedAt: z.number().optional(),
    header: checkHeaderSchema,
    sourceId: z.string(),
    targetId: z.string().optional(),
    source: z.string(),
  }),
  z.object({
    at: z.number(),
    checkId: z.string(),
    status: z.literal("inactive"),
    firstActivatedAt: z.number(),
    latestEndedAt: z.number().optional(),
  }),
]);
export type CheckDefinitionResponse = z.infer<
  typeof checkDefinitionResponseSchema
>;

export const checkRevisionResponseSchema = z.object({
  checkId: z.string(),
  revisionId: z.number(),
  activatedAt: z.number(),
  endedAt: z.number().optional(),
  header: checkHeaderSchema,
  source: z.string(),
});
export type CheckRevisionResponse = z.infer<typeof checkRevisionResponseSchema>;

const checkResultItemIdentity = {
  checkId: z.string(),
  revisionId: z.number(),
  name: z.string(),
  sourceId: z.string(),
  targetId: z.string().optional(),
  ownerNodeId: z.string(),
};

const checkResultItemEvaluatedSchema = z.object({
  ...checkResultItemIdentity,
  ...checkEvaluatedOutcomeFields,
});

const checkResultItemFailedSchema = z.object({
  ...checkResultItemIdentity,
  ...checkFailedOutcomeFields,
});

const checkResultItemInsufficientSchema = z.object({
  ...checkResultItemIdentity,
  ...checkInsufficientOutcomeFields,
});

export const checkResultEvaluatedSchema = checkResultItemEvaluatedSchema.extend(
  {
    at: z.number(),
  },
);

export const checkResultFailedSchema = checkResultItemFailedSchema.extend({
  at: z.number(),
});

export const checkResultInactiveSchema = z.object({
  at: z.number(),
  checkId: z.string(),
  status: z.literal("inactive"),
  firstActivatedAt: z.number().optional(),
  latestEndedAt: z.number().optional(),
  retiredAt: z.number().optional(),
});

export const checkResultInsufficientSchema =
  checkResultItemInsufficientSchema.extend({
    at: z.number(),
  });

export const checkResultResponseSchema = z.discriminatedUnion("status", [
  checkResultEvaluatedSchema,
  checkResultFailedSchema,
  checkResultInactiveSchema,
  checkResultInsufficientSchema,
]);
export type CheckResultResponse = z.infer<typeof checkResultResponseSchema>;

export const recordedCheckEvaluationOutcomeSchema = z.discriminatedUnion(
  "status",
  [
    z.object({
      status: z.literal("evaluated"),
      verdict: checkVerdictSchema,
    }),
    z.object({
      status: z.literal("failed"),
      errorCode: z.literal("check_evaluation_failed"),
      error: z.string(),
      lastConfirmed: lastConfirmedVerdictSchema
        .omit({ revisionId: true })
        .optional(),
    }),
  ],
);
export type RecordedCheckEvaluationOutcome = z.infer<
  typeof recordedCheckEvaluationOutcomeSchema
>;

export const recordedCheckEvaluationSchema = z.object({
  evaluationId: z.string(),
  checkId: z.string(),
  observedAt: z.number(),
  revisionId: z.number(),
  outcome: recordedCheckEvaluationOutcomeSchema,
});
export type RecordedCheckEvaluation = z.infer<
  typeof recordedCheckEvaluationSchema
>;

export const checkEvaluationGapSchema = z.object({
  from: z.number(),
  to: z.number(),
  reason: z.enum(["retention", "hourly_only"]),
});
export type CheckEvaluationGap = z.infer<typeof checkEvaluationGapSchema>;

/** Ordered descending by `(observedAt DESC, trigger DESC)`. */
export const checkEvaluationsResponseSchema = z.object({
  at: z.number(),
  from: z.number(),
  checkId: z.string(),
  status: z.enum(["available", "partial", "insufficient"]),
  evaluations: z.array(recordedCheckEvaluationSchema),
  gaps: z.array(checkEvaluationGapSchema),
  nextCursor: z.string().optional(),
});
export type CheckEvaluationsResponse = z.infer<
  typeof checkEvaluationsResponseSchema
>;

/** Maximum recent evaluations returned per check and rendered across a full-width availability strip. */
export const recentCheckEvaluationLimit = 180;

/** Ordered ascending by `(observedAt ASC, trigger ASC)` with at most `recentCheckEvaluationLimit` recent evaluations. */
export const recentCheckEvaluationsSchema = z.object({
  evaluations: z.array(recordedCheckEvaluationSchema),
  hasLegacyGap: z.boolean(),
  outOfRetention: z.boolean().optional(),
});
export type RecentCheckEvaluations = z.infer<
  typeof recentCheckEvaluationsSchema
>;

const availabilityExtras = {
  recent: recentCheckEvaluationsSchema.optional(),
  availability: checkAvailabilitySummarySchema.optional(),
};

export const checkAvailabilitySchema = z.discriminatedUnion("status", [
  checkSurfaceEvaluatedSchema.extend(availabilityExtras),
  checkSurfaceFailedSchema.extend(availabilityExtras),
  checkSurfaceInsufficientSchema.extend(availabilityExtras),
]);
export type CheckAvailability = z.infer<typeof checkAvailabilitySchema>;

export const checkResultCollectionItemSchema = z.discriminatedUnion("status", [
  checkResultItemEvaluatedSchema.extend(availabilityExtras),
  checkResultItemFailedSchema.extend(availabilityExtras),
  checkResultItemInsufficientSchema.extend(availabilityExtras),
]);
export type CheckResultCollectionItem = z.infer<
  typeof checkResultCollectionItemSchema
>;

export const checkResultsCollectionSchema = z.object({
  at: z.number(),
  items: z.array(checkResultCollectionItemSchema),
});
export type CheckResultsCollection = z.infer<
  typeof checkResultsCollectionSchema
>;

export type DecodedCheckEvaluationKey = {
  observedAt: number;
  trigger: string;
};

function encodeCheckToken(
  prefix: string,
  observedAt: number,
  trigger: string,
): string {
  return `${prefix}${encodeUtf8Base64Url(JSON.stringify([observedAt, trigger]))}`;
}

function decodeCheckToken(
  prefix: string,
  token: string,
): DecodedCheckEvaluationKey | undefined {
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
  if (encodeCheckToken(prefix, observedAt, trigger) !== token) return undefined;
  return { observedAt, trigger };
}

/** Encodes a stable URL-safe identifier for one recorded check evaluation attempt. */
export function encodeCheckEvaluationId(
  observedAt: number,
  trigger: string,
): string {
  return encodeCheckToken("ce_", observedAt, trigger);
}

/** Decodes and validates a recorded check evaluation ID, returning undefined on malformed tokens. */
export function decodeCheckEvaluationId(
  evaluationId: string,
): DecodedCheckEvaluationKey | undefined {
  return decodeCheckToken("ce_", evaluationId);
}

/** Encodes a pagination cursor positioned at `(observedAt, trigger)` for descending evaluation pages. */
export function encodeCheckEvaluationCursor(
  observedAt: number,
  trigger: string,
): string {
  return encodeCheckToken("cec_", observedAt, trigger);
}

/** Decodes and validates a check evaluation pagination cursor, returning undefined on malformed tokens. */
export function decodeCheckEvaluationCursor(
  cursor: string,
): DecodedCheckEvaluationKey | undefined {
  return decodeCheckToken("cec_", cursor);
}

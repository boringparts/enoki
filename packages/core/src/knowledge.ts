import { z } from "zod";

import { decodeUtf8Base64Url, encodeUtf8Base64Url } from "./base64url.ts";
import { observedAtSchema } from "./observation-envelope.ts";

// Keep free-text knowledge short enough to include every guardrail in a brief.
function shortLine(max: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\r\n\u2028\u2029]+$/u);
}

const guardrailEntries = z.array(shortLine(200)).max(8);

export const guardrailSchema = z.strictObject({
  pointer: guardrailEntries,
  taboo: guardrailEntries,
  name: shortLine(80).optional(),
  role: shortLine(120).optional(),
});

export type Guardrail = z.infer<typeof guardrailSchema>;

export const knowledgeNodeIdSchema = z.string().min(1).max(512);
export const caseIdSchema = z
  .string()
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u);
export const caseVerdictSchema = shortLine(320);
const ruleIdSegmentPattern = "[a-zA-Z0-9][a-zA-Z0-9._-]*";
export const guardingRuleIdSchema = z
  .string()
  .regex(
    new RegExp(
      `^(?:${ruleIdSegmentPattern}|builtin:${ruleIdSegmentPattern}|(?:alerts|probes)\\/${ruleIdSegmentPattern}(?:\\.ts)?)$`,
      "u",
    ),
  );
const caseNodeIdsSchema = z.array(knowledgeNodeIdSchema);
export const guardingRuleIdsSchema = z.array(guardingRuleIdSchema).min(1);
export const caseExemptionSchema = shortLine(200);

export const createCaseSchema = z.strictObject({
  caseId: caseIdSchema,
  title: shortLine(100),
  verdict: caseVerdictSchema,
  nodeIds: caseNodeIdsSchema,
});

export const updateCaseSchema = z.strictObject({ verdict: caseVerdictSchema });

export const caseEntryInputSchema = z.strictObject({
  kind: z.enum(["hypothesis_rejected", "finding", "decision"]),
  text: shortLine(200),
});

const guardingRulesSchema = z.strictObject({
  ruleIds: guardingRuleIdsSchema,
});
const exemptionResolutionSchema = z.strictObject({
  exemption: caseExemptionSchema,
});
export const caseResolutionSchema = z.union([
  guardingRulesSchema,
  exemptionResolutionSchema,
]);
export const archiveCaseSchema = z.union([
  guardingRulesSchema.extend(updateCaseSchema.shape),
  exemptionResolutionSchema.extend(updateCaseSchema.shape),
]);

export const caseEntrySchema = caseEntryInputSchema.extend({
  entryId: z.string().min(1),
  at: z.number(),
});

export const caseNodeSummarySchema = z.object({
  nodeId: z.string(),
  href: z.string(),
  title: z.string(),
});

export const caseIndexSchema = createCaseSchema.extend({
  verdictScope: z.literal("current"),
  createdAt: z.number(),
  updatedAt: z.number(),
  archivedAt: z.number().optional(),
});

export const caseRecordSchema = caseIndexSchema.extend({
  entries: z.array(caseEntrySchema),
  resolution: caseResolutionSchema.optional(),
});

export const caseEntryAppendResponseSchema = caseRecordSchema.extend({
  entryId: z.string().min(1),
});

/** Default compact case index returned by `GET /api/cases` without `include`. */
export const caseIndexListSchema = z.object({
  cases: z.array(caseIndexSchema),
  nodes: z.array(caseNodeSummarySchema),
});

/** Expanded case list returned when `include=entries,resolution` is requested. */
export const caseSurfaceSchema = z.object({
  cases: z.array(caseRecordSchema),
  nodes: z.array(caseNodeSummarySchema),
});

export const caseIndexWithIncludesItemSchema = caseIndexSchema.extend({
  entries: z.array(caseEntrySchema).optional(),
  resolution: caseResolutionSchema.optional(),
});

export const caseIndexWithIncludesSchema = z.object({
  cases: z.array(caseIndexWithIncludesItemSchema),
  nodes: z.array(caseNodeSummarySchema),
});

export const caseEntriesResponseSchema = z.object({
  at: z.number(),
  from: z.number(),
  caseId: z.string(),
  entries: z.array(caseEntrySchema),
  nextCursor: z.string().optional(),
});

export const caseEntryDetailSchema = caseEntrySchema.extend({
  caseId: z.string(),
});

export type CaseEntry = z.infer<typeof caseEntrySchema>;
export type CaseNodeSummary = z.infer<typeof caseNodeSummarySchema>;
export type CaseIndex = z.infer<typeof caseIndexSchema>;
export type CaseRecord = z.infer<typeof caseRecordSchema>;
export type CaseEntryAppendResponse = z.infer<
  typeof caseEntryAppendResponseSchema
>;
export type CaseIndexList = z.infer<typeof caseIndexListSchema>;
export type CaseSurface = z.infer<typeof caseSurfaceSchema>;
export type CaseIndexWithIncludes = z.infer<typeof caseIndexWithIncludesSchema>;
export type CaseEntriesResponse = z.infer<typeof caseEntriesResponseSchema>;
export type CaseEntryDetail = z.infer<typeof caseEntryDetailSchema>;
export type CaseEntryInput = z.infer<typeof caseEntryInputSchema>;
export type CaseResolution = z.infer<typeof caseResolutionSchema>;
export type CreateCase = z.infer<typeof createCaseSchema>;

/** Formats a positive integer entry primary key as a public entry ID. */
export function encodeCaseEntryId(id: number): string {
  return `entry-${id}`;
}

/** Parses a public `entry-<id>` identifier into its positive integer key, or undefined if malformed. */
export function decodeCaseEntryId(entryId: string): number | undefined {
  const match = /^entry-([1-9]\d*)$/u.exec(entryId);
  if (match === null) return undefined;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

/** Encodes an ascending `(at, id)` pagination cursor for case entries. */
export function encodeCaseEntryCursor(at: number, id: number): string {
  return `cek_${encodeUtf8Base64Url(JSON.stringify([at, id]))}`;
}

/** Decodes and canonically validates a case-entry pagination cursor. */
export function decodeCaseEntryCursor(
  cursor: string,
): { at: number; id: number } | undefined {
  if (!cursor.startsWith("cek_")) return undefined;
  const json = decodeUtf8Base64Url(cursor.slice("cek_".length));
  if (json === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return undefined;
  const [at, id] = parsed as unknown[];
  if (
    typeof at !== "number" ||
    !observedAtSchema.safeParse(at).success ||
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id <= 0
  ) {
    return undefined;
  }
  return encodeCaseEntryCursor(at, id) === cursor ? { at, id } : undefined;
}

export const retireNodeSchema = z.strictObject({
  rebindTo: knowledgeNodeIdSchema.optional(),
});

export const retirementSchema = retireNodeSchema.extend({
  nodeId: knowledgeNodeIdSchema,
  retiredAt: z.number(),
});
export type Retirement = z.infer<typeof retirementSchema>;

export const retirementEventSchema = retirementSchema.extend({
  kind: z.literal("nodeRetired"),
  title: z.string(),
  observedAt: z.number(),
});

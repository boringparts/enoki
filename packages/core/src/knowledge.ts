import { z } from "zod";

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
const checkIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u);
const caseNodeIdsSchema = z.array(knowledgeNodeIdSchema);
export const guardingCheckIdsSchema = z.array(checkIdSchema).min(1);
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

const guardingChecksSchema = z.strictObject({
  checkIds: guardingCheckIdsSchema,
});
const exemptionResolutionSchema = z.strictObject({
  exemption: caseExemptionSchema,
});
export const caseResolutionSchema = z.union([
  guardingChecksSchema,
  exemptionResolutionSchema,
]);
export const archiveCaseSchema = z.union([
  guardingChecksSchema.extend(updateCaseSchema.shape),
  exemptionResolutionSchema.extend(updateCaseSchema.shape),
]);

export const caseIndexSchema = createCaseSchema.extend({
  createdAt: z.number(),
  updatedAt: z.number(),
  archivedAt: z.number().optional(),
});

export const caseFileSchema = caseIndexSchema.extend({
  entries: z.array(caseEntryInputSchema.extend({ at: z.number() })),
  resolution: caseResolutionSchema.optional(),
});

export const caseSurfaceSchema = z.object({
  cases: z.array(caseFileSchema),
  nodes: z.array(
    z.object({ nodeId: z.string(), href: z.string(), title: z.string() }),
  ),
});

export type CaseIndex = z.infer<typeof caseIndexSchema>;
export type CaseFile = z.infer<typeof caseFileSchema>;
export type CaseEntryInput = z.infer<typeof caseEntryInputSchema>;
export type CaseResolution = z.infer<typeof caseResolutionSchema>;
export type CreateCase = z.infer<typeof createCaseSchema>;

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

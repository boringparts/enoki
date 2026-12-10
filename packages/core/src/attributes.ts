import { z } from "zod";

import {
  attributeValueSchema,
  observedAtSchema,
  provenanceSchema,
} from "./observation-envelope.ts";
import { decodeTaggedRef, encodeTaggedRef } from "./ref-encoding.ts";

export const claimAuthoritySchema = z.enum(["self", "neighbor"]);
export type ClaimAuthority = z.infer<typeof claimAuthoritySchema>;

export const attributeRevisionSchema = z.object({
  value: attributeValueSchema,
  previousValue: attributeValueSchema.optional(),
  firstMs: z.number(),
  lastConfirmedMs: z.number(),
  provenance: provenanceSchema,
});
export type AttributeRevision = z.infer<typeof attributeRevisionSchema>;

/** Collector error attributes follow the edge agent's `edge.collector.<id>.last_error` convention. */
export function isCollectorErrorAttributeKey(key: string): boolean {
  return /^edge\.collector\..+\.last_error$/u.test(key);
}

export const attributeCoverageGapSchema = z.object({
  from: z.number(),
  to: z.number(),
  reason: z.enum(["before_first_observation", "retention"]),
});
export type AttributeCoverageGap = z.infer<typeof attributeCoverageGapSchema>;

export const nodeAttributeKeySchema = z.object({
  key: z.string(),
  isCollectorError: z.boolean(),
});
export type NodeAttributeKey = z.infer<typeof nodeAttributeKeySchema>;

export const nodeAttributesCatalogSchema = z.object({
  at: z.number(),
  nodeId: z.string(),
  retiredAt: z.number().optional(),
  snapshotAt: z.number().optional(),
  keys: z.array(nodeAttributeKeySchema),
});
export type NodeAttributesCatalog = z.infer<typeof nodeAttributesCatalogSchema>;

export const nodeAttributeValueResponseSchema = z.discriminatedUnion("status", [
  z.object({
    at: z.number(),
    nodeId: z.string(),
    key: z.string(),
    retiredAt: z.number().optional(),
    snapshotAt: z.number().optional(),
    status: z.literal("available"),
    revisionRef: z.string(),
    value: attributeValueSchema,
    previousValue: attributeValueSchema.optional(),
    firstMs: z.number(),
    lastConfirmedMs: z.number(),
    provenance: provenanceSchema,
  }),
  z.object({
    at: z.number(),
    nodeId: z.string(),
    key: z.string(),
    retiredAt: z.number().optional(),
    snapshotAt: z.number().optional(),
    status: z.literal("insufficient"),
    reason: z
      .enum(["before_first_observation", "retention_expired"])
      .optional(),
    firstObservedAt: z.number().optional(),
    retainedFrom: z.number().optional(),
    gaps: z.array(attributeCoverageGapSchema).optional(),
  }),
]);
export type NodeAttributeValueResponse = z.infer<
  typeof nodeAttributeValueResponseSchema
>;

export const attributeRevisionEntrySchema = attributeRevisionSchema.extend({
  revisionRef: z.string(),
});
export type AttributeRevisionEntry = z.infer<
  typeof attributeRevisionEntrySchema
>;

export const attributeRevisionsResponseSchema = z.object({
  at: z.number(),
  from: z.number(),
  nodeId: z.string(),
  key: z.string(),
  retiredAt: z.number().optional(),
  snapshotAt: z.number().optional(),
  status: z.enum(["available", "partial", "insufficient"]),
  gaps: z.array(attributeCoverageGapSchema),
  revisions: z.array(attributeRevisionEntrySchema),
  nextCursor: z.string().optional(),
});
export type AttributeRevisionsResponse = z.infer<
  typeof attributeRevisionsResponseSchema
>;

export const attributeRevisionDetailResponseSchema = z.object({
  at: z.number(),
  nodeId: z.string(),
  key: z.string(),
  retiredAt: z.number().optional(),
  snapshotAt: z.number().optional(),
  revisionRef: z.string(),
  revision: attributeRevisionSchema,
});
export type AttributeRevisionDetailResponse = z.infer<
  typeof attributeRevisionDetailResponseSchema
>;

export type DecodedAttributeRevisionRef = {
  firstMs: number;
};

/** Encodes a stable URL-safe reference for a standing attribute revision interval. */
export function encodeAttributeRevisionRef(firstMs: number): string {
  return encodeTaggedRef("ar_", [firstMs]);
}

/** Decodes and validates an attribute revision reference, returning undefined on malformed tokens. */
export function decodeAttributeRevisionRef(
  ref: string,
): DecodedAttributeRevisionRef | undefined {
  const parsed = decodeTaggedRef("ar_", ref);
  if (parsed === undefined || parsed.length !== 1) return undefined;
  const [firstMs] = parsed;
  if (
    typeof firstMs !== "number" ||
    !observedAtSchema.safeParse(firstMs).success
  ) {
    return undefined;
  }
  if (encodeAttributeRevisionRef(firstMs) !== ref) return undefined;
  return { firstMs };
}

export type AttributeRevisionCursor = {
  firstMs: number;
};

/** Encodes a pagination cursor for attribute revisions ordered by `firstMs DESC`. */
export function encodeAttributeRevisionCursor(firstMs: number): string {
  return encodeTaggedRef("arc_", [firstMs]);
}

/** Decodes an attribute revision pagination cursor, returning undefined when malformed. */
export function decodeAttributeRevisionCursor(
  cursor: string,
): AttributeRevisionCursor | undefined {
  const parsed = decodeTaggedRef("arc_", cursor);
  if (parsed === undefined || parsed.length !== 1) return undefined;
  const [firstMs] = parsed;
  if (
    typeof firstMs !== "number" ||
    !observedAtSchema.safeParse(firstMs).success
  ) {
    return undefined;
  }
  if (encodeAttributeRevisionCursor(firstMs) !== cursor) return undefined;
  return { firstMs };
}

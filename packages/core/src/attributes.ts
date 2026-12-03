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
  claimAuthority: claimAuthoritySchema,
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
    claimAuthority: claimAuthoritySchema,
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

export const attributeObservationSchema = z.object({
  observationRef: z.string(),
  value: attributeValueSchema,
  claimAuthority: claimAuthoritySchema,
  envelopeId: z.string(),
  provenance: provenanceSchema,
});
export type AttributeObservation = z.infer<typeof attributeObservationSchema>;

export const attributeObservationsResponseSchema = z.object({
  at: z.number(),
  from: z.number(),
  nodeId: z.string(),
  key: z.string(),
  retiredAt: z.number().optional(),
  snapshotAt: z.number().optional(),
  status: z.enum(["available", "partial", "insufficient"]),
  gaps: z.array(attributeCoverageGapSchema),
  observations: z.array(attributeObservationSchema),
  nextCursor: z.string().optional(),
});
export type AttributeObservationsResponse = z.infer<
  typeof attributeObservationsResponseSchema
>;

export const attributeObservationDetailResponseSchema =
  attributeObservationSchema.extend({
    nodeId: z.string(),
    key: z.string(),
  });
export type AttributeObservationDetailResponse = z.infer<
  typeof attributeObservationDetailResponseSchema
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

export type DecodedAttributeObservationRef = {
  authority: ClaimAuthority;
  observedAt: number;
  observerId: string;
  collectorId: string;
  envelopeId: string;
};

/** Encodes a stable URL-safe reference for one recorded attribute observation. */
export function encodeAttributeObservationRef(
  authority: ClaimAuthority,
  observedAt: number,
  observerId: string,
  collectorId: string,
  envelopeId: string,
): string {
  return encodeTaggedRef("ao_", [
    authority,
    observedAt,
    observerId,
    collectorId,
    envelopeId,
  ]);
}

/** Decodes and validates an attribute observation reference, returning undefined on malformed tokens. */
export function decodeAttributeObservationRef(
  ref: string,
): DecodedAttributeObservationRef | undefined {
  const parsed = decodeTaggedRef("ao_", ref);
  if (parsed === undefined || parsed.length !== 5) return undefined;
  const [authority, observedAt, observerId, collectorId, envelopeId] = parsed;
  const auth = claimAuthoritySchema.safeParse(authority);
  if (
    !auth.success ||
    typeof observedAt !== "number" ||
    !observedAtSchema.safeParse(observedAt).success ||
    typeof observerId !== "string" ||
    observerId.length === 0 ||
    typeof collectorId !== "string" ||
    collectorId.length === 0 ||
    typeof envelopeId !== "string" ||
    envelopeId.length === 0
  ) {
    return undefined;
  }
  if (
    encodeAttributeObservationRef(
      auth.data,
      observedAt,
      observerId,
      collectorId,
      envelopeId,
    ) !== ref
  )
    return undefined;
  return {
    authority: auth.data,
    observedAt,
    observerId,
    collectorId,
    envelopeId,
  };
}

export type DecodedAttributeRevisionRef = {
  authority: ClaimAuthority;
  firstMs: number;
};

/** Encodes a stable URL-safe reference for a standing attribute revision interval. */
export function encodeAttributeRevisionRef(
  authority: ClaimAuthority,
  firstMs: number,
): string {
  return encodeTaggedRef("ar_", [authority, firstMs]);
}

/** Decodes and validates an attribute revision reference, returning undefined on malformed tokens. */
export function decodeAttributeRevisionRef(
  ref: string,
): DecodedAttributeRevisionRef | undefined {
  const parsed = decodeTaggedRef("ar_", ref);
  if (parsed === undefined || parsed.length !== 2) return undefined;
  const [authority, firstMs] = parsed;
  const auth = claimAuthoritySchema.safeParse(authority);
  if (
    !auth.success ||
    typeof firstMs !== "number" ||
    !observedAtSchema.safeParse(firstMs).success
  ) {
    return undefined;
  }
  if (encodeAttributeRevisionRef(auth.data, firstMs) !== ref) return undefined;
  return { authority: auth.data, firstMs };
}

export type AttributeObservationCursor = {
  observedAt: number;
  observerId: string;
  collectorId: string;
  envelopeId: string;
  authority: ClaimAuthority;
};

/** Encodes a pagination cursor for attribute observations ordered by recency and provenance key. */
export function encodeAttributeObservationCursor(
  observedAt: number,
  observerId: string,
  collectorId: string,
  envelopeId: string,
  authority: ClaimAuthority,
): string {
  return encodeTaggedRef("aoc_", [
    observedAt,
    observerId,
    collectorId,
    envelopeId,
    authority,
  ]);
}

/** Decodes an attribute observation pagination cursor, returning undefined when malformed. */
export function decodeAttributeObservationCursor(
  cursor: string,
): AttributeObservationCursor | undefined {
  const parsed = decodeTaggedRef("aoc_", cursor);
  if (parsed === undefined || parsed.length !== 5) return undefined;
  const [observedAt, observerId, collectorId, envelopeId, authority] = parsed;
  const auth = claimAuthoritySchema.safeParse(authority);
  if (
    typeof observedAt !== "number" ||
    !observedAtSchema.safeParse(observedAt).success ||
    typeof observerId !== "string" ||
    observerId.length === 0 ||
    typeof collectorId !== "string" ||
    collectorId.length === 0 ||
    typeof envelopeId !== "string" ||
    envelopeId.length === 0 ||
    !auth.success
  ) {
    return undefined;
  }
  if (
    encodeAttributeObservationCursor(
      observedAt,
      observerId,
      collectorId,
      envelopeId,
      auth.data,
    ) !== cursor
  )
    return undefined;
  return {
    observedAt,
    observerId,
    collectorId,
    envelopeId,
    authority: auth.data,
  };
}

export type AttributeRevisionCursor = {
  firstMs: number;
  authority: ClaimAuthority;
};

/** Encodes a pagination cursor for attribute revisions ordered by `(firstMs DESC, authority DESC)`. */
export function encodeAttributeRevisionCursor(
  firstMs: number,
  authority: ClaimAuthority,
): string {
  return encodeTaggedRef("arc_", [firstMs, authority]);
}

/** Decodes an attribute revision pagination cursor, returning undefined when malformed. */
export function decodeAttributeRevisionCursor(
  cursor: string,
): AttributeRevisionCursor | undefined {
  const parsed = decodeTaggedRef("arc_", cursor);
  if (parsed === undefined || parsed.length !== 2) return undefined;
  const [firstMs, authority] = parsed;
  const auth = claimAuthoritySchema.safeParse(authority);
  if (
    typeof firstMs !== "number" ||
    !observedAtSchema.safeParse(firstMs).success ||
    !auth.success
  ) {
    return undefined;
  }
  if (encodeAttributeRevisionCursor(firstMs, auth.data) !== cursor)
    return undefined;
  return { firstMs, authority: auth.data };
}

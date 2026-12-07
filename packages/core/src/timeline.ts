import { z } from "zod";

import { alertTransitionEventSchema } from "./alerts.ts";
import {
  attributeRevisionSchema,
  claimAuthoritySchema,
  type ClaimAuthority,
} from "./attributes.ts";
import { transitionEventSchema } from "./checks.ts";
import { retirementEventSchema } from "./knowledge.ts";
import {
  disconnectionRecordSchema,
  disconnectionRecordSummarySchema,
  observedAtSchema,
  type DisconnectionRecord,
} from "./observation-envelope.ts";
import { decodeTaggedRef, encodeTaggedRef } from "./ref-encoding.ts";

const attributeEventSchema = z.object({
  kind: z.literal("attributeRevision"),
  observedAt: z.number(),
  nodeId: z.string(),
  key: z.string(),
  revision: attributeRevisionSchema,
});
export type AttributeTimelineEvent = z.infer<typeof attributeEventSchema>;

export const caseArchivedEventSchema = z.object({
  kind: z.literal("caseArchived"),
  observedAt: z.number(),
  caseId: z.string(),
  title: z.string(),
  verdict: z.string(),
  nodeIds: z.array(z.string()),
});

export const timelineEventKindSchema = z.enum([
  "disconnectionRecord",
  "attributeRevision",
  "transitionEvent",
  "nodeRetired",
  "caseArchived",
]);
export type TimelineEventKind = z.infer<typeof timelineEventKindSchema>;

export const timelineEventSchema = z.union([
  disconnectionRecordSchema,
  attributeEventSchema,
  transitionEventSchema,
  alertTransitionEventSchema,
  retirementEventSchema,
  caseArchivedEventSchema,
]);
export type TimelineEvent = z.infer<typeof timelineEventSchema>;

/** Full timeline event with its stable reference, returned by the single-event detail endpoint. */
export const timelineEventEntrySchema = z.union([
  disconnectionRecordSchema.safeExtend({ eventRef: z.string() }),
  attributeEventSchema.extend({ eventRef: z.string() }),
  transitionEventSchema.extend({ eventRef: z.string() }),
  alertTransitionEventSchema.extend({ eventRef: z.string() }),
  retirementEventSchema.extend({ eventRef: z.string() }),
  caseArchivedEventSchema.extend({ eventRef: z.string() }),
]);
export type TimelineEventEntry = z.infer<typeof timelineEventEntrySchema>;

/** Timeline collection item; disconnection records carry only summary metadata. */
export const timelineEventListItemSchema = z.union([
  disconnectionRecordSummarySchema,
  attributeEventSchema.extend({ eventRef: z.string() }),
  transitionEventSchema.extend({ eventRef: z.string() }),
  alertTransitionEventSchema.extend({ eventRef: z.string() }),
  retirementEventSchema.extend({ eventRef: z.string() }),
  caseArchivedEventSchema.extend({ eventRef: z.string() }),
]);
export type TimelineEventListItem = z.infer<typeof timelineEventListItemSchema>;

export const timelineCoverageGapSchema = z.object({
  from: z.number(),
  to: z.number(),
  reason: z.literal("retention"),
});
export type TimelineCoverageGap = z.infer<typeof timelineCoverageGapSchema>;

export const timelineCoverageSchema = z.object({
  status: z.enum(["available", "partial", "insufficient"]),
  retainedFrom: z.number(),
  gaps: z.array(timelineCoverageGapSchema),
});
export type TimelineCoverage = z.infer<typeof timelineCoverageSchema>;

export const timelineSurfaceSchema = z.object({
  at: z.number(),
  events: z.array(timelineEventListItemSchema),
  nextCursor: z.string().optional(),
  coverage: timelineCoverageSchema.optional(),
});
export type TimelineSurface = z.infer<typeof timelineSurfaceSchema>;

export const timelineEventDetailResponseSchema = z.object({
  at: z.number(),
  eventRef: z.string(),
  event: timelineEventEntrySchema,
});
export type TimelineEventDetailResponse = z.infer<
  typeof timelineEventDetailResponseSchema
>;

export type DecodedTimelineEventRef =
  | {
      kind: "transitionEvent";
      source: "alert" | "check";
      id: number;
      eventRef: string;
    }
  | {
      kind: "attributeRevision";
      nodeId: string;
      key: string;
      authority: ClaimAuthority;
      firstMs: number;
    }
  | {
      kind: "disconnectionRecord";
      observerId: string;
      startedAt: number;
      recoveredAt: number;
    }
  | { kind: "nodeRetired"; nodeId: string; retiredAt: number }
  | { kind: "caseArchived"; caseId: string; archivedAt: number };

const transitionEventRefPattern = /^transition-([1-9]\d*)$/u;
const alertTransitionEventRefPattern = /^alert-transition-([1-9]\d*)$/u;

/**
 * Encodes the stable reference for a disconnection record from the lightweight
 * fields shared by collection summaries and the full event.
 */
export function encodeDisconnectionRecordRef(
  record: Pick<DisconnectionRecord, "observerId" | "startedAt" | "recoveredAt">,
): string {
  return encodeTaggedRef("te_", [
    "disconnectionRecord",
    record.observerId,
    record.startedAt,
    record.recoveredAt,
  ]);
}

/** Encodes a stable URL-safe reference for any of the five timeline event kinds. */
export function encodeTimelineEventRef(event: TimelineEvent): string {
  switch (event.kind) {
    case "transitionEvent":
      return event.eventId;
    case "attributeRevision":
      return encodeTaggedRef("te_", [
        "attributeRevision",
        event.nodeId,
        event.key,
        event.revision.claimAuthority,
        event.revision.firstMs,
      ]);
    case "disconnectionRecord":
      return encodeDisconnectionRecordRef(event);
    case "nodeRetired":
      return encodeTaggedRef("te_", [
        "nodeRetired",
        event.nodeId,
        event.retiredAt,
      ]);
    case "caseArchived":
      return encodeTaggedRef("te_", [
        "caseArchived",
        event.caseId,
        event.observedAt,
      ]);
  }
}

function encodeDecodedTimelineRef(decoded: DecodedTimelineEventRef): string {
  switch (decoded.kind) {
    case "transitionEvent":
      return decoded.eventRef;
    case "attributeRevision":
      return encodeTaggedRef("te_", [
        "attributeRevision",
        decoded.nodeId,
        decoded.key,
        decoded.authority,
        decoded.firstMs,
      ]);
    case "disconnectionRecord":
      return encodeTaggedRef("te_", [
        "disconnectionRecord",
        decoded.observerId,
        decoded.startedAt,
        decoded.recoveredAt,
      ]);
    case "nodeRetired":
      return encodeTaggedRef("te_", [
        "nodeRetired",
        decoded.nodeId,
        decoded.retiredAt,
      ]);
    case "caseArchived":
      return encodeTaggedRef("te_", [
        "caseArchived",
        decoded.caseId,
        decoded.archivedAt,
      ]);
  }
}

/** Decodes and validates a timeline event reference, returning undefined on malformed tokens. */
export function decodeTimelineEventRef(
  ref: string,
): DecodedTimelineEventRef | undefined {
  const transitionMatch = transitionEventRefPattern.exec(ref);
  if (transitionMatch !== null) {
    const id = Number(transitionMatch[1]);
    return Number.isSafeInteger(id) && id > 0
      ? { kind: "transitionEvent", source: "check", id, eventRef: ref }
      : undefined;
  }
  const alertTransitionMatch = alertTransitionEventRefPattern.exec(ref);
  if (alertTransitionMatch !== null) {
    const id = Number(alertTransitionMatch[1]);
    return Number.isSafeInteger(id) && id > 0
      ? { kind: "transitionEvent", source: "alert", id, eventRef: ref }
      : undefined;
  }
  const parsed = decodeTaggedRef("te_", ref);
  if (parsed === undefined || parsed.length < 3) return undefined;
  let decoded: DecodedTimelineEventRef | undefined;
  const kind = parsed[0];
  if (kind === "attributeRevision" && parsed.length === 5) {
    const [, nodeId, key, authority, firstMs] = parsed;
    const auth = claimAuthoritySchema.safeParse(authority);
    if (
      typeof nodeId === "string" &&
      nodeId.length > 0 &&
      typeof key === "string" &&
      key.length > 0 &&
      auth.success &&
      typeof firstMs === "number" &&
      observedAtSchema.safeParse(firstMs).success
    ) {
      decoded = {
        kind: "attributeRevision",
        nodeId,
        key,
        authority: auth.data,
        firstMs,
      };
    }
  } else if (kind === "disconnectionRecord" && parsed.length === 4) {
    const [, observerId, startedAt, recoveredAt] = parsed;
    if (
      typeof observerId === "string" &&
      observerId.length > 0 &&
      typeof startedAt === "number" &&
      observedAtSchema.safeParse(startedAt).success &&
      typeof recoveredAt === "number" &&
      observedAtSchema.safeParse(recoveredAt).success &&
      startedAt <= recoveredAt
    ) {
      decoded = {
        kind: "disconnectionRecord",
        observerId,
        startedAt,
        recoveredAt,
      };
    }
  } else if (kind === "nodeRetired" && parsed.length === 3) {
    const [, nodeId, retiredAt] = parsed;
    if (
      typeof nodeId === "string" &&
      nodeId.length > 0 &&
      typeof retiredAt === "number" &&
      observedAtSchema.safeParse(retiredAt).success
    ) {
      decoded = { kind: "nodeRetired", nodeId, retiredAt };
    }
  } else if (kind === "caseArchived" && parsed.length === 3) {
    const [, caseId, archivedAt] = parsed;
    if (
      typeof caseId === "string" &&
      caseId.length > 0 &&
      typeof archivedAt === "number" &&
      observedAtSchema.safeParse(archivedAt).success
    ) {
      decoded = { kind: "caseArchived", caseId, archivedAt };
    }
  }
  if (decoded === undefined || encodeDecodedTimelineRef(decoded) !== ref)
    return undefined;
  return decoded;
}

export type TimelineCursor = {
  observedAt: number;
  eventRef: string;
};

/** Encodes a stable pagination cursor for timeline events ordered by `(observedAt DESC, eventRef DESC)`. */
export function encodeTimelineCursor(
  observedAt: number,
  eventRef: string,
): string {
  return encodeTaggedRef("tc_", [observedAt, eventRef]);
}

/** Decodes a timeline pagination cursor, returning undefined when malformed. */
export function decodeTimelineCursor(
  cursor: string,
): TimelineCursor | undefined {
  const parsed = decodeTaggedRef("tc_", cursor);
  if (parsed === undefined || parsed.length !== 2) return undefined;
  const [observedAt, eventRef] = parsed;
  if (
    typeof observedAt !== "number" ||
    !observedAtSchema.safeParse(observedAt).success ||
    typeof eventRef !== "string" ||
    decodeTimelineEventRef(eventRef) === undefined
  ) {
    return undefined;
  }
  if (encodeTimelineCursor(observedAt, eventRef) !== cursor) return undefined;
  return { observedAt, eventRef };
}

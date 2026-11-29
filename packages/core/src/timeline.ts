import { z } from "zod";

import { disconnectionReportSchema } from "./observation-envelope.ts";
import { attributeRevisionSchema } from "./surfaces.ts";

const disconnectionEventSchema = disconnectionReportSchema.safeExtend({
  kind: z.literal("disconnectionRecord"),
  observedAt: z.number(),
  observerId: z.string(),
  nodeId: z.string().optional(),
});
export type DisconnectionRecord = z.infer<typeof disconnectionEventSchema>;

const attributeEventSchema = z.object({
  kind: z.literal("attributeRevision"),
  observedAt: z.number(),
  nodeId: z.string(),
  key: z.string(),
  revision: attributeRevisionSchema,
});
export type AttributeTimelineEvent = z.infer<typeof attributeEventSchema>;

export const timelineEventSchema = z.discriminatedUnion("kind", [
  disconnectionEventSchema,
  attributeEventSchema,
]);
export type TimelineEvent = z.infer<typeof timelineEventSchema>;

export const timelineSurfaceSchema = z.object({
  at: z.number(),
  events: z.array(timelineEventSchema),
});

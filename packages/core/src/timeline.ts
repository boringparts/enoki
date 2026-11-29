import { z } from "zod";

import { transitionEventSchema } from "./checks.ts";
import { retirementEventSchema } from "./knowledge.ts";
import { disconnectionRecordSchema } from "./observation-envelope.ts";
import { attributeRevisionSchema } from "./surfaces.ts";

const attributeEventSchema = z.object({
  kind: z.literal("attributeRevision"),
  observedAt: z.number(),
  nodeId: z.string(),
  key: z.string(),
  revision: attributeRevisionSchema,
});
export type AttributeTimelineEvent = z.infer<typeof attributeEventSchema>;

export const timelineEventSchema = z.discriminatedUnion("kind", [
  disconnectionRecordSchema,
  attributeEventSchema,
  transitionEventSchema,
  retirementEventSchema,
  z.object({
    kind: z.literal("caseArchived"),
    observedAt: z.number(),
    caseId: z.string(),
    title: z.string(),
    verdict: z.string(),
    nodeIds: z.array(z.string()),
  }),
]);
export type TimelineEvent = z.infer<typeof timelineEventSchema>;

export const timelineSurfaceSchema = z.object({
  at: z.number(),
  events: z.array(timelineEventSchema),
});

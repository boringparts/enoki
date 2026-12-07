import { z } from "zod";

import { unitFormatSchema } from "./lenses.ts";
import { programmaticReadingSchema } from "./probes.ts";

function singleLineNonBlank(field: string) {
  return z
    .string()
    .refine((value) => !/[\r\n]/u.test(value) && value.trim().length > 0, {
      message: `${field} must be a non-blank single line.`,
    })
    .trim();
}

export const alertPathSchema = z
  .string()
  .regex(/^alerts\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.ts$/u);

export const alertScopeSchema = z.enum(["node", "global"]);
export type AlertScope = z.infer<typeof alertScopeSchema>;

export const alertStateSchema = z.enum([
  "not_applicable",
  "ok",
  "warning",
  "critical",
  "unknown",
]);
export type AlertState = z.infer<typeof alertStateSchema>;

export const alertSeveritySchema = z.enum(["warning", "critical"]);
export type AlertSeverity = z.infer<typeof alertSeveritySchema>;

export const alertKindSchema = z.enum(["custom", "builtin"]);
export type AlertKind = z.infer<typeof alertKindSchema>;

export const alertTransitionCauseSchema = z.enum([
  "realityChange",
  "standardChange",
  "both",
]);
export type AlertTransitionCause = z.infer<typeof alertTransitionCauseSchema>;

export const builtinAlertIdSchema = z.enum([
  "builtin:node-offline",
  "builtin:topology-conflict",
  "builtin:collector-error",
  "builtin:rule-failed",
]);
export type BuiltinAlertId = z.infer<typeof builtinAlertIdSchema>;

export const alertVerdictSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("not_applicable") }),
  z.strictObject({ state: z.literal("ok") }),
  z.strictObject({
    state: z.literal("warning"),
    reading: programmaticReadingSchema.optional(),
  }),
  z.strictObject({
    state: z.literal("critical"),
    reading: programmaticReadingSchema.optional(),
  }),
  z.strictObject({ state: z.literal("unknown") }),
]);
export type AlertVerdict = z.infer<typeof alertVerdictSchema>;

export const alertHeaderSchema = z
  .strictObject({
    scope: alertScopeSchema,
    title: singleLineNonBlank("Alert title"),
    description: singleLineNonBlank("Alert description").optional(),
    debounce: z.number().int().positive().optional(),
    ttlSeconds: z
      .number()
      .int()
      .positive()
      .max(Math.floor(Number.MAX_SAFE_INTEGER / 1000))
      .optional(),
    subject: z.string().trim().min(1).optional(),
  })
  .superRefine((header, ctx) => {
    if (header.scope === "node" && header.subject !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["subject"],
        message: 'Node-scoped alerts cannot define a static "subject".',
      });
    }
  });
export type AlertHeader = z.infer<typeof alertHeaderSchema>;

export type BuiltinAlertMetadata = {
  readonly alertKey: BuiltinAlertId;
  readonly alertId: BuiltinAlertId;
  readonly scope: AlertScope;
  readonly title: string;
  readonly description: string;
};

/** Static descriptors for all four platform builtin anomalies, exposed identically on API and inspector surfaces. */
export const BUILTIN_ALERTS: readonly BuiltinAlertMetadata[] = Object.freeze([
  {
    alertKey: "builtin:node-offline",
    alertId: "builtin:node-offline",
    scope: "node",
    title: "节点失联",
    description: "常驻运行（alwaysOn）的受管节点自证租约超期转为 offline。",
  },
  {
    alertKey: "builtin:topology-conflict",
    alertId: "builtin:topology-conflict",
    scope: "node",
    title: "拓扑冲突",
    description: "节点存在未解决的地址、身份锚点或宿生父子拓扑冲突。",
  },
  {
    alertKey: "builtin:collector-error",
    alertId: "builtin:collector-error",
    scope: "node",
    title: "采集器报错",
    description: "一个或多个边缘采集器上报了运行错误。",
  },
  {
    alertKey: "builtin:rule-failed",
    alertId: "builtin:rule-failed",
    scope: "global",
    title: "规则求值崩溃",
    description: "归属在线节点或全局的规则脚本在求值时抛出异常或触发步数熔断。",
  },
]);

export const BUILTIN_ALERTS_BY_ID: ReadonlyMap<string, BuiltinAlertMetadata> =
  new Map(BUILTIN_ALERTS.map((entry) => [entry.alertId, entry]));

/** Returns `id` for `alerts/<id>.ts`, or passes builtin alert IDs through unchanged. */
export function alertIdFromKey(alertKey: string): string {
  return alertKey.startsWith("alerts/") && alertKey.endsWith(".ts")
    ? alertKey.slice("alerts/".length, -".ts".length)
    : alertKey;
}

/** Resolves an API `:alertId` parameter to its stored rule/builtin `alertKey`. */
export function alertKeyFromId(alertId: string): string {
  return BUILTIN_ALERTS_BY_ID.has(alertId) ? alertId : `alerts/${alertId}.ts`;
}

export const activeAlertSchema = z.object({
  alertKey: z.string(),
  alertId: z.string(),
  kind: alertKindSchema,
  scope: alertScopeSchema,
  title: z.string(),
  description: z.string().optional(),
  revisionId: z.number().int().nonnegative(),
  activatedAt: z.number().optional(),
  severity: alertSeveritySchema,
  subjectNodeId: z.string().optional(),
  subjectTitle: z.string().optional(),
  reading: programmaticReadingSchema.optional(),
  activeSince: z.number(),
  lastEvaluatedAt: z.number(),
});
export type ActiveAlert = z.infer<typeof activeAlertSchema>;

export const activeAlertsResponseSchema = z.object({
  at: z.number(),
  alerts: z.array(activeAlertSchema),
});
export type ActiveAlertsResponse = z.infer<typeof activeAlertsResponseSchema>;

export const alertRevisionEntrySchema = z.object({
  revisionId: z.number(),
  activatedAt: z.number(),
  endedAt: z.number().optional(),
  source: z.string(),
});
export type AlertRevisionEntry = z.infer<typeof alertRevisionEntrySchema>;

export const alertDefinitionResponseSchema = z.discriminatedUnion("status", [
  z.object({
    at: z.number(),
    alertKey: z.string(),
    alertId: z.string(),
    kind: z.literal("builtin"),
    status: z.literal("builtin"),
    scope: alertScopeSchema,
    title: z.string(),
    description: z.string(),
  }),
  z.object({
    at: z.number(),
    alertKey: z.string(),
    alertId: z.string(),
    kind: z.literal("custom"),
    status: z.literal("active"),
    revisionId: z.number(),
    activatedAt: z.number(),
    endedAt: z.number().optional(),
    header: alertHeaderSchema,
    subjectNodeId: z.string().optional(),
    source: z.string(),
    revisions: z.array(alertRevisionEntrySchema),
  }),
  z.object({
    at: z.number(),
    alertKey: z.string(),
    alertId: z.string(),
    kind: z.literal("custom"),
    status: z.literal("inactive"),
    firstActivatedAt: z.number(),
    latestEndedAt: z.number().optional(),
    revisions: z.array(alertRevisionEntrySchema),
  }),
]);
export type AlertDefinitionResponse = z.infer<
  typeof alertDefinitionResponseSchema
>;

export const alertRevisionResponseSchema = z.object({
  alertKey: z.string(),
  alertId: z.string(),
  revisionId: z.number(),
  activatedAt: z.number(),
  endedAt: z.number().optional(),
  header: alertHeaderSchema,
  source: z.string(),
  previousRevisionId: z.number().optional(),
  previousSource: z.string().optional(),
});
export type AlertRevisionResponse = z.infer<typeof alertRevisionResponseSchema>;

export const alertTransitionEventSchema = z.object({
  kind: z.literal("transitionEvent"),
  eventId: z.string().regex(/^alert-transition-([1-9]\d*)$/u),
  observedAt: z.number(),
  alertKey: z.string(),
  alertId: z.string(),
  alertKind: alertKindSchema,
  scope: alertScopeSchema,
  title: z.string(),
  subjectNodeId: z.string().optional(),
  previousRevisionId: z.number().int().nonnegative(),
  revisionId: z.number().int().nonnegative(),
  fromState: alertStateSchema,
  toState: alertStateSchema,
  cause: alertTransitionCauseSchema,
  reading: programmaticReadingSchema.optional(),
  activeSince: z.number().optional(),
  suppressedReason: z.string().optional(),
});
export type AlertTransitionEvent = z.infer<typeof alertTransitionEventSchema>;

const alertPreviewNodeSchema = z.object({
  nodeId: z.string(),
  title: z.string(),
  verdict: alertVerdictSchema,
});

export const alertPreviewSchema = z.discriminatedUnion("scope", [
  z.object({
    scope: z.literal("node"),
    description: singleLineNonBlank("Alert description").optional(),
    nodes: z.array(alertPreviewNodeSchema),
  }),
  z.object({
    scope: z.literal("global"),
    description: singleLineNonBlank("Alert description").optional(),
    subjectNodeId: z.string().optional(),
    verdict: alertVerdictSchema,
  }),
]);
export type AlertPreview = z.infer<typeof alertPreviewSchema>;

/** Validates static unit format objects passed into alert headers/verdicts via `unitFormatSchema`. */
export const alertReadingUnitSchema = unitFormatSchema;

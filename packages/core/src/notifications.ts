import { z } from "zod";

import {
  alertKindSchema,
  alertScopeSchema,
  alertSeveritySchema,
  alertStateSchema,
  alertTransitionCauseSchema,
} from "./alerts.ts";
import { programmaticReadingSchema } from "./probes.ts";

/** Workspace file path for the optional single-file notification policy. */
export const notificationPolicyPath = "notifications.ts" as const;

/** Safe identifier for a named notification sink (1..64 lowercase letters, digits, hyphens). */
export const notificationSinkNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,63}$/u);
export type NotificationSinkName = z.infer<typeof notificationSinkNameSchema>;

const noControlBreak = (field: string) =>
  z.string().refine((value) => !/[\r\n\0]/u.test(value), {
    message: `${field} must not contain CR, LF, or NUL characters.`,
  });

const singleLineNonBlank = (field: string) =>
  noControlBreak(field)
    .refine((value) => value.trim().length > 0, {
      message: `${field} must not be blank.`,
    })
    .trim();

const singleLineNoWhitespace = (field: string) =>
  singleLineNonBlank(field).refine((value) => !/\s/u.test(value), {
    message: `${field} must not contain whitespace.`,
  });

/**
 * Extracts the bare `local@domain` email address from either `local@domain` or
 * `Display Name <local@domain>`, returning `undefined` for malformed inputs.
 */
export function extractMailboxAddress(raw: string): string | undefined {
  if (/[\r\n\0]/u.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  let candidate: string;
  if (trimmed.includes("<") || trimmed.includes(">")) {
    const match = /^([^<>]*?)<([^\s<>@]+@[^\s<>@]+)>$/u.exec(trimmed);
    if (match === null) return undefined;
    candidate = match[2]!;
  } else {
    if (/\s/u.test(trimmed)) return undefined;
    candidate = trimmed;
  }
  const atIndex = candidate.indexOf("@");
  if (atIndex <= 0 || atIndex !== candidate.lastIndexOf("@")) {
    return undefined;
  }
  const local = candidate.slice(0, atIndex);
  const domain = candidate.slice(atIndex + 1);
  if (
    local.length === 0 ||
    domain.length === 0 ||
    domain.startsWith(".") ||
    domain.endsWith(".") ||
    domain.includes("..")
  ) {
    return undefined;
  }
  return candidate;
}

const mailboxSchema = singleLineNonBlank("SMTP mailbox address").refine(
  (value) => extractMailboxAddress(value) !== undefined,
  { message: "Expected a valid email address or 'Name <email@domain>'." },
);

export const smtpSecuritySchema = z.enum(["tls", "starttls", "none"]);
export type SmtpSecurity = z.infer<typeof smtpSecuritySchema>;

export const smtpAuthSchema = z.strictObject({
  username: singleLineNonBlank("SMTP auth username"),
  password: noControlBreak("SMTP auth password").refine(
    (value) => value.length > 0,
    { message: "SMTP auth password must not be empty." },
  ),
});
export type SmtpAuth = z.infer<typeof smtpAuthSchema>;

const ipv4LoopbackPattern =
  /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;

/**
 * Unwraps bracketed IPv6 host literals (e.g. `[::1]` -> `::1`) and returns
 * `undefined` for malformed bracketed forms such as `[localhost]` or `[127.0.0.1]`.
 */
export function normalizeSmtpHost(host: string): string | undefined {
  const trimmed = host.trim();
  if (trimmed.length === 0 || /\s|[\r\n\0]/u.test(trimmed)) return undefined;
  if (trimmed.startsWith("[") || trimmed.endsWith("]")) {
    if (!(trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      return undefined;
    }
    const inner = trimmed.slice(1, -1);
    // Brackets are valid only for IPv6 literals containing colons (never hostnames or IPv4).
    if (inner.split(":").length < 3 || !/^[0-9a-f:.]+$/iu.test(inner)) {
      return undefined;
    }
    return inner;
  }
  return trimmed;
}

/** Returns whether an SMTP host targets a local loopback endpoint where plaintext delivery is permitted. */
export function isLoopbackSmtpHost(host: string): boolean {
  const normalized = normalizeSmtpHost(host)?.toLowerCase();
  if (normalized === undefined) return false;
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "::1" ||
    normalized === "0:0:0:0:0:0:0:1"
  ) {
    return true;
  }
  if (ipv4LoopbackPattern.test(normalized)) {
    return true;
  }
  if (normalized.startsWith("::ffff:")) {
    return ipv4LoopbackPattern.test(normalized.slice("::ffff:".length));
  }
  return false;
}

export const smtpSinkConfigSchema = z
  .strictObject({
    kind: z.literal("smtp"),
    host: singleLineNoWhitespace("SMTP host"),
    port: z.number().int().min(1).max(65535),
    security: smtpSecuritySchema,
    auth: smtpAuthSchema.optional(),
    from: mailboxSchema,
    to: z.array(mailboxSchema).min(1),
    rejectUnauthorized: z.boolean().optional(),
  })
  .superRefine((config, ctx) => {
    if (normalizeSmtpHost(config.host) === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["host"],
        message:
          "SMTP host must be a valid hostname, IP address, or bracketed IPv6 literal.",
      });
      return;
    }
    if (config.security === "none" && !isLoopbackSmtpHost(config.host)) {
      ctx.addIssue({
        code: "custom",
        path: ["security"],
        message:
          'SMTP security "none" is permitted only for loopback hosts (localhost, 127.0.0.0/8, ::1).',
      });
    }
  });
export type SmtpSinkConfig = z.infer<typeof smtpSinkConfigSchema>;

const httpHeaderNameSchema = z
  .string()
  .regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u, "Invalid HTTP header name.")
  .refine(
    (name) =>
      name.toLowerCase() !== "content-length" && name.toLowerCase() !== "host",
    { message: "Header name cannot override transport framing headers." },
  );

const httpHeaderValueSchema = noControlBreak("HTTP header value");

const nonEmptySecretString = (field: string) =>
  noControlBreak(field).refine((value) => value.trim().length > 0, {
    message: `${field} must not be blank.`,
  });

export const webhookSinkConfigSchema = z.strictObject({
  kind: z.literal("webhook"),
  url: z
    .url({ protocol: /^https?$/u })
    .refine((value) => !/[\r\n\0]/u.test(value), {
      message: "Webhook URL must not contain CR, LF, or NUL characters.",
    }),
  headers: z.record(httpHeaderNameSchema, httpHeaderValueSchema).optional(),
  bearerToken: nonEmptySecretString("Webhook bearerToken").optional(),
  secret: nonEmptySecretString("Webhook secret").optional(),
});
export type WebhookSinkConfig = z.infer<typeof webhookSinkConfigSchema>;

export const notificationSinkConfigSchema = z.discriminatedUnion("kind", [
  smtpSinkConfigSchema,
  webhookSinkConfigSchema,
]);
export type NotificationSinkConfig = z.infer<
  typeof notificationSinkConfigSchema
>;

export const smtpSinkSummarySchema = z.object({
  name: notificationSinkNameSchema,
  kind: z.literal("smtp"),
  target: z.string(),
  host: z.string(),
  port: z.number().int().min(1).max(65535),
  security: smtpSecuritySchema,
  from: z.string(),
  to: z.array(z.string()),
  recipientCount: z.number().int().positive(),
  hasAuth: z.boolean(),
  rejectUnauthorized: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type SmtpSinkSummary = z.infer<typeof smtpSinkSummarySchema>;

export const webhookSinkSummarySchema = z.object({
  name: notificationSinkNameSchema,
  kind: z.literal("webhook"),
  target: z.string(),
  hasHeaders: z.boolean(),
  hasBearerToken: z.boolean(),
  hasSecret: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type WebhookSinkSummary = z.infer<typeof webhookSinkSummarySchema>;

export const notificationSinkSummarySchema = z.discriminatedUnion("kind", [
  smtpSinkSummarySchema,
  webhookSinkSummarySchema,
]);
export type NotificationSinkSummary = z.infer<
  typeof notificationSinkSummarySchema
>;

export const notificationSinkListResponseSchema = z.object({
  sinks: z.array(notificationSinkSummarySchema),
});
export type NotificationSinkListResponse = z.infer<
  typeof notificationSinkListResponseSchema
>;

export const notificationSinkTestResponseSchema = z.object({
  ok: z.literal(true),
  sink: notificationSinkSummarySchema,
  sentAt: z.number(),
});
export type NotificationSinkTestResponse = z.infer<
  typeof notificationSinkTestResponseSchema
>;

type MinimalUrl = { readonly protocol: string; readonly host: string };

function redactWebhookTarget(url: string): string {
  const urlConstructor = (
    globalThis as unknown as {
      readonly URL?: new (input: string) => MinimalUrl;
    }
  ).URL;
  if (urlConstructor !== undefined) {
    const parsed = new urlConstructor(url);
    return `${parsed.protocol}//${parsed.host}`;
  }
  const match = /^(https?:)\/\/([^/?#]+)/iu.exec(url);
  if (match === null) return "redacted";
  const authority = match[2]!;
  const atIndex = authority.lastIndexOf("@");
  const host = atIndex >= 0 ? authority.slice(atIndex + 1) : authority;
  return `${match[1]!.toLowerCase()}//${host}`;
}

/**
 * Strips all sensitive credentials, tokens, custom headers, URL credentials,
 * paths, and query parameters from a stored sink configuration.
 */
export function redactNotificationSink(record: {
  readonly name: NotificationSinkName;
  readonly config: NotificationSinkConfig;
  readonly createdAt: number;
  readonly updatedAt: number;
}): NotificationSinkSummary {
  const { name, config, createdAt, updatedAt } = record;
  if (config.kind === "smtp") {
    return {
      name,
      kind: "smtp",
      target: `${config.host}:${config.port}`,
      host: config.host,
      port: config.port,
      security: config.security,
      from: config.from,
      to: [...config.to],
      recipientCount: config.to.length,
      hasAuth: config.auth !== undefined,
      rejectUnauthorized: config.rejectUnauthorized ?? true,
      createdAt,
      updatedAt,
    };
  }
  return {
    name,
    kind: "webhook",
    target: redactWebhookTarget(config.url),
    hasHeaders:
      config.headers !== undefined && Object.keys(config.headers).length > 0,
    hasBearerToken: config.bearerToken !== undefined,
    hasSecret: config.secret !== undefined,
    createdAt,
    updatedAt,
  };
}

export const notificationActionSchema = z.enum([
  "open",
  "escalate",
  "deescalate",
  "repeat",
  "recover",
]);
export type NotificationAction = z.infer<typeof notificationActionSchema>;

export const notificationPolicyDecisionSchema = z.union([
  z.strictObject({
    kind: z.literal("route"),
    sinks: z.array(notificationSinkNameSchema),
    repeatMinutes: z.number().finite().positive().optional(),
  }),
  z.strictObject({
    kind: z.literal("suppress"),
    reason: singleLineNonBlank("Suppression reason"),
  }),
]);
export type NotificationPolicyDecision = z.infer<
  typeof notificationPolicyDecisionSchema
>;

export const notificationPolicyPreviewSchema = z.object({
  decision: notificationPolicyDecisionSchema,
});
export type NotificationPolicyPreview = z.infer<
  typeof notificationPolicyPreviewSchema
>;

export const notificationWebhookPayloadSchema = z.object({
  kind: z.literal("alertNotification"),
  action: notificationActionSchema,
  transitionId: z.string(),
  observedAt: z.number(),
  alertKey: z.string(),
  alertId: z.string(),
  alertKind: alertKindSchema,
  scope: alertScopeSchema,
  title: z.string(),
  severity: alertSeveritySchema,
  fromState: alertStateSchema,
  toState: alertStateSchema,
  cause: alertTransitionCauseSchema,
  subjectNodeId: z.string().optional(),
  subjectTitle: z.string().optional(),
  reading: programmaticReadingSchema.optional(),
  formattedReading: z.string().optional(),
  activeSince: z.number().optional(),
  durationMs: z.number().nonnegative().optional(),
  threadId: z.string().optional(),
});
export type NotificationWebhookPayload = z.infer<
  typeof notificationWebhookPayloadSchema
>;

export const notificationTestWebhookPayloadSchema = z.object({
  kind: z.literal("sinkTest"),
  sinkName: notificationSinkNameSchema,
  sentAt: z.number(),
});
export type NotificationTestWebhookPayload = z.infer<
  typeof notificationTestWebhookPayloadSchema
>;

import { z } from "zod";

/** Operation families reported by the center's internal telemetry sink. */
export const telemetryCategorySchema = z.enum([
  "rule",
  "ingest",
  "catchup",
  "snapshot",
  "outbox",
  "delivery",
  "request",
  "system",
]);
export type TelemetryCategory = z.infer<typeof telemetryCategorySchema>;

/** Rule families share one telemetry shape so `enoki diag` can rank them together. */
export const telemetryRuleKindSchema = z.enum([
  "check",
  "lens",
  "alert",
  "probe",
  "policy",
]);
export type TelemetryRuleKind = z.infer<typeof telemetryRuleKindSchema>;

export const telemetryStatsSchema = z.object({
  last: z.number().nonnegative(),
  p95: z.number().nonnegative(),
  max: z.number().nonnegative(),
  total: z.number().nonnegative(),
});
export type TelemetryStats = z.infer<typeof telemetryStatsSchema>;

export const telemetryEntryStatsSchema = z.object({
  calls: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  durationMs: telemetryStatsSchema,
  steps: telemetryStatsSchema,
  dbReads: z.number().int().nonnegative(),
});
export type TelemetryEntryStats = z.infer<typeof telemetryEntryStatsSchema>;

/**
 * One bounded telemetry aggregate. `key` is stable for a logical operation:
 * rule entries use `${ruleKind}:${ruleId}`, while ingest, queues and outboxes
 * use a single operation name.
 */
export const diagnosticsEntrySchema = z.object({
  category: telemetryCategorySchema,
  key: z.string().min(1),
  ruleKind: telemetryRuleKindSchema.optional(),
  ruleId: z.string().optional(),
  nodeId: z.string().optional(),
  stats: telemetryEntryStatsSchema,
  /** Last observed watermarks such as queue depth, bytes or oldest timestamp. */
  gauges: z.record(z.string(), z.number()),
  /** Monotonic event counters such as snapshot hits, misses or delivery failures. */
  counters: z.record(z.string(), z.number()),
});
export type DiagnosticsEntry = z.infer<typeof diagnosticsEntrySchema>;

/**
 * Full self-observation snapshot returned by `GET /api/diagnostics`.
 *
 * Entries are sorted by measured cost (max duration, then p95, then total) so
 * the slowest operation surfaces first without any configured threshold.
 */
export const diagnosticsSnapshotSchema = z.object({
  generatedAt: z.number(),
  entries: z.array(diagnosticsEntrySchema),
});
export type DiagnosticsSnapshot = z.infer<typeof diagnosticsSnapshotSchema>;

import { z } from "zod";

/**
 * Cross-layer data that a compiled rule reads from host-prepared snapshots.
 *
 * The compiler records these flags so the host can evaluate and freeze every
 * dependency before entering the rule sandbox. A host callback must never start
 * another sandbox to answer a read.
 */
export const ruleDependencySchema = z.object({
  /** The rule reads configured probe results. */
  probes: z.boolean(),
  /** The rule reads active alert projections. */
  alerts: z.boolean(),
  /** The rule reads the five-state node indicator. */
  nodeIndicator: z.boolean(),
});
export type RuleDependencies = z.infer<typeof ruleDependencySchema>;

export const noRuleDependencies: RuleDependencies = Object.freeze({
  probes: false,
  alerts: false,
  nodeIndicator: false,
});

/** Measured sandbox work reported for a push preview entry. */
export const previewMeasurementSchema = z.object({
  /** Instrumented loop and function-entry steps consumed by the rule sandbox. */
  steps: z.number().int().nonnegative(),
  /** Wall-clock sandbox duration in milliseconds, excluding compilation and caching. */
  durationMs: z.number().nonnegative(),
});
export type PreviewMeasurement = z.infer<typeof previewMeasurementSchema>;

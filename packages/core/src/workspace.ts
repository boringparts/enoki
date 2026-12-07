import { z } from "zod";

import { alertPreviewSchema } from "./alerts.ts";
import { lensPreviewSchema } from "./lenses.ts";
import { notificationPolicyPreviewSchema } from "./notifications.ts";
import { observedAtSchema } from "./observation-envelope.ts";
import { probeVerdictSchema } from "./probes.ts";
import { previewMeasurementSchema } from "./rules.ts";

export const rulePathSchema = z
  .string()
  .regex(
    /^(?:(alerts|probes|lenses)\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.ts|notifications\.ts)$/u,
  );
export const ruleSourcesSchema = z.record(rulePathSchema, z.string());
export const ruleDiagnosticSchema = z.object({
  path: rulePathSchema.optional(),
  code: z.number().optional(),
  line: z.number().optional(),
  column: z.number().optional(),
  message: z.string(),
});
export type RuleDiagnostic = z.infer<typeof ruleDiagnosticSchema>;

export const workspaceStateSchema = z.strictObject({
  version: z.literal(1),
  hashes: z.record(rulePathSchema, z.string().regex(/^[a-f0-9]{64}$/u)),
});
export type WorkspaceState = z.infer<typeof workspaceStateSchema>;

export const workspacePullSchema = z.object({
  files: ruleSourcesSchema,
  state: workspaceStateSchema,
  sdk: z.string(),
  tsconfig: z.string(),
});

export const workspacePushSchema = z.strictObject({
  state: workspaceStateSchema,
  files: ruleSourcesSchema,
  dryRun: z.boolean().optional(),
  ignoreWarnings: z.boolean().optional(),
  at: z.iso.datetime({ offset: true }).optional(),
});
export type WorkspacePush = z.infer<typeof workspacePushSchema>;

export const workspacePushResultSchema = z.object({
  state: workspaceStateSchema,
  at: observedAtSchema,
  changes: z.array(
    z.union([
      z.object({
        path: rulePathSchema.regex(/^alerts\//u),
        before: alertPreviewSchema.nullable(),
        after: alertPreviewSchema.nullable(),
        measurement: previewMeasurementSchema,
      }),
      z.object({
        path: rulePathSchema.regex(/^probes\//u),
        before: probeVerdictSchema.nullable(),
        after: probeVerdictSchema.nullable(),
        measurement: previewMeasurementSchema,
      }),
      z.object({
        path: rulePathSchema.regex(/^lenses\//u),
        before: lensPreviewSchema.nullable(),
        after: lensPreviewSchema.nullable(),
        measurement: previewMeasurementSchema,
      }),
      z.object({
        path: z.literal("notifications.ts"),
        before: notificationPolicyPreviewSchema.nullable(),
        after: notificationPolicyPreviewSchema.nullable(),
        measurement: previewMeasurementSchema,
      }),
    ]),
  ),
  /** Warnings for the whole merged workspace, including unchanged files. */
  warnings: z.array(ruleDiagnosticSchema),
  /** Whether files added or content-modified by this push produced a warning. */
  changedWarnings: z.boolean(),
});
export type WorkspacePushResult = z.infer<typeof workspacePushResultSchema>;

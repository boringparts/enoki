import { resolve } from "node:path";

import {
  text,
  type ContractSchema,
  type ContractSchemaOutput,
  type DefineCli,
  type OutputExecutionFactory,
} from "@boringparts/cli-contract";
import {
  notificationPolicyPath,
  ruleDiagnosticSchema,
  workspacePullSchema,
  workspacePushResultSchema,
  type AlertPreview,
  type AlertVerdict,
  type LensPreview,
  type NotificationPolicyPreview,
  type ProbeVerdict,
  type RuleDiagnostic,
  type WorkspacePushResult,
} from "@enoki/core";
import { z } from "zod";

import { centerErrorMessages, type CenterErrorCode } from "./center.ts";
import type { CliDependencies } from "./edge.ts";
import { formatLensOutcome, formatReading } from "./format.ts";
import { workspaceFiles } from "./workspace-files.ts";

const dir = {
  kind: "positional",
  placeholder: "dir",
  description: "Rule workspace directory (default: current directory)",
} as const;
const structured = { description: "Machine-readable JSON" };
const failureMessages = {
  ...centerErrorMessages,
  workspace_io: "Could not read or write the workspace directory.",
  workspace_missing: "Run enoki pull before pushing this directory.",
  local_changes: "Resolve the local edits before pulling these center changes.",
};
type ErrorCode = keyof typeof failureMessages;

const failures = {
  workspaceError: {
    description: "The workspace could not be synchronized",
    exitCode: 1,
    schema: z.object({
      code: z.enum(Object.keys(failureMessages) as ErrorCode[]),
      diagnostics: z.array(ruleDiagnosticSchema).optional(),
    }),
  },
};
function diagnosticText({
  path,
  line,
  column,
  message,
}: RuleDiagnostic): string {
  return path === undefined
    ? message
    : `${path}${line === undefined ? "" : `:${line}:${column ?? 1}`}  ${message}`;
}
function renderFailure({
  code,
  diagnostics,
}: {
  code: ErrorCode;
  diagnostics?: RuleDiagnostic[] | undefined;
}) {
  return text.lines([
    failureMessages[code],
    ...(diagnostics ?? []).map(diagnosticText),
  ]);
}
function centerFailure(error: {
  code: CenterErrorCode;
  diagnostics?: RuleDiagnostic[];
}) {
  return { code: error.code, diagnostics: error.diagnostics };
}

function lensPreviewLines(
  side: string,
  preview: LensPreview | null,
  at: number,
): string[] {
  if (preview === null) return [`  ${side}  —`];
  const description =
    preview.description === undefined ? [] : [`    ${preview.description}`];
  if (preview.scope === "global") {
    const [heading, ...readings] = formatLensOutcome(preview.outcome, at);
    return [
      `  ${side}  ${heading}`,
      ...description,
      ...readings.map((reading) => `    ${reading}`),
    ];
  }
  return [
    `  ${side}  ${preview.nodes.length} nodes`,
    ...description,
    ...preview.nodes.flatMap(({ title, outcome }) => {
      const [heading, ...readings] = formatLensOutcome(outcome, at);
      return [
        `    ${title}  ${heading}`,
        ...readings.map((reading) => `      ${reading}`),
      ];
    }),
  ];
}

function verdictLabel(
  value: AlertVerdict | ProbeVerdict | null,
  at: number,
): string {
  if (value === null || !("state" in value)) return "—";
  if (!("reading" in value) || value.reading === undefined) {
    return value.state;
  }
  return `${value.state} (${formatReading(value.reading, at)})`;
}

function alertPreviewLines(
  side: string,
  preview: AlertPreview | null,
  at: number,
): string[] {
  if (preview === null) return [`  ${side}  —`];
  const description =
    preview.description === undefined ? [] : [`    ${preview.description}`];
  if (preview.scope === "global") {
    return [`  ${side}  ${verdictLabel(preview.verdict, at)}`, ...description];
  }
  return [
    `  ${side}  ${preview.nodes.length} nodes`,
    ...description,
    ...preview.nodes.map(
      ({ title, verdict }) => `    ${title}  ${verdictLabel(verdict, at)}`,
    ),
  ];
}

function policyPreviewLabel(preview: NotificationPolicyPreview | null): string {
  if (preview === null) return "—";
  const { decision } = preview;
  if (decision.kind === "suppress") return `suppress (${decision.reason})`;
  const sinks =
    decision.sinks.length === 0 ? "silent" : decision.sinks.join(", ");
  return decision.repeatMinutes === undefined
    ? `route [${sinks}]`
    : `route [${sinks}] (repeat ${decision.repeatMinutes}m)`;
}

function previewLines(
  { path, before, after, measurement }: WorkspacePushResult["changes"][number],
  at: number,
): string[] {
  const measured = `${measurement.steps} steps, ${measurement.durationMs.toFixed(1)} ms`;
  if (
    path === notificationPolicyPath ||
    (before !== null && "decision" in before) ||
    (after !== null && "decision" in after)
  ) {
    const beforeLabel = policyPreviewLabel(
      before !== null && "decision" in before ? before : null,
    );
    const afterLabel = policyPreviewLabel(
      after !== null && "decision" in after ? after : null,
    );
    return [`${path}  ${beforeLabel} → ${afterLabel}  (${measured})`];
  }
  if (path.startsWith("alerts/")) {
    return [
      `${path}  (${measured})`,
      ...alertPreviewLines("Before", before as AlertPreview | null, at),
      ...alertPreviewLines("After", after as AlertPreview | null, at),
    ];
  }
  if (
    path.startsWith("lenses/") ||
    (before !== null && "scope" in before) ||
    (after !== null && "scope" in after)
  )
    return [
      `${path}  (${measured})`,
      ...lensPreviewLines(
        "Before",
        before !== null && "scope" in before ? (before as LensPreview) : null,
        at,
      ),
      ...lensPreviewLines(
        "After",
        after !== null && "scope" in after ? (after as LensPreview) : null,
        at,
      ),
    ];
  const single = (value: typeof before) => verdictLabel(value, at);
  return [`${path}  ${single(before)} → ${single(after)}  (${measured})`];
}

const previewFields = {
  dir,
  ignoreWarnings: {
    kind: "flag",
    longOption: "--ignore-warnings",
    description: "Publish despite warnings in added or changed rules",
  },
  at: {
    kind: "valueOption",
    longOption: "--at",
    placeholder: "iso",
    description: "Observation time for the preview",
  },
} as const;
const previewInput = z.object({
  dir: z.string().min(1).optional(),
  ignoreWarnings: z.boolean().optional(),
  at: z.iso.datetime({ offset: true }).optional(),
});
const pushForm = {
  kind: "command",
  name: "push",
  description:
    "Validate and publish local rule and lens changes to the center.",
  fields: {
    ...previewFields,
    dryRun: {
      kind: "flag",
      longOption: "--dry-run",
      description: "Preview changes without publishing",
    },
  },
  input: previewInput.extend({ dryRun: z.boolean().optional() }),
  examples: [{ input: {} }, { input: { dir: "./rules", dryRun: true } }],
} as const;

type WorkspacePreviewOutput = Pick<
  WorkspacePushResult,
  "at" | "changes" | "warnings" | "changedWarnings"
> & {
  dryRun: boolean;
};
const workspacePreviewOutputSchema: z.ZodType<
  WorkspacePreviewOutput,
  WorkspacePreviewOutput
> = workspacePushResultSchema
  .pick({ at: true, changes: true, warnings: true, changedWarnings: true })
  .extend({ dryRun: z.boolean() });

function publishOutputs<Command extends string, Input extends ContractSchema>(
  mode: OutputExecutionFactory<Command, CliDependencies, Input>,
  publishInput: (
    input: ContractSchemaOutput<Input>,
  ) => z.output<typeof pushForm.input>,
) {
  const execution = mode.atomic({
    success: {
      kind: "data",
      variants: {
        pushed: {
          description: "Rule change preview and applied status",
          exitCode: 0,
          schema: workspacePreviewOutputSchema,
        },
      },
    },
    failures,
    async handler({ input: provided, dependencies, outcome }) {
      const input = publishInput(provided);
      try {
        const local = await workspaceFiles(resolve(input.dir ?? "."));
        if (local.state === undefined)
          return outcome.failure.workspaceError({
            code: "workspace_missing",
          });
        const dryRun = input.dryRun === true;
        const remote = await dependencies.request({
          method: "POST",
          path: "/api/workspace/push",
          body: {
            state: local.state,
            files: local.files,
            dryRun,
            ignoreWarnings: input.ignoreWarnings,
            at: input.at,
          },
          decode: async (response) =>
            workspacePushResultSchema.parse(await response.json()),
        });
        if (!remote.ok)
          return outcome.failure.workspaceError(centerFailure(remote));
        if (!dryRun) await local.updateState(remote.value.state);
        return outcome.data.pushed({
          at: remote.value.at,
          dryRun,
          changes: remote.value.changes,
          warnings: remote.value.warnings,
          changedWarnings: remote.value.changedWarnings,
        });
      } catch {
        return outcome.failure.workspaceError({ code: "workspace_io" });
      }
    },
  });
  return {
    default: "text",
    modes: {
      structured: execution.structured(structured),
      text: execution.text({
        description: "Rule paths, verdict changes, lens previews, and warnings",
        success: {
          pushed: ({ at, dryRun, changes, warnings }) =>
            text.lines([
              changes.length === 0
                ? "No rule changes."
                : `${dryRun ? "Previewed" : "Published"} ${changes.length} rule changes.`,
              ...changes.flatMap((change) => previewLines(change, at)),
              ...(warnings.length === 0
                ? []
                : [
                    `Workspace warnings (${warnings.length}):`,
                    ...warnings.map(
                      (warning) => `  ${diagnosticText(warning)}`,
                    ),
                  ]),
            ]),
        },
        failures: { workspaceError: renderFailure },
      }),
    },
  } as const;
}

export function workspaceCommands(define: DefineCli<CliDependencies>) {
  return {
    ...define.command("pull")({
      kind: "command",
      parent: "cli",
      name: "pull",
      description:
        "Download the center rule workspace and its offline TypeScript SDK.",
      fields: { dir },
      input: z.object({ dir: z.string().min(1).optional() }),
      examples: [{ input: {} }, { input: { dir: "./rules" } }],
      outputs: (mode) => {
        const execution = mode.atomic({
          success: {
            kind: "data",
            variants: {
              pulled: {
                description: "Workspace synchronized",
                exitCode: 0,
                schema: z.object({ directory: z.string(), files: z.number() }),
              },
            },
          },
          failures,
          async handler({ input, dependencies, outcome }) {
            const remote = await dependencies.request({
              method: "GET",
              path: "/api/workspace/pull",
              decode: async (response) =>
                workspacePullSchema.parse(await response.json()),
            });
            if (!remote.ok)
              return outcome.failure.workspaceError(centerFailure(remote));
            try {
              const directory = resolve(input.dir ?? ".");
              const local = await workspaceFiles(directory);
              const conflicts = await local.sync(remote.value);
              if (conflicts.length > 0)
                return outcome.failure.workspaceError({
                  code: "local_changes",
                  diagnostics: conflicts.map((path) => ({
                    path,
                    message: "The local file also changed.",
                  })),
                });
              return outcome.data.pulled({
                directory,
                files: Object.keys(remote.value.files).length,
              });
            } catch {
              return outcome.failure.workspaceError({ code: "workspace_io" });
            }
          },
        });
        return {
          default: "text",
          modes: {
            structured: execution.structured(structured),
            text: execution.text({
              description: "Workspace directory and rule count",
              success: {
                pulled: ({ directory, files }) =>
                  text.line(`Pulled ${files} rule files to ${directory}`),
              },
              failures: { workspaceError: renderFailure },
            }),
          },
        };
      },
    }),
    workspace: {
      kind: "commandGroup",
      parent: "cli",
      name: "workspace",
      description: "Preview and publish rule workspace changes.",
    } as const,
    ...define.command("push")({
      ...pushForm,
      parent: "cli",
      outputs: (mode) => publishOutputs(mode, (input) => input),
    }),
    ...define.command("workspacePush")({
      ...pushForm,
      parent: "workspace",
      outputs: (mode) => publishOutputs(mode, (input) => input),
    }),
    ...define.command("workspaceDiff")({
      kind: "command",
      parent: "workspace",
      name: "diff",
      description: "Preview local rule and lens changes.",
      fields: previewFields,
      input: previewInput,
      examples: [{ input: {} }, { input: { dir: "./rules" } }],
      outputs: (mode) =>
        publishOutputs(mode, (input) => ({ ...input, dryRun: true })),
    }),
  };
}

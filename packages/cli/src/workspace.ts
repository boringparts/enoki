import { resolve } from "node:path";

import { text, type DefineCli } from "@boringparts/cli-contract";
import {
  formatUnitValue,
  ruleDiagnosticSchema,
  workspacePullSchema,
  workspacePushResultSchema,
  type LensCardOutcome,
  type LensPreview,
  type RuleDiagnostic,
  type WorkspacePushResult,
} from "@enoki/core";
import { z } from "zod";

import { centerErrorMessages, type CenterErrorCode } from "./center.ts";
import type { CliDependencies } from "./edge.ts";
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
function renderFailure({
  code,
  diagnostics,
}: {
  code: ErrorCode;
  diagnostics?: RuleDiagnostic[] | undefined;
}) {
  return text.lines([
    failureMessages[code],
    ...(diagnostics ?? []).map(({ path, line, column, message }) =>
      path === undefined
        ? message
        : `${path}${line === undefined ? "" : `:${line}:${column ?? 1}`}  ${message}`,
    ),
  ]);
}
function centerFailure(error: {
  code: CenterErrorCode;
  diagnostics?: RuleDiagnostic[];
}) {
  return { code: error.code, diagnostics: error.diagnostics };
}

function previewOutcome(outcome: LensCardOutcome): string {
  if (outcome.status === "not_applicable") return "not applicable";
  if (outcome.status === "insufficient")
    return `${outcome.title} (insufficient data)`;
  if (outcome.status === "failed")
    return `${outcome.title} (failed: ${outcome.error})`;
  const { block } = outcome;
  switch (block.kind) {
    case "stat":
      return `${block.title} ${block.value}`;
    case "meter": {
      const current = formatUnitValue(block.current, block.unit);
      const max = formatUnitValue(block.max, block.unit);
      return `${block.title} ${current}/${max}${block.detail ? ` (${block.detail})` : ""}`;
    }
    case "table":
      return `${block.title} (${block.rows.length} rows)`;
    case "series":
      return block.bucketSeconds !== undefined
        ? `${block.title} (${block.lines.length} series, ${block.lines[0]?.buckets?.length ?? 0} buckets @ ${block.bucketSeconds}s)`
        : `${block.title} (${block.lines.length} series)`;
    case "comparison":
      return block.fields !== undefined
        ? `${block.title} (${block.items.length} items, ${block.fields.length} fields)`
        : `${block.title} (${block.items.length} items)`;
  }
}

function lensPreviewLines(side: string, preview: LensPreview | null): string[] {
  if (preview === null) return [`  ${side}  —`];
  if (preview.scope === "global")
    return [`  ${side}  ${previewOutcome(preview.outcome)}`];
  return [
    `  ${side}  ${preview.nodes.length} nodes`,
    ...preview.nodes.map(
      ({ title, outcome }) => `    ${title}  ${previewOutcome(outcome)}`,
    ),
  ];
}

function previewLines({
  path,
  before,
  after,
}: WorkspacePushResult["changes"][number]): string[] {
  if (
    (before !== null && "scope" in before) ||
    (after !== null && "scope" in after)
  )
    return [
      path,
      ...lensPreviewLines(
        "Before",
        before !== null && "scope" in before ? before : null,
      ),
      ...lensPreviewLines(
        "After",
        after !== null && "scope" in after ? after : null,
      ),
    ];
  const state = (value: typeof before) =>
    value !== null && "state" in value ? value.state : "—";
  return [`${path}  ${state(before)} → ${state(after)}`];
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
    ...define.command("push")({
      kind: "command",
      parent: "cli",
      name: "push",
      description:
        "Validate and publish local check and lens changes to the center.",
      fields: {
        dir,
        dryRun: {
          kind: "flag",
          longOption: "--dry-run",
          description: "Preview changes without publishing",
        },
        allowUnobserved: {
          kind: "flag",
          longOption: "--allow-unobserved",
          description: "Permit reads of keys the center has never observed",
        },
        at: {
          kind: "valueOption",
          longOption: "--at",
          placeholder: "iso",
          description: "Observation time for the preview",
        },
      },
      input: z.object({
        dir: z.string().min(1).optional(),
        dryRun: z.boolean().optional(),
        allowUnobserved: z.boolean().optional(),
        at: z.iso.datetime({ offset: true }).optional(),
      }),
      examples: [{ input: {} }, { input: { dir: "./rules", dryRun: true } }],
      outputs: (mode) => {
        const execution = mode.atomic({
          success: {
            kind: "data",
            variants: {
              pushed: {
                description: "Rule change preview and applied status",
                exitCode: 0,
                schema: workspacePushResultSchema
                  .pick({ changes: true })
                  .extend({ dryRun: z.boolean() }),
              },
            },
          },
          failures,
          async handler({ input, dependencies, outcome }) {
            try {
              const local = await workspaceFiles(resolve(input.dir ?? "."));
              if (local.state === undefined)
                return outcome.failure.workspaceError({
                  code: "workspace_missing",
                });
              const remote = await dependencies.request({
                method: "POST",
                path: "/api/workspace/push",
                body: {
                  state: local.state,
                  files: local.files,
                  dryRun: input.dryRun,
                  allowUnobserved: input.allowUnobserved,
                  at: input.at,
                },
                decode: async (response) =>
                  workspacePushResultSchema.parse(await response.json()),
              });
              if (!remote.ok)
                return outcome.failure.workspaceError(centerFailure(remote));
              const dryRun = input.dryRun === true;
              if (!dryRun) await local.updateState(remote.value.state);
              return outcome.data.pushed({
                dryRun,
                changes: remote.value.changes,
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
              description: "Rule paths, verdict changes, and lens previews",
              success: {
                pushed: ({ dryRun, changes }) =>
                  text.lines([
                    changes.length === 0
                      ? "No rule changes."
                      : `${dryRun ? "Previewed" : "Published"} ${changes.length} rule changes.`,
                    ...changes.flatMap(previewLines),
                  ]),
              },
              failures: { workspaceError: renderFailure },
            }),
          },
        };
      },
    }),
  };
}

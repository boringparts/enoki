import {
  text,
  type ContractSchema,
  type ContractSchemaOutput,
  type DefineCli,
  type OutputExecutionFactory,
} from "@boringparts/cli-contract";
import {
  caseEntryAppendResponseSchema,
  caseEntryInputSchema,
  caseRecordSchema,
  caseIdSchema,
  caseExemptionSchema,
  caseIndexListSchema,
  caseVerdictSchema,
  createCaseSchema,
  guardrailSchema,
  guardingCheckIdsSchema,
  knowledgeNodeIdSchema,
  retirementSchema,
  type CaseRecord,
  type Guardrail,
} from "@enoki/core";
import { z } from "zod";

import { centerErrorMessages, type CenterErrorCode } from "./center.ts";
import type { CliDependencies } from "./edge.ts";

const errors = {
  centerError: {
    description: "The center could not complete the request",
    exitCode: 1,
    schema: z.object({
      code: z.enum(Object.keys(centerErrorMessages) as CenterErrorCode[]),
    }),
  },
};

type Request = { method: string; path: string; body?: object };

function outputs<Command extends string, Input extends ContractSchema, Data>(
  mode: OutputExecutionFactory<Command, CliDependencies, Input>,
  description: string,
  schema: z.ZodType<Data, Data>,
  request: (input: ContractSchemaOutput<Input>) => Request,
  render: (data: Data) => string[],
) {
  const execution = mode.atomic({
    success: {
      kind: "data",
      variants: { result: { description, exitCode: 0, schema } },
    },
    failures: errors,
    async handler({ input, dependencies, outcome }) {
      const response = await dependencies.request({
        ...request(input),
        decode: async (reply) => schema.parse(await reply.json()),
      });
      return response.ok
        ? outcome.data.result(response.value)
        : outcome.failure.centerError({ code: response.code });
    },
  });
  return {
    default: "text",
    modes: {
      text: execution.text({
        description,
        success: {
          result: (data) => {
            const [first, ...rest] = render(data);
            return first === undefined
              ? text.line("No entries")
              : text.lines([first, ...rest]);
          },
        },
        failures: {
          centerError: ({ code }) => text.line(centerErrorMessages[code]),
        },
      }),
      structured: execution.structured({
        description: "Machine-readable JSON",
      }),
    },
  } as const;
}

const nodeId = {
  kind: "positional",
  placeholder: "node-id",
  description: "Node ID",
} as const;
const caseId = {
  kind: "positional",
  placeholder: "case-id",
  description: "Case ID",
} as const;
const verdict = {
  kind: "valueOption",
  longOption: "--verdict",
  description: "Case verdict",
} as const;
const nodeInput = z.object({ nodeId: knowledgeNodeIdSchema });
const caseInput = z.object({ caseId: caseIdSchema });
const nodeExample = { nodeId: "n00000001" };
const caseExample = { caseId: "dns-loss" };
const nodePath = (id: string) => `/api/nodes/${encodeURIComponent(id)}`;
const casePath = (id: string) => `/api/cases/${encodeURIComponent(id)}`;

function guardrailLines({ name, role, pointer, taboo }: Guardrail): string[] {
  return [
    ...(name === undefined ? [] : [`Name: ${name}`]),
    ...(role === undefined ? [] : [`Role: ${role}`]),
    ...pointer.map((value) => `Pointer: ${value}`),
    ...taboo.map((value) => `Taboo: ${value}`),
  ];
}

function caseLines(record: CaseRecord): string[] {
  return [
    `${record.caseId}\t${record.archivedAt === undefined ? "Open" : "Archived"}\t${record.title}`,
    record.verdict,
    ...(record.nodeIds.length === 0
      ? []
      : [`Nodes: ${record.nodeIds.join(", ")}`]),
    ...record.entries.map(
      ({ entryId, kind, text }) => `  ${entryId}\t${kind}: ${text}`,
    ),
    ...(record.resolution === undefined
      ? []
      : "checkIds" in record.resolution
        ? [`Guarding checks: ${record.resolution.checkIds.join(", ")}`]
        : [`Exemption: ${record.resolution.exemption}`]),
  ];
}

const listResultSchema = caseIndexListSchema;
const resultGuardrail = "Node guardrail";
const resultCase = "Troubleshooting case";

export function knowledgeCommands(define: DefineCli<CliDependencies>) {
  return {
    guardrail: {
      kind: "commandGroup",
      parent: "cli",
      name: "guardrail",
      description: "Read or replace a node's guardrail.",
    } as const,
    case: {
      kind: "commandGroup",
      parent: "cli",
      name: "case",
      description: "Maintain troubleshooting cases.",
    } as const,
    ...define.command("guardrailShow")({
      kind: "command",
      parent: "guardrail",
      name: "show",
      description: "Read a node's guardrail.",
      fields: { nodeId },
      input: nodeInput,
      examples: [{ input: nodeExample }],
      outputs: (mode) =>
        outputs(
          mode,
          resultGuardrail,
          guardrailSchema,
          ({ nodeId }) => ({
            path: `${nodePath(nodeId)}/guardrail`,
            method: "GET",
          }),
          guardrailLines,
        ),
    }),
    ...define.command("guardrailSet")({
      kind: "command",
      parent: "guardrail",
      name: "set",
      description: "Replace a node's entire guardrail.",
      fields: {
        nodeId,
        pointer: {
          kind: "repeatableOption",
          longOption: "--pointer",
          description: "Connection or configuration pointer",
        },
        taboo: {
          kind: "repeatableOption",
          longOption: "--taboo",
          description: "Operating constraint",
        },
        name: {
          kind: "valueOption",
          longOption: "--name",
          description: "Display name for a discovered node",
        },
        role: {
          kind: "valueOption",
          longOption: "--role",
          description: "Role for a discovered node",
        },
      },
      input: nodeInput.extend({
        ...guardrailSchema.shape,
        pointer: guardrailSchema.shape.pointer.optional(),
        taboo: guardrailSchema.shape.taboo.optional(),
      }),
      examples: [
        {
          input: {
            ...nodeExample,
            pointer: ["Use ops account"],
            taboo: ["Keep the old kernel"],
          },
        },
      ],
      outputs: (mode) =>
        outputs(
          mode,
          resultGuardrail,
          guardrailSchema,
          ({ nodeId, pointer = [], taboo = [], ...label }) => ({
            path: `${nodePath(nodeId)}/guardrail`,
            method: "PUT",
            body: { ...label, pointer, taboo },
          }),
          guardrailLines,
        ),
    }),
    ...define.command("caseList")({
      kind: "command",
      parent: "case",
      name: "list",
      description: "List open cases followed by archived cases.",
      input: z.object({}),
      examples: [{ input: {} }],
      outputs: (mode) =>
        outputs(
          mode,
          "Case list",
          listResultSchema,
          () => ({ path: "/api/cases", method: "GET" }),
          ({ cases }) =>
            cases.map(
              (record) =>
                `${record.caseId}\t${record.archivedAt === undefined ? "Open" : "Archived"}\t${record.title}\t${record.verdict}`,
            ),
        ),
    }),
    ...define.command("caseShow")({
      kind: "command",
      parent: "case",
      name: "show",
      description: "Read a case with its verdict and entries.",
      fields: { caseId },
      input: caseInput,
      examples: [{ input: caseExample }],
      outputs: (mode) =>
        outputs(
          mode,
          resultCase,
          caseRecordSchema,
          ({ caseId }) => ({ path: casePath(caseId), method: "GET" }),
          caseLines,
        ),
    }),
    ...define.command("caseOpen")({
      kind: "command",
      parent: "case",
      name: "open",
      description: "Open a case and optionally attach nodes.",
      fields: {
        caseId,
        title: {
          kind: "valueOption",
          longOption: "--title",
          description: "Case title",
        },
        verdict,
        nodeIds: {
          kind: "repeatableOption",
          longOption: "--node",
          description: "Associated node ID",
        },
      },
      input: createCaseSchema.extend({
        nodeIds: createCaseSchema.shape.nodeIds.optional(),
      }),
      examples: [
        {
          input: {
            ...caseExample,
            title: "Intermittent DNS",
            verdict: "Tracing resolution",
            nodeIds: [nodeExample.nodeId],
          },
        },
      ],
      outputs: (mode) =>
        outputs(
          mode,
          resultCase,
          caseRecordSchema,
          (input) => ({
            path: "/api/cases",
            method: "POST",
            body: { ...input, nodeIds: input.nodeIds ?? [] },
          }),
          caseLines,
        ),
    }),
    ...define.command("caseVerdict")({
      kind: "command",
      parent: "case",
      name: "verdict",
      description: "Replace the current verdict on an open case.",
      fields: {
        caseId,
        verdict: { kind: "positional", description: "Updated verdict" },
      },
      input: caseInput.extend({ verdict: caseVerdictSchema }),
      examples: [
        {
          input: {
            ...caseExample,
            verdict: "The forwarding route disappeared",
          },
        },
      ],
      outputs: (mode) =>
        outputs(
          mode,
          resultCase,
          caseRecordSchema,
          ({ caseId, verdict }) => ({
            path: casePath(caseId),
            method: "PATCH",
            body: { verdict },
          }),
          caseLines,
        ),
    }),
    ...define.command("caseAppend")({
      kind: "command",
      parent: "case",
      name: "append",
      description: "Append a rejected hypothesis, finding, or decision.",
      fields: {
        caseId,
        kind: { kind: "positional", description: "Entry category" },
        text: { kind: "positional", description: "Entry text" },
      },
      input: caseInput.extend(caseEntryInputSchema.shape),
      examples: [
        {
          input: {
            ...caseExample,
            kind: "finding",
            text: "The resolver is reachable",
          },
        },
      ],
      outputs: (mode) =>
        outputs(
          mode,
          resultCase,
          caseEntryAppendResponseSchema,
          ({ caseId, ...body }) => ({
            path: `${casePath(caseId)}/entries`,
            method: "POST",
            body,
          }),
          caseLines,
        ),
    }),
    ...define.command("caseArchive")({
      kind: "command",
      parent: "case",
      name: "archive",
      description:
        "Archive an open case with a final verdict and guarding checks or an exemption.",
      fields: {
        caseId,
        verdict,
        checkIds: {
          kind: "repeatableOption",
          longOption: "--check",
          description: "Active guarding check ID",
        },
        exemption: {
          kind: "valueOption",
          longOption: "--exemption",
          description: "Reason no guarding check is needed",
        },
      },
      input: caseInput.extend({
        verdict: caseVerdictSchema,
        checkIds: guardingCheckIdsSchema.optional(),
        exemption: caseExemptionSchema.optional(),
      }),
      usageConstraints: [
        {
          kind: "when",
          all: [{ kind: "present", field: "exemption" }],
          onMatch: { forbid: ["checkIds"] },
          otherwise: { require: ["checkIds"] },
        },
      ],
      examples: [
        {
          input: {
            ...caseExample,
            verdict: "The new route restored DNS",
            checkIds: ["resolver-route"],
          },
        },
      ],
      outputs: (mode) =>
        outputs(
          mode,
          resultCase,
          caseRecordSchema,
          ({ caseId, ...body }) => ({
            path: `${casePath(caseId)}/archive`,
            method: "POST",
            body,
          }),
          caseLines,
        ),
    }),
    ...define.command("edgeRetire")({
      kind: "command",
      parent: "edge",
      name: "retire",
      description:
        "Retire a node and optionally move its guardrail and case links.",
      fields: {
        nodeId,
        rebindTo: {
          kind: "valueOption",
          longOption: "--rebind-to",
          description: "Replacement node ID",
        },
      },
      input: nodeInput.extend({ rebindTo: knowledgeNodeIdSchema.optional() }),
      examples: [{ input: { ...nodeExample, rebindTo: "n00000002" } }],
      outputs: (mode) =>
        outputs(
          mode,
          "Node retirement",
          retirementSchema,
          ({ nodeId, ...body }) => ({
            path: `${nodePath(nodeId)}/retire`,
            method: "POST",
            body,
          }),
          ({ nodeId, rebindTo }) => [
            `Retired ${nodeId}${rebindTo === undefined ? "" : `; moved knowledge to ${rebindTo}`}`,
          ],
        ),
    }),
  };
}

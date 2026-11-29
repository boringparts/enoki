import { text, type DefineCli } from "@boringparts/cli-contract";
import {
  nodeSurfaceSchema,
  topologySurfaceSchema,
  type NodeSurface,
} from "@enoki/core";
import { z } from "zod";

import { centerErrorMessages, type CenterErrorCode } from "./center.ts";
import type { CliDependencies } from "./edge.ts";

const briefNodeSchema = nodeSurfaceSchema.pick({
  nodeId: true,
  title: true,
  role: true,
  healthState: true,
  nodeIndicator: true,
  lanScopes: true,
  addresses: true,
  lastSelfAt: true,
});
const briefSchema = topologySurfaceSchema
  .pick({ at: true, lanScopes: true })
  .extend({
    nodes: z.array(briefNodeSchema),
  });
const batchSchema = z.object({ nodes: z.array(nodeSurfaceSchema) });

const errorMessages = {
  ...centerErrorMessages,
  node_not_found: "No node matches the requested ID.",
};
type ReadError = {
  code: CenterErrorCode | "node_not_found";
  nodeId?: string | undefined;
};
const failures = {
  centerError: {
    description: "The center could not complete the query",
    exitCode: 1,
    schema: z.object({
      code: z.enum(Object.keys(errorMessages) as ReadError["code"][]),
      nodeId: z.string().optional(),
    }),
  },
};
const structured = { description: "Machine-readable JSON" };
const renderFailure = ({ code, nodeId }: ReadError) =>
  text.line(
    nodeId === undefined
      ? errorMessages[code]
      : `${errorMessages[code]} ${nodeId}`,
  );

function nodeLine(node: z.infer<typeof briefNodeSchema>): string {
  return [
    node.title,
    node.nodeId,
    node.role,
    node.nodeIndicator,
    ...node.addresses.map(({ address, addressRole }) =>
      addressRole === "egress" ? `${address} (egress)` : address,
    ),
  ]
    .filter((part) => part !== undefined)
    .join("\t");
}

function briefLines(brief: z.infer<typeof briefSchema>): string[] {
  const lines: string[] = [];
  for (const { scopeKey, cidrs } of brief.lanScopes) {
    const nodes = brief.nodes.filter((node) =>
      node.lanScopes.includes(scopeKey),
    );
    if (nodes.length === 0) continue;
    lines.push(cidrs.join(", "), ...nodes.map(nodeLine));
  }
  const others = brief.nodes.filter(({ lanScopes }) => lanScopes.length === 0);
  if (others.length > 0)
    lines.push("Outside LAN scopes", ...others.map(nodeLine));
  return lines;
}

export function topologyCommands(define: DefineCli<CliDependencies>) {
  return {
    ...define.command("brief")({
      kind: "command",
      parent: "cli",
      name: "brief",
      description: "Summarize LAN domains, nodes and reachable addresses.",
      input: z.object({}),
      examples: [{ input: {} }, { input: {}, outputMode: "structured" }],
      outputs: (mode) => {
        const execution = mode.atomic({
          success: {
            kind: "data",
            variants: {
              brief: {
                description: "Network overview",
                exitCode: 0,
                schema: briefSchema,
              },
            },
          },
          failures,
          async handler({ dependencies, outcome }) {
            const result = await dependencies.request({
              path: "/api/topology",
              method: "GET",
              async decode(response) {
                const topology = topologySurfaceSchema.parse(
                  await response.json(),
                );
                return briefSchema.parse({
                  ...topology,
                  nodes: topology.nodes.map((entry) => ({
                    ...entry,
                    addresses: entry.addresses.filter(
                      ({ scope }) => scope !== "host",
                    ),
                  })),
                });
              },
            });
            return result.ok
              ? outcome.data.brief(result.value)
              : outcome.failure.centerError({ code: result.code });
          },
        });
        return {
          default: "text",
          modes: {
            structured: execution.structured(structured),
            text: execution.text({
              description: "Nodes grouped by LAN domain",
              success: {
                brief: (value) => {
                  const [first, ...rest] = briefLines(value);
                  return first === undefined
                    ? text.line("No nodes observed")
                    : text.lines([first, ...rest]);
                },
              },
              failures: { centerError: renderFailure },
            }),
          },
        };
      },
    }),
    ...define.command("node")({
      kind: "command",
      parent: "cli",
      name: "node",
      description: "Read observed details for one or more nodes.",
      fields: {
        nodeIds: {
          kind: "variadicPositional",
          placeholder: "node-id",
          description: "Node IDs reported by enoki brief",
        },
      },
      input: z.object({ nodeIds: z.array(z.string().min(1)).min(1) }),
      examples: [{ input: { nodeIds: ["n00000001", "n00000002"] } }],
      outputs: (mode) => {
        const execution = mode.atomic({
          success: {
            kind: "data",
            variants: {
              nodes: {
                description: "Observed node details",
                exitCode: 0,
                schema: batchSchema,
              },
            },
          },
          failures,
          async handler({ input, dependencies, outcome }) {
            const nodes: NodeSurface[] = [];
            for (const nodeId of input.nodeIds) {
              const result = await dependencies.request({
                path: `/api/nodes/${encodeURIComponent(nodeId)}`,
                method: "GET",
                decode: async (response) =>
                  nodeSurfaceSchema.parse(await response.json()),
              });
              if (!result.ok)
                return outcome.failure.centerError({
                  code:
                    result.code === "not_found"
                      ? "node_not_found"
                      : result.code,
                  nodeId,
                });
              nodes.push(result.value);
            }
            return outcome.data.nodes({ nodes });
          },
        });
        return {
          default: "text",
          modes: {
            structured: execution.structured(structured),
            text: execution.text({
              description: "Node identity, status, addresses and attributes",
              success: {
                nodes: ({ nodes }) => {
                  const [first, ...rest] = nodes.flatMap((node) => [
                    nodeLine(node),
                    ...Object.entries(node.attributes).map(
                      ([key, value]) => `  ${key}: ${String(value)}`,
                    ),
                  ]);
                  return first === undefined
                    ? text.line("No nodes requested")
                    : text.lines([first, ...rest]);
                },
              },
              failures: { centerError: renderFailure },
            }),
          },
        };
      },
    }),
  };
}

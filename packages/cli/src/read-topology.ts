import { text, type DefineCli } from "@boringparts/cli-contract";
import {
  metricWindowSchema,
  nodeSurfaceSchema,
  timelineSurfaceSchema,
  topologySurfaceSchema,
  type MetricWindow,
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
  checks: true,
});
const briefSchema = topologySurfaceSchema
  .pick({ at: true, lanScopes: true, checkLinks: true })
  .extend({
    nodes: z.array(briefNodeSchema),
  });
const batchSchema = z.object({
  nodes: z.array(
    nodeSurfaceSchema.extend({ metricWindow: metricWindowSchema.optional() }),
  ),
});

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
const isoTime = z.iso.datetime({ offset: true });
const timeFields = {
  at: {
    kind: "valueOption",
    longOption: "--at",
    placeholder: "iso",
    description: "Observation time in ISO 8601",
  },
  from: {
    kind: "valueOption",
    longOption: "--from",
    placeholder: "iso",
    description: "Window start in ISO 8601",
  },
} as const;
const formatTime = (at: number): string => new Date(at).toISOString();

function queryPath(
  path: string,
  options: {
    at?: string | undefined;
    from?: string | undefined;
    windowSeconds?: string | undefined;
    monthlyResetDayAttr?: string | undefined;
  },
): string {
  const query = new URLSearchParams();
  const { at, from, windowSeconds, monthlyResetDayAttr } = options;
  if (at !== undefined) query.set("at", String(Date.parse(at)));
  if (from !== undefined) query.set("from", String(Date.parse(from)));
  if (windowSeconds !== undefined) query.set("windowSeconds", windowSeconds);
  if (monthlyResetDayAttr !== undefined)
    query.set("monthlyResetDayAttr", monthlyResetDayAttr);
  return query.size === 0 ? path : `${path}?${query.toString()}`;
}

function metricLines(window: MetricWindow): string[] {
  const value =
    window.status === "insufficient"
      ? "Insufficient data"
      : window.delta === undefined
        ? window.unit
        : `${window.delta} ${window.unit}`;
  return [
    `  ${window.key}: ${value}`,
    ...window.segments.map(
      ({ granularity, from, to, points }) =>
        `    ${granularity === "raw" ? "Raw samples" : "Hourly summaries"} ${formatTime(from)} to ${formatTime(to)} (${points.length})`,
    ),
    ...window.gaps.map(
      ({ from, to }) =>
        `    No coverage ${formatTime(from)} to ${formatTime(to)}`,
    ),
  ];
}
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
      fields: { at: timeFields.at },
      input: z.object({ at: isoTime.optional() }),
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
          async handler({ input, dependencies, outcome }) {
            const result = await dependencies.request({
              path: queryPath("/api/topology", input),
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
        ...timeFields,
        metric: {
          kind: "valueOption",
          longOption: "--metric",
          placeholder: "key",
          description: "Include a metric window",
        },
        windowSeconds: {
          kind: "valueOption",
          longOption: "--window-seconds",
          placeholder: "seconds",
          description: "Rolling metric window duration",
        },
        monthlyResetDayAttr: {
          kind: "valueOption",
          longOption: "--monthly-reset-day-attr",
          placeholder: "key",
          description: "Attribute giving the monthly reset day",
        },
        nodeIds: {
          kind: "variadicPositional",
          placeholder: "node-id",
          description: "Node IDs reported by enoki brief",
        },
      },
      input: z.object({
        nodeIds: z.array(z.string().min(1)).min(1),
        at: isoTime.optional(),
        from: isoTime.optional(),
        metric: z.string().min(1).optional(),
        windowSeconds: z
          .string()
          .regex(/^[1-9]\d*$/u)
          .optional(),
        monthlyResetDayAttr: z.string().min(1).optional(),
      }),
      usageConstraints: [
        {
          kind: "count",
          fields: ["from", "windowSeconds", "monthlyResetDayAttr"],
          max: 1,
        },
        {
          kind: "when",
          all: [{ kind: "present", field: "metric" }],
          otherwise: {
            forbid: ["from", "windowSeconds", "monthlyResetDayAttr"],
          },
        },
      ],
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
            const nodes: (NodeSurface & { metricWindow?: MetricWindow })[] = [];
            for (const nodeId of input.nodeIds) {
              const path = `/api/nodes/${encodeURIComponent(nodeId)}`;
              const result = await dependencies.request({
                path: queryPath(path, { at: input.at }),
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
              if (input.metric === undefined) {
                nodes.push(result.value);
                continue;
              }
              const metric = await dependencies.request({
                path: queryPath(
                  `${path}/metrics/${encodeURIComponent(input.metric)}`,
                  input,
                ),
                method: "GET",
                decode: async (response) =>
                  metricWindowSchema.parse(await response.json()),
              });
              if (!metric.ok)
                return outcome.failure.centerError({
                  code: metric.code,
                  nodeId,
                });
              nodes.push({ ...result.value, metricWindow: metric.value });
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
                    `${nodeLine(node)}\tOnline state: ${node.healthState}`,
                    ...node.checks.map(
                      ({ name, verdict }) =>
                        `  ${name}: ${verdict.state}${verdict.detail ? ` — ${verdict.detail}` : ""}`,
                    ),
                    ...Object.entries(node.attributes).map(
                      ([key, value]) => `  ${key}: ${String(value)}`,
                    ),
                    ...(node.metricWindow === undefined
                      ? []
                      : metricLines(node.metricWindow)),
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
    ...define.command("timeline")({
      kind: "command",
      parent: "cli",
      name: "timeline",
      description:
        "Read attribute changes and recovered outages in observation order.",
      fields: timeFields,
      input: z.object({ at: isoTime.optional(), from: isoTime.optional() }),
      examples: [{ input: {} }],
      outputs: (mode) => {
        const execution = mode.atomic({
          success: {
            kind: "data",
            variants: {
              timeline: {
                description: "Observation timeline",
                exitCode: 0,
                schema: timelineSurfaceSchema,
              },
            },
          },
          failures,
          async handler({ input, dependencies, outcome }) {
            const result = await dependencies.request({
              path: queryPath("/api/timeline", input),
              method: "GET",
              decode: async (response) =>
                timelineSurfaceSchema.parse(await response.json()),
            });
            return result.ok
              ? outcome.data.timeline(result.value)
              : outcome.failure.centerError({ code: result.code });
          },
        });
        return {
          default: "text",
          modes: {
            structured: execution.structured(structured),
            text: execution.text({
              description: "Timeline events in observation order",
              success: {
                timeline: ({ events }) => {
                  const [first, ...rest] = events.map((event) => {
                    const time = formatTime(event.observedAt);
                    if (event.kind === "disconnectionRecord")
                      return `${time}\t${event.observerId}\tConnection recovered (since ${formatTime(event.startedAt)})\t${JSON.stringify(event.frozenSnapshot)}`;
                    if (event.kind === "transitionEvent")
                      return `${time}\t${event.nodeId}\t${event.name}\t${event.before.state} → ${event.after.state}\t${event.cause}`;
                    const previous = event.revision.previousValue;
                    return `${time}\t${event.nodeId}\t${event.key}\t${previous === undefined ? "" : `${JSON.stringify(previous)} → `}${JSON.stringify(event.revision.value)}`;
                  });
                  return first === undefined
                    ? text.line("No timeline events")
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

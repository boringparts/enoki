import { text, type DefineCli } from "@boringparts/cli-contract";
import {
  briefNodeSchema,
  briefSurfaceSchema,
  metricWindowSchema,
  nodeSurfaceSchema,
  timelineSurfaceSchema,
  type BriefSurface,
  type MetricWindow,
  type NodeSurface,
} from "@enoki/core";
import { z } from "zod";

import { centerErrorMessages, type CenterErrorCode } from "./center.ts";
import type { CliDependencies } from "./edge.ts";

const batchSchema = z.object({
  nodes: z.array(
    nodeSurfaceSchema.extend({ metricWindow: metricWindowSchema.optional() }),
  ),
});

type ReadError = {
  code: CenterErrorCode;
  nodeId?: string | undefined;
};
const failures = {
  centerError: {
    description: "The center could not complete the query",
    exitCode: 1,
    schema: z.object({
      code: z.enum(Object.keys(centerErrorMessages) as ReadError["code"][]),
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
    includeHost?: boolean | undefined;
    from?: string | undefined;
    windowSeconds?: string | undefined;
    monthlyResetDayAttr?: string | undefined;
  },
): string {
  const query = new URLSearchParams();
  const { at, from, windowSeconds, monthlyResetDayAttr } = options;
  if (at !== undefined) query.set("at", String(Date.parse(at)));
  if (from !== undefined) query.set("from", String(Date.parse(from)));
  if (options.includeHost) query.set("includeHost", "true");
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
      ? centerErrorMessages[code]
      : `${centerErrorMessages[code]} ${nodeId}`,
  );

function nodeLine(node: z.infer<typeof briefNodeSchema> | NodeSurface): string {
  return [
    node.title,
    node.nodeId,
    node.role,
    node.nodeIndicator,
    ...("offlineForMs" in node && node.offlineForMs !== undefined
      ? [`offline ${formatDuration(node.offlineForMs)}`]
      : []),
    ...node.addresses.map((entry) =>
      "addressRole" in entry && entry.addressRole === "egress"
        ? `${entry.address} (egress)`
        : entry.address,
    ),
  ]
    .filter((part) => part !== undefined)
    .join("\t");
}

function diagnosticLines(
  node: BriefSurface["nodes"][number] | NodeSurface,
): string[] {
  const lines = (node.topologyConflicts ?? []).map((conflict) => {
    const detail =
      conflict.kind === "address"
        ? `${conflict.address} in ${conflict.scopeKey}`
        : conflict.kind === "anchor"
          ? conflict.anchor
          : [conflict.reason, conflict.mac].filter(Boolean).join(" ");
    return `  Topology conflict (${conflict.kind}): ${detail} [${conflict.nodeIds.join(", ")}]`;
  });
  for (const [key, detail] of Object.entries(node.collectorErrors ?? {}))
    lines.push(`  Collector error: ${key} — ${detail}`);
  return lines;
}

function formatDuration(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1000);
  const units = [
    [Math.floor(seconds / 86_400), "d"],
    [Math.floor((seconds % 86_400) / 3600), "h"],
    [Math.floor((seconds % 3600) / 60), "m"],
    [seconds % 60, "s"],
  ] as const;
  return (
    units
      .filter(([value]) => value > 0)
      .slice(0, 2)
      .map(([value, unit]) => `${value}${unit}`)
      .join(" ") || "0s"
  );
}

function briefLines({
  lanScopes,
  nodes,
  cases,
  checkLinks,
}: BriefSurface): string[] {
  const lines: string[] = [];
  const described = new Set<string>();
  function describe(node: BriefSurface["nodes"][number]): string[] {
    if (described.has(node.nodeId)) return [`  ${node.title}	${node.nodeId}`];
    described.add(node.nodeId);
    return [
      nodeLine(node),
      ...diagnosticLines(node),
      `  Online state: ${node.onlineState}\tCheck state: ${node.nodeCheckState}`,
      ...(node.guardrail?.pointer.map((value) => `  Pointer: ${value}`) ?? []),
      ...(node.guardrail?.taboo.map((value) => `  Taboo: ${value}`) ?? []),
      ...node.checks.map(
        ({ checkId, name, verdict, sourceId, targetId }) =>
          `  Check ${checkId} (${name}, ${sourceId}${targetId === undefined ? "" : ` → ${targetId}`}): ${verdict.state}${verdict.detail ? ` — ${verdict.detail}` : ""}`,
      ),
      ...(node.openCases?.map(
        ({ caseId, title, verdict }) =>
          `  Case ${caseId} (${title}): ${verdict}`,
      ) ?? []),
    ];
  }
  for (const { scopeKey, cidrs } of lanScopes) {
    const members = nodes.filter((node) => node.lanScopes.includes(scopeKey));
    if (members.length > 0)
      lines.push(cidrs.join(", "), ...members.flatMap(describe));
  }
  const others = nodes.filter(({ nodeId }) => !described.has(nodeId));
  if (others.length > 0)
    lines.push("Outside LAN scopes", ...others.flatMap(describe));
  const displayedChecks = new Set(
    nodes.flatMap(({ checks }) => checks.map(({ checkId }) => checkId)),
  );
  for (const { checkId, name, sourceId, targetId, verdict } of checkLinks) {
    if (verdict.state !== "up" && !displayedChecks.has(checkId))
      lines.push(
        `Check ${checkId} (${name}, ${sourceId} → ${targetId}): ${verdict.state}${verdict.detail ? ` — ${verdict.detail}` : ""}`,
      );
  }
  const displayedCases = new Set(
    nodes.flatMap(
      ({ openCases }) => openCases?.map(({ caseId }) => caseId) ?? [],
    ),
  );
  for (const { caseId, title, verdict, archivedAt } of cases) {
    if (archivedAt !== undefined)
      lines.push(`Archived ${caseId} (${title}, ${formatTime(archivedAt)})`);
    else if (!displayedCases.has(caseId))
      lines.push(`Case ${caseId} (${title}): ${verdict}`);
  }
  return lines;
}

export function topologyCommands(define: DefineCli<CliDependencies>) {
  return {
    ...define.command("brief")({
      kind: "command",
      parent: "cli",
      name: "brief",
      description:
        "Summarize the network, abnormal checks and troubleshooting knowledge.",
      fields: {
        at: timeFields.at,
        includeHost: {
          kind: "flag",
          longOption: "--include-host",
          description: "Include internal host addresses",
        },
      },
      input: z.object({
        at: isoTime.optional(),
        includeHost: z.boolean().optional(),
      }),
      examples: [{ input: {} }, { input: {}, outputMode: "structured" }],
      outputs: (mode) => {
        const execution = mode.atomic({
          success: {
            kind: "data",
            variants: {
              brief: {
                description: "Network overview",
                exitCode: 0,
                schema: briefSurfaceSchema,
              },
            },
          },
          failures,
          async handler({ input, dependencies, outcome }) {
            const result = await dependencies.request({
              path: queryPath("/api/brief", input),
              method: "GET",
              decode: async (response) =>
                briefSurfaceSchema.parse(await response.json()),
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
                  const [first, ...rest] = briefLines(value).map((line) =>
                    line.replace(/\r\n?|\n/gu, " ↵ ").replaceAll("\0", "\\0"),
                  );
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
                    `${nodeLine(node)}\tOnline state: ${node.onlineState}\tCheck state: ${node.nodeCheckState}`,
                    ...diagnosticLines(node),
                    ...node.checks.map(
                      ({ name, verdict }) =>
                        `  ${name}: ${verdict.state}${verdict.detail ? ` — ${verdict.detail}` : ""}`,
                    ),
                    ...Object.entries(node.attributes)
                      .filter(
                        ([key]) =>
                          !Object.hasOwn(node.collectorErrors ?? {}, key),
                      )
                      .map(([key, value]) => `  ${key}: ${String(value)}`),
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
        "Read changes, recovered outages, case archives and retirements in observation order.",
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
                    if (event.kind === "caseArchived")
                      return `${time}	${event.caseId}	Case archived: ${event.title}	${event.verdict}`;
                    if (event.kind === "nodeRetired")
                      return `${time}	${event.nodeId}	Node retired: ${event.title}${event.rebindTo === undefined ? "" : ` → ${event.rebindTo}`}`;
                    if (event.kind === "transitionEvent")
                      return `${time}\t${event.nodeId}\t${event.name}\t${event.before.state} → ${event.after.state}\t${event.transitionCause}`;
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

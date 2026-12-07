import { text, type DefineCli } from "@boringparts/cli-contract";
import {
  briefNodeSchema,
  briefSurfaceSchema,
  formatUnitValue,
  metricUnitFormat,
  metricUnitScale,
  metricWindowSchema,
  nodeSurfaceSchema,
  probeResultsCollectionSchema,
  timelineEventKindSchema,
  timelineSurfaceSchema,
  type ActiveAlert,
  type BriefSurface,
  type MetricCatalogEntry,
  type MetricWindow,
  type NodeSurface,
  type ProbeLink,
  type ProbeResultCollectionItem,
} from "@enoki/core";
import { z } from "zod";

import { centerErrorMessages, type CenterErrorCode } from "./center.ts";
import type { CliDependencies } from "./edge.ts";
import {
  formatDuration,
  formatLensOutcome,
  formatReading,
  formatTime,
  structuredOutput,
} from "./format.ts";

const probeResultCollectionItemSchema =
  probeResultsCollectionSchema.shape.items.element;

const briefOutputSchema = briefSurfaceSchema.extend({
  probeResults: z.array(probeResultCollectionItemSchema).optional(),
});

const batchSchema = z.object({
  nodes: z.array(
    nodeSurfaceSchema.extend({
      metricWindow: metricWindowSchema.optional(),
      probeResults: z.array(probeResultCollectionItemSchema).optional(),
    }),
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

function formatAlertLine(
  alert: ActiveAlert,
  at: number,
  indent = "  ",
): string {
  const reading =
    alert.reading === undefined ? "" : ` (${formatReading(alert.reading, at)})`;
  const activeFor = formatDuration(Math.max(0, at - alert.activeSince));
  return `${indent}Alert [${alert.severity}] ${alert.alertId}: ${alert.title}${reading} (active ${activeFor})`;
}

function alertInstanceKey(alert: ActiveAlert): string {
  return `${alert.alertKey}\0${alert.subjectNodeId ?? ""}`;
}

function formatProbeOutcome(
  probe: ProbeLink | ProbeResultCollectionItem,
  at: number,
): string {
  if (probe.status === "evaluated") {
    const reading =
      "reading" in probe.verdict ? probe.verdict.reading : undefined;
    return `${probe.verdict.state}${
      reading === undefined ? "" : ` — ${formatReading(reading, at)}`
    }`;
  }
  if (probe.status === "insufficient") {
    return `insufficient (retained from ${formatTime(probe.coverage.retainedFrom)})`;
  }
  return `failed (${probe.error})`;
}

function queryPath(
  path: string,
  options: {
    at?: string | undefined;
    includeHost?: boolean | undefined;
    from?: string | undefined;
    limit?: string | undefined;
    cursor?: string | undefined;
    kind?: string | undefined;
    node?: string | undefined;
    alert?: string | undefined;
    windowSeconds?: string | undefined;
    monthlyResetDayAttr?: string | undefined;
  },
): string {
  const query = new URLSearchParams();
  const {
    at,
    from,
    limit,
    cursor,
    kind,
    node,
    alert,
    windowSeconds,
    monthlyResetDayAttr,
  } = options;
  if (at !== undefined) query.set("at", String(Date.parse(at)));
  if (from !== undefined) query.set("from", String(Date.parse(from)));
  if (options.includeHost) query.set("includeHost", "true");
  if (limit !== undefined) query.set("limit", limit);
  if (cursor !== undefined) query.set("cursor", cursor);
  if (kind !== undefined) query.set("kind", kind);
  if (node !== undefined) query.set("node", node);
  if (alert !== undefined) query.set("alert", alert);
  if (windowSeconds !== undefined) query.set("windowSeconds", windowSeconds);
  if (monthlyResetDayAttr !== undefined)
    query.set("monthlyResetDayAttr", monthlyResetDayAttr);
  return query.size === 0 ? path : `${path}?${query.toString()}`;
}

/** Lists the node's continuous metric catalog in key order, formatted for the selected observation time. */
function metricSummaryLines(
  metrics: readonly MetricCatalogEntry[],
  at: number | undefined,
): string[] {
  if (metrics.length === 0) return [];
  const rows = metrics
    .toSorted((left, right) => left.key.localeCompare(right.key))
    .map(
      ({ key, kind, unit, latest }) =>
        [
          key,
          kind,
          latest === undefined
            ? "—"
            : formatUnitValue(
                latest.value * metricUnitScale(unit),
                metricUnitFormat(unit),
                { at },
              ),
        ] as const,
    );
  const keyWidth = Math.max(...rows.map(([key]) => key.length));
  const kindWidth = Math.max(...rows.map(([, kind]) => kind.length));
  return [
    "  Continuous metrics:",
    ...rows.map(
      ([key, kind, value]) =>
        `    ${key.padEnd(keyWidth)}  ${kind.padEnd(kindWidth)}  ${value}`,
    ),
  ];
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
  for (const [key, detail] of Object.entries(node.collectorErrors ?? {})) {
    const provenance =
      "attributeRevisions" in node
        ? node.attributeRevisions[key]?.provenance
        : undefined;
    lines.push(
      `  Collector error: ${key} — ${detail}${
        provenance === undefined
          ? ""
          : ` (${provenance.observerId}/${provenance.collectorId} at ${formatTime(provenance.observedAt)})`
      }`,
    );
  }
  return lines;
}

function briefLines({
  at,
  lanScopes,
  activeAlerts,
  nodes,
  cases,
  probeLinks = [],
  probeResults = [],
  guardrailScope,
  verdictScope,
}: z.infer<typeof briefOutputSchema>): string[] {
  const lines: string[] = [];
  const described = new Set<string>();
  const displayedProbes = new Set<string>();
  const displayedAlerts = new Set<string>();
  function describe(node: BriefSurface["nodes"][number]): string[] {
    if (described.has(node.nodeId)) return [`  ${node.title}	${node.nodeId}`];
    described.add(node.nodeId);
    const hasGuardrail = Boolean(
      node.guardrail?.pointer.length || node.guardrail?.taboo.length,
    );
    const ownedProbes = probeResults.filter(
      (probe) => probe.ownerNodeId === node.nodeId,
    );
    for (const probe of ownedProbes) {
      displayedProbes.add(probe.probeId);
    }
    for (const alert of node.activeAlerts ?? []) {
      displayedAlerts.add(alertInstanceKey(alert));
    }
    return [
      nodeLine(node),
      ...diagnosticLines(node),
      `  Online state: ${node.onlineState}\tHealth: ${node.nodeIndicator}`,
      ...(node.activeAlerts ?? []).map((alert) => formatAlertLine(alert, at)),
      ...(hasGuardrail
        ? [`  Guardrail scope: ${node.guardrailScope ?? guardrailScope}`]
        : []),
      ...(node.guardrail?.pointer.map((value) => `  Pointer: ${value}`) ?? []),
      ...(node.guardrail?.taboo.map((value) => `  Taboo: ${value}`) ?? []),
      ...ownedProbes.map(
        (probe) =>
          `  Probe ${probe.probeId} (${probe.name}, ${probe.sourceId}${probe.targetId === undefined ? "" : ` → ${probe.targetId}`}): ${formatProbeOutcome(probe, at)}`,
      ),
      ...(node.openCases?.map(
        ({ caseId, title, verdict, verdictScope: scope }) =>
          `  Case ${caseId} (${title}, ${scope ?? verdictScope} verdict): ${verdict}`,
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
  for (const alert of activeAlerts) {
    if (displayedAlerts.has(alertInstanceKey(alert))) continue;
    displayedAlerts.add(alertInstanceKey(alert));
    lines.push(formatAlertLine(alert, at, ""));
  }
  for (const link of probeLinks) {
    if (
      (link.status !== "evaluated" || link.verdict.state !== "up") &&
      !displayedProbes.has(link.probeId)
    ) {
      displayedProbes.add(link.probeId);
      lines.push(
        `Probe ${link.probeId} (${link.name}, ${link.sourceId} → ${link.targetId}): ${formatProbeOutcome(link, at)}`,
      );
    }
  }
  for (const probe of probeResults) {
    if (
      (probe.status !== "evaluated" || probe.verdict.state !== "up") &&
      !displayedProbes.has(probe.probeId)
    ) {
      displayedProbes.add(probe.probeId);
      lines.push(
        `Probe ${probe.probeId} (${probe.name}, ${probe.sourceId}${probe.targetId === undefined ? "" : ` → ${probe.targetId}`}): ${formatProbeOutcome(probe, at)}`,
      );
    }
  }
  const displayedCases = new Set(
    nodes.flatMap(
      ({ openCases }) => openCases?.map(({ caseId }) => caseId) ?? [],
    ),
  );
  for (const {
    caseId,
    title,
    verdict,
    verdictScope: scope,
    archivedAt,
  } of cases) {
    if (archivedAt !== undefined)
      lines.push(`Archived ${caseId} (${title}, ${formatTime(archivedAt)})`);
    else if (!displayedCases.has(caseId))
      lines.push(
        `Case ${caseId} (${title}, ${scope ?? verdictScope} verdict): ${verdict}`,
      );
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
        "Summarize the network, active alerts, probes and troubleshooting knowledge.",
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
                schema: briefOutputSchema,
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
            if (!result.ok) {
              return outcome.failure.centerError({ code: result.code });
            }
            const probeResults = await dependencies.request({
              path: queryPath("/api/probe-results", { at: input.at }),
              method: "GET",
              decode: async (response) =>
                probeResultsCollectionSchema.parse(await response.json()),
            });
            if (!probeResults.ok) {
              return outcome.failure.centerError({ code: probeResults.code });
            }
            return outcome.data.brief({
              ...result.value,
              probeResults: probeResults.value.items,
            });
          },
        });
        return {
          default: "text",
          modes: {
            structured: execution.structured(structuredOutput),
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
            const nodes: z.infer<typeof batchSchema>["nodes"] = [];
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
            const probeResults = await dependencies.request({
              path: queryPath("/api/probe-results", { at: input.at }),
              method: "GET",
              decode: async (response) =>
                probeResultsCollectionSchema.parse(await response.json()),
            });
            if (!probeResults.ok) {
              return outcome.failure.centerError({ code: probeResults.code });
            }
            return outcome.data.nodes({
              nodes: nodes.map((node) => ({
                ...node,
                probeResults:
                  node.lifecycle === "retired"
                    ? []
                    : probeResults.value.items.filter(
                        (probe) =>
                          probe.ownerNodeId === node.nodeId ||
                          probe.sourceId === node.nodeId ||
                          probe.targetId === node.nodeId,
                      ),
              })),
            });
          },
        });
        return {
          default: "text",
          modes: {
            structured: execution.structured(structuredOutput),
            text: execution.text({
              description: "Node identity, status, addresses and attributes",
              success: {
                nodes: ({ nodes }) => {
                  const [first, ...rest] = nodes.flatMap((node) => {
                    const nodeAt = node.at ?? Date.now();
                    const viewBlockLines =
                      (node.lensOutcomes?.length ?? 0) === 0
                        ? []
                        : [
                            "  View blocks:",
                            ...node.lensOutcomes!.flatMap((outcomeItem) => {
                              const [heading, ...details] = formatLensOutcome(
                                outcomeItem,
                                nodeAt,
                              );
                              return [
                                `    ${heading}`,
                                ...details.map((line) => `      ${line}`),
                              ];
                            }),
                          ];
                    return [
                      `${nodeLine(node)}\tOnline state: ${node.onlineState}\tHealth: ${node.nodeIndicator}`,
                      ...(node.activeAlerts ?? []).map((alert) =>
                        formatAlertLine(alert, nodeAt),
                      ),
                      ...(node.retiredAt === undefined
                        ? []
                        : [
                            `  Retired: ${formatTime(node.retiredAt)}${
                              node.snapshotAt === undefined
                                ? ""
                                : ` (snapshot ${formatTime(node.snapshotAt)})`
                            }`,
                          ]),
                      ...diagnosticLines(node),
                      ...(node.probeResults ?? []).map(
                        (probe) =>
                          `  Probe ${probe.probeId} (${probe.name}, ${probe.sourceId}${probe.targetId === undefined ? "" : ` → ${probe.targetId}`}): ${formatProbeOutcome(probe, nodeAt)}`,
                      ),
                      ...viewBlockLines,
                      ...Object.entries(node.attributes)
                        .filter(
                          ([key]) =>
                            !Object.hasOwn(node.collectorErrors ?? {}, key),
                        )
                        .map(([key, value]) => `  ${key}: ${String(value)}`),
                      ...metricSummaryLines(node.metrics ?? [], node.at),
                      ...(node.metricWindow === undefined
                        ? []
                        : metricLines(node.metricWindow)),
                    ];
                  });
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
      fields: {
        ...timeFields,
        limit: {
          kind: "valueOption",
          longOption: "--limit",
          placeholder: "count",
          description: "Maximum number of events per page (1-1000)",
        },
        cursor: {
          kind: "valueOption",
          longOption: "--cursor",
          placeholder: "token",
          description: "Pagination cursor from a previous timeline response",
        },
        kind: {
          kind: "valueOption",
          longOption: "--kind",
          placeholder: "kind",
          description: "Filter by timeline event kind",
        },
        node: {
          kind: "valueOption",
          longOption: "--node",
          placeholder: "node",
          description: "Filter by node ID, observer ID, or title",
        },
        alert: {
          kind: "valueOption",
          longOption: "--alert",
          placeholder: "alert-id",
          description: "Filter transition events by alert ID",
        },
      },
      input: z.object({
        at: isoTime.optional(),
        from: isoTime.optional(),
        limit: z
          .string()
          .regex(/^[1-9]\d*$/u)
          .optional(),
        cursor: z.string().min(1).optional(),
        kind: timelineEventKindSchema.optional(),
        node: z.string().min(1).optional(),
        alert: z.string().min(1).optional(),
      }),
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
            structured: execution.structured(structuredOutput),
            text: execution.text({
              description: "Timeline events in observation order",
              success: {
                timeline: ({ events, nextCursor }) => {
                  const lines = events.map((event) => {
                    const time = formatTime(event.observedAt);
                    if (event.kind === "disconnectionRecord")
                      return `${time}\t${event.observerId}\tConnection recovered (since ${formatTime(event.startedAt)})\t${event.snapshotSummary.entries} snapshot entries (${event.snapshotSummary.bytes} bytes)`;
                    if (event.kind === "caseArchived")
                      return `${time}\t${event.caseId}\tCase archived: ${event.title}\t${event.verdict}`;
                    if (event.kind === "nodeRetired")
                      return `${time}\t${event.nodeId}\tNode retired: ${event.title}${event.rebindTo === undefined ? "" : ` → ${event.rebindTo}`}`;
                    if (event.kind === "transitionEvent") {
                      const suffix =
                        event.suppressedReason === undefined
                          ? ""
                          : `\t(${event.suppressedReason})`;
                      return `${time}\t${event.subjectNodeId ?? "global"}\t${event.title}\t${event.fromState} → ${event.toState}\t${event.cause}${suffix}`;
                    }
                    const previous = event.revision.previousValue;
                    const { observerId, collectorId } =
                      event.revision.provenance;
                    return `${time}\t${event.nodeId}\t${event.key}\t${previous === undefined ? "" : `${JSON.stringify(previous)} → `}${JSON.stringify(event.revision.value)}\t${observerId}/${collectorId}`;
                  });
                  if (nextCursor !== undefined)
                    lines.push(`Next cursor: ${nextCursor}`);
                  const [first, ...rest] = lines;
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

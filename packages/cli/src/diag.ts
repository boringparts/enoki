import { text, type DefineCli } from "@boringparts/cli-contract";
import {
  diagnosticsSnapshotSchema,
  type DiagnosticsEntry,
  type DiagnosticsSnapshot,
} from "@enoki/core";
import { z } from "zod";

import { centerErrorMessages, type CenterErrorCode } from "./center.ts";
import type { CliDependencies } from "./edge.ts";
import {
  formatBytes,
  formatTable,
  formatTime,
  structuredOutput,
} from "./format.ts";

const failures = {
  centerError: {
    description: "The center could not read diagnostics",
    exitCode: 1,
    schema: z.object({
      code: z.enum(Object.keys(centerErrorMessages) as CenterErrorCode[]),
    }),
  },
};

function formatMs(ms: number): string {
  return `${ms.toFixed(1)} ms`;
}

function formatStatTriplet(
  stats: DiagnosticsEntry["stats"]["durationMs"],
  formatter: (value: number) => string,
): string {
  return `${formatter(stats.last)} / ${formatter(stats.p95)} / ${formatter(stats.max)}`;
}

function renderRuleLeaderboard(entries: readonly DiagnosticsEntry[]): string[] {
  const rules = entries.filter((entry) => entry.category === "rule");
  if (rules.length === 0) {
    return ["Rule evaluations: none recorded"];
  }
  return [
    "Rule evaluations (sorted by cost):",
    ...formatTable(
      [
        { title: "Kind" },
        { title: "Rule" },
        { title: "Calls", align: "right" },
        { title: "Errors", align: "right" },
        { title: "Rejected", align: "right" },
        { title: "Duration (last/p95/max)", align: "right" },
        { title: "Steps (last/p95/max)", align: "right" },
        { title: "DB reads", align: "right" },
      ],
      rules.map((entry) => [
        entry.ruleKind ?? "-",
        entry.ruleId ?? entry.key,
        String(entry.stats.calls),
        String(entry.stats.errors),
        formatStatTriplet(entry.stats.durationMs, formatMs),
        formatStatTriplet(entry.stats.steps, (v) => String(Math.round(v))),
        String(entry.stats.dbReads),
      ]),
      "  ",
    ),
  ];
}

function renderSnapshotCache(entries: readonly DiagnosticsEntry[]): string[] {
  const cache = entries.find((entry) => entry.category === "snapshot");
  if (cache === undefined) {
    return ["Snapshot cache: no reads recorded"];
  }
  const hits = cache.counters.hits ?? 0;
  const misses = cache.counters.misses ?? 0;
  const total = hits + misses;
  const rate = total === 0 ? "—" : `${((hits / total) * 100).toFixed(1)}%`;
  return [
    "Snapshot cache:",
    ...formatTable(
      [
        { title: "Hits", align: "right" },
        { title: "Misses", align: "right" },
        { title: "Hit rate", align: "right" },
      ],
      [[String(hits), String(misses), rate]],
      "  ",
    ),
  ];
}

function renderCatchup(entries: readonly DiagnosticsEntry[]): string[] {
  const catchup = entries.find((entry) => entry.category === "catchup");
  if (catchup === undefined) {
    return ["Async backfill catchup: idle (no queued or completed slices)"];
  }
  const depth = catchup.gauges.depth ?? 0;
  const bytes = catchup.gauges.bytes ?? 0;
  const oldestAt = catchup.gauges.oldestAt;
  const oldest =
    oldestAt === undefined || oldestAt <= 0 ? "—" : formatTime(oldestAt);
  return [
    "Async backfill catchup:",
    ...formatTable(
      [
        { title: "Queue depth", align: "right" },
        { title: "Queued bytes", align: "right" },
        { title: "Oldest pending" },
        { title: "Slices", align: "right" },
        { title: "Errors", align: "right" },
        { title: "Rejected", align: "right" },
        { title: "Duration (last/p95/max)", align: "right" },
      ],
      [
        [
          String(depth),
          formatBytes(bytes),
          oldest,
          String(catchup.stats.calls),
          String(catchup.stats.errors),
          String(catchup.counters.rejected ?? 0),
          formatStatTriplet(catchup.stats.durationMs, formatMs),
        ],
      ],
      "  ",
    ),
  ];
}

function renderNotifications(entries: readonly DiagnosticsEntry[]): string[] {
  const outbox = entries.find((entry) => entry.category === "outbox");
  const deliveries = entries.filter((entry) => entry.category === "delivery");
  if (outbox === undefined && deliveries.length === 0) {
    return ["Notification outbox & delivery: no activity recorded"];
  }
  const lines: string[] = ["Notification outbox & delivery:"];
  if (outbox !== undefined) {
    const depth = outbox.gauges.depth ?? 0;
    const enqueued = outbox.counters.enqueued ?? 0;
    const suppressed = outbox.counters.suppressed ?? 0;
    const oldestAt = outbox.gauges.oldestAt;
    const oldest =
      oldestAt === undefined || oldestAt <= 0 ? "—" : formatTime(oldestAt);
    lines.push(
      ...formatTable(
        [
          { title: "Outbox depth", align: "right" },
          { title: "Oldest pending" },
          { title: "Enqueued", align: "right" },
          { title: "Suppressed", align: "right" },
          { title: "Errors", align: "right" },
        ],
        [
          [
            String(depth),
            oldest,
            String(enqueued),
            String(suppressed),
            String(outbox.stats.errors),
          ],
        ],
        "  ",
      ),
    );
  }
  if (deliveries.length > 0) {
    lines.push(
      ...formatTable(
        [
          { title: "Sink" },
          { title: "Delivered", align: "right" },
          { title: "Failed", align: "right" },
          { title: "Calls", align: "right" },
          { title: "Duration (last/p95/max)", align: "right" },
        ],
        deliveries.map((entry) => [
          entry.key.startsWith("delivery:")
            ? entry.key.slice("delivery:".length)
            : entry.key,
          String(entry.counters.delivered ?? 0),
          String(entry.counters.failed ?? entry.stats.errors),
          String(entry.stats.calls),
          formatStatTriplet(entry.stats.durationMs, formatMs),
        ]),
        "  ",
      ),
    );
  }
  return lines;
}

function renderEdgeAgents(
  edgeAgents: DiagnosticsSnapshot["edgeAgents"],
): string[] {
  if (edgeAgents.length === 0) {
    return ["Online edge self-observation: no online edge agents"];
  }
  const collectorRows = edgeAgents.flatMap((agent) =>
    agent.collectors.map((collector) => [
      `${agent.title} (${agent.nodeId})`,
      collector.collectorId,
      formatMs(collector.durationMs),
      collector.steps === undefined ? "—" : String(collector.steps),
      formatTime(collector.observedAt),
    ]),
  );
  return [
    "Online edge self-observation:",
    ...formatTable(
      [
        { title: "Node" },
        { title: "Observer" },
        { title: "Backlog", align: "right" },
        { title: "Backlog bytes", align: "right" },
        { title: "Last RTT", align: "right" },
        { title: "Last upload" },
      ],
      edgeAgents.map((agent) => [
        `${agent.title} (${agent.nodeId})`,
        agent.observerId,
        agent.bufferBacklogCount === undefined
          ? "—"
          : String(agent.bufferBacklogCount),
        agent.bufferBacklogBytes === undefined
          ? "—"
          : formatBytes(agent.bufferBacklogBytes),
        agent.lastUploadRttMs === undefined
          ? "—"
          : formatMs(agent.lastUploadRttMs),
        agent.lastUploadSuccessAt === undefined
          ? "—"
          : formatTime(agent.lastUploadSuccessAt),
      ]),
      "  ",
    ),
    ...(collectorRows.length === 0
      ? []
      : [
          "Edge collectors:",
          ...formatTable(
            [
              { title: "Node" },
              { title: "Collector" },
              { title: "Duration", align: "right" },
              { title: "Steps", align: "right" },
              { title: "Observed at" },
            ],
            collectorRows,
            "  ",
          ),
        ]),
  ];
}

function renderDiagnosticsLines(snapshot: DiagnosticsSnapshot): string[] {
  return [
    `Diagnostics snapshot at ${formatTime(snapshot.generatedAt)}`,
    ...renderRuleLeaderboard(snapshot.entries),
    ...renderSnapshotCache(snapshot.entries),
    ...renderCatchup(snapshot.entries),
    ...renderNotifications(snapshot.entries),
    ...renderEdgeAgents(snapshot.edgeAgents),
  ];
}

export function diagCommands(define: DefineCli<CliDependencies>) {
  return {
    ...define.command("diag")({
      kind: "command",
      parent: "cli",
      name: "diag",
      description:
        "Inspect rule costs, caches, catchup queue, notifications, and edge self-observations.",
      input: z.object({}),
      examples: [{ input: {} }],
      outputs: (mode) => {
        const execution = mode.atomic({
          success: {
            kind: "data",
            variants: {
              diagnostics: {
                description: "Center self-observation diagnostics snapshot",
                exitCode: 0,
                schema: diagnosticsSnapshotSchema,
              },
            },
          },
          failures,
          async handler({ dependencies, outcome }) {
            const result = await dependencies.request({
              method: "GET",
              path: "/api/diagnostics",
              decode: async (response) =>
                diagnosticsSnapshotSchema.parse(await response.json()),
            });
            return result.ok
              ? outcome.data.diagnostics(result.value)
              : outcome.failure.centerError({ code: result.code });
          },
        });
        return {
          default: "text",
          modes: {
            text: execution.text({
              description: "Aligned diagnostics summary tables",
              success: {
                diagnostics: (snapshot) => {
                  const [first, ...rest] = renderDiagnosticsLines(snapshot);
                  return first === undefined
                    ? text.line("No diagnostics available")
                    : text.lines([first, ...rest]);
                },
              },
              failures: {
                centerError: ({ code }) => text.line(centerErrorMessages[code]),
              },
            }),
            json: execution.structured(structuredOutput),
            structured: execution.structured(structuredOutput),
          },
        };
      },
    }),
  };
}

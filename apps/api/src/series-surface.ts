import {
  fallbackGroups,
  projectCharts,
  type LensCardOutcome,
  type MetricReading,
  type MetricWindow,
  type NodeSurface,
  type SeriesSurface,
  type ViewBlock,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";

import type { QueryContext } from "./rule-data.ts";

export type SeriesSpec = Extract<ViewBlock, { kind: "series" }>;

const dayMs = 86_400_000;

export function seriesWindowFrom(at: number): number {
  return Math.max(-8_640_000_000_000_000, at - dayMs);
}

/** Extracts a hydratable series specification from an available or partial-series lens outcome. */
export function seriesSpecFromOutcome(
  outcome: LensCardOutcome,
): SeriesSpec | undefined {
  if (outcome.status === "available" && outcome.block.kind === "series") {
    return outcome.block;
  }
  if (
    outcome.status === "insufficient" &&
    outcome.kind === "series" &&
    outcome.partial?.lines !== undefined &&
    outcome.partial.lines.length > 0
  ) {
    return {
      kind: "series",
      lensId: outcome.lensId,
      blockId: outcome.blockId,
      title: outcome.title,
      unit: outcome.partial.unit ?? "count",
      stale: outcome.stale ?? false,
      ...(outcome.partial.mode === undefined
        ? {}
        : { mode: outcome.partial.mode }),
      lines: outcome.partial.lines,
    };
  }
  return undefined;
}

/** Hydrates one series block using the shared 24h metric window and gap rules. */
export function hydrateSeriesBlock(
  database: CenterDatabase,
  block: SeriesSpec,
  at: number,
  now: number,
  query?: QueryContext,
): SeriesSurface {
  const from = seriesWindowFrom(at);
  const windows = new Map<string, MetricWindow | undefined>();
  for (const { nodeId, metricKey } of block.lines) {
    const key = JSON.stringify([nodeId, metricKey]);
    if (!windows.has(key))
      windows.set(
        key,
        query !== undefined
          ? query.readMetricWindow(nodeId, metricKey, from)
          : database.readMetricWindow(nodeId, metricKey, { from, at, now }),
      );
  }
  return projectCharts([block], [], windows).series[0]!;
}

/** Reads each window once, including references shared by lenses and fallback series. */
export function readCharts(
  database: CenterDatabase,
  nodes: readonly NodeSurface[],
  blocks: readonly SeriesSpec[],
  consumed: ReadonlyMap<string, ReadonlySet<string>>,
  at: number,
  now: number,
  global = false,
  query?: QueryContext,
) {
  const latest = new Map<string, readonly MetricReading[]>(
    nodes.map((node) => [
      node.nodeId,
      query !== undefined
        ? query.readLatestMetrics(node.nodeId)
        : database.readLatestMetrics(node.nodeId, at, now),
    ]),
  );
  const groups = fallbackGroups(nodes, latest, consumed, at, global);
  const windows = new Map<string, MetricWindow | undefined>();
  const from = seriesWindowFrom(at);
  for (const block of [...blocks, ...groups.flatMap((group) => group.series)]) {
    if (block.kind !== "series") continue;
    for (const { nodeId, metricKey } of block.lines) {
      const key = JSON.stringify([nodeId, metricKey]);
      if (!windows.has(key))
        windows.set(
          key,
          query !== undefined
            ? query.readMetricWindow(nodeId, metricKey, from)
            : database.readMetricWindow(nodeId, metricKey, { from, at, now }),
        );
    }
  }
  return projectCharts(blocks, groups, windows);
}

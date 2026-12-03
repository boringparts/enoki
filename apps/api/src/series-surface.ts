import {
  fallbackGroups,
  projectCharts,
  type NodeSurface,
  type SeriesSurface,
  type ViewBlock,
  type MetricWindow,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";

/** Hydrates one series block using the shared 24h metric window and gap rules. */
export function hydrateSeriesBlock(
  database: CenterDatabase,
  block: Extract<ViewBlock, { kind: "series" }>,
  at: number,
  now: number,
): SeriesSurface {
  const bounds = {
    from: Math.max(-8_640_000_000_000_000, at - 86_400_000),
    at,
    now,
  };
  const windows = new Map<string, MetricWindow | undefined>();
  for (const { nodeId, metricKey } of block.lines) {
    const key = JSON.stringify([nodeId, metricKey]);
    if (!windows.has(key))
      windows.set(key, database.readMetricWindow(nodeId, metricKey, bounds));
  }
  return projectCharts([block], [], windows).series[0]!;
}

/** Reads each window once, including references shared by lenses and fallback series. */
export function readCharts(
  database: CenterDatabase,
  nodes: readonly NodeSurface[],
  blocks: readonly ViewBlock[],
  consumed: ReadonlyMap<string, ReadonlySet<string>>,
  at: number,
  now: number,
  global = false,
) {
  const latest = new Map(
    nodes.map((node) => [
      node.nodeId,
      database.readLatestMetrics(node.nodeId, at, now),
    ]),
  );
  const groups = fallbackGroups(nodes, latest, consumed, at, global);
  const windows = new Map<string, MetricWindow | undefined>();
  const bounds = {
    from: Math.max(-8_640_000_000_000_000, at - 86_400_000),
    at,
    now,
  };
  for (const block of [...blocks, ...groups.flatMap((group) => group.series)]) {
    if (block.kind !== "series") continue;
    for (const { nodeId, metricKey } of block.lines) {
      const key = JSON.stringify([nodeId, metricKey]);
      if (!windows.has(key))
        windows.set(key, database.readMetricWindow(nodeId, metricKey, bounds));
    }
  }
  return projectCharts(blocks, groups, windows);
}

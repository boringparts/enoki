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

/** Projects a transitional top-level SeriesSurface directly from an already-hydrated lens outcome with zero DB reads. */
export function seriesSurfaceFromOutcome(
  outcome: LensCardOutcome,
): SeriesSurface | undefined {
  let block: SeriesSpec | undefined;
  if (outcome.status === "available" && outcome.block.kind === "series") {
    block = outcome.block;
  } else if (
    outcome.status === "insufficient" &&
    outcome.kind === "series" &&
    outcome.partial?.lines !== undefined &&
    outcome.partial.lines.length > 0
  ) {
    block = {
      kind: "series",
      lensId: outcome.lensId,
      blockId: outcome.blockId,
      title: outcome.title,
      unit: outcome.partial.unit ?? "count",
      stale: outcome.stale ?? false,
      ...(outcome.partial.windowSeconds === undefined
        ? {}
        : { windowSeconds: outcome.partial.windowSeconds }),
      ...(outcome.partial.bucketSeconds === undefined
        ? {}
        : { bucketSeconds: outcome.partial.bucketSeconds }),
      ...(outcome.partial.relation === undefined
        ? {}
        : { relation: outcome.partial.relation }),
      ...(outcome.partial.capacity === undefined
        ? {}
        : { capacity: outcome.partial.capacity }),
      ...(outcome.partial.from === undefined
        ? {}
        : { from: outcome.partial.from }),
      ...(outcome.partial.to === undefined ? {} : { to: outcome.partial.to }),
      lines: outcome.partial.lines,
    };
  }
  if (block === undefined) return undefined;
  return {
    ...block,
    lines: block.lines.map(({ buckets, points, ...line }) => ({
      ...line,
      points:
        points ??
        (buckets === undefined
          ? []
          : buckets.map(([bFrom, _bTo, value]): [number, number | null] => [
              bFrom,
              value,
            ])),
    })),
  };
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

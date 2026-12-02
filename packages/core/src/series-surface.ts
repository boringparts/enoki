import type {
  FallbackMetricGroup,
  SeriesSurface,
  ViewBlock,
} from "./lenses.ts";
import type { MetricReading, MetricWindow } from "./metrics.ts";
import type { NodeSurface } from "./surfaces.ts";

type Series = Extract<ViewBlock, { kind: "series" }>;
type Line = Series["lines"][number];
type Point = SeriesSurface["lines"][number]["points"][number];

const hourSeconds = 3600;

/** Shows gaps between retained samples and uses the same counter increments as metric windows. */
export function seriesPoints(
  window: MetricWindow,
  transform: Line["transform"] = "raw",
): Point[] {
  const points = new Map<number, number | null>();
  let total = 0;
  let previousAt: number | undefined;
  for (const { from, to } of window.gaps) {
    if (from > window.from && to < window.to) points.set((from + to) / 2, null);
  }
  for (const segment of window.segments) {
    for (const point of segment.points) {
      const raw = "observedAt" in point;
      const at = raw ? point.observedAt : point.from + hourSeconds * 1000;
      let value: number | undefined;
      if (transform === "raw") {
        value = raw ? point.value : point.avg;
      } else if (window.kind === "counter") {
        if (transform === "cumulative_delta") {
          if (point.delta !== undefined) total += point.delta;
          value = point.delta !== undefined ? total : undefined;
        } else if (point.delta !== undefined) {
          const interval = !raw
            ? hourSeconds
            : previousAt === undefined
              ? 0
              : (at - previousAt) / 1000;
          if (interval > 0) value = point.delta / interval;
        }
      }
      points.set(
        at,
        value !== undefined && Number.isFinite(value) ? value : null,
      );
      previousAt = at;
    }
  }
  return [...points].sort(([a], [b]) => a - b);
}

/** Each unconsumed metric becomes a series in the group for its owner and key prefix. */
export function fallbackGroups(
  nodes: readonly NodeSurface[],
  latest: ReadonlyMap<string, readonly MetricReading[]>,
  consumed: ReadonlyMap<string, ReadonlySet<string>>,
  at: number,
  global: boolean,
) {
  const groups = new Map<
    string,
    { groupId: string; title: string; series: Series[] }
  >();
  for (const node of nodes) {
    for (const metric of latest.get(node.nodeId) ?? []) {
      if (consumed.get(node.nodeId)?.has(metric.key)) continue;
      const prefix = metric.key.split(".", 1)[0]!;
      const groupId = JSON.stringify([node.nodeId, prefix]);
      const title = global ? `${node.title} · ${prefix}` : prefix;
      const group = groups.get(groupId) ?? { groupId, title, series: [] };
      group.series.push({
        kind: "series",
        blockId: JSON.stringify([node.nodeId, metric.key]),
        title: metric.key,
        unit: metric.unit,
        stale: node.onlineState !== "up" || at - metric.observedAt > 300_000,
        lines: [
          {
            label: metric.key,
            nodeId: node.nodeId,
            metricKey: metric.key,
            transform: metric.kind === "counter" ? "cumulative_delta" : "raw",
          },
        ],
      });
      groups.set(groupId, group);
    }
  }
  return [...groups.values()];
}

export function projectCharts(
  blocks: readonly ViewBlock[],
  groups: ReturnType<typeof fallbackGroups>,
  windows: ReadonlyMap<string, MetricWindow | undefined>,
) {
  function hydrate({ lines, ...block }: Series): SeriesSurface {
    return {
      ...block,
      lines: lines.map((line) => {
        const window = windows.get(
          JSON.stringify([line.nodeId, line.metricKey]),
        );
        return {
          ...line,
          points:
            window === undefined ? [] : seriesPoints(window, line.transform),
        };
      }),
    };
  }
  const fallbackMetrics: FallbackMetricGroup[] = [];
  for (const group of groups) {
    const series = group.series
      .map(hydrate)
      .filter((chart) =>
        chart.lines.some((line) =>
          line.points.some(([, value]) => value !== null),
        ),
      );
    if (series.length) fallbackMetrics.push({ ...group, series });
  }
  return {
    series: blocks.filter((block) => block.kind === "series").map(hydrate),
    fallbackMetrics,
  };
}

/** Charts a user-selected metric window using the same point and gap rules as lens series. */
export function projectMetricWindowSurface(
  nodeId: string,
  result: MetricWindow,
  at: number,
) {
  return {
    ...result,
    series: {
      kind: "series" as const,
      blockId: JSON.stringify([nodeId, result.key, "window"]),
      title: result.key,
      unit: result.unit,
      stale: result.latestAt !== undefined && at - result.latestAt > 300_000,
      lines: [
        {
          label: result.key,
          nodeId: nodeId,
          metricKey: result.key,
          points: seriesPoints(
            result,
            result.kind === "counter" ? "cumulative_delta" : "raw",
          ),
        },
      ],
    },
  };
}

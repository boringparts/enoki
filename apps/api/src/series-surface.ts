import type {
  FallbackMetricGroup,
  MetricWindow,
  NodeSurface,
  SeriesSurface,
  ViewBlock,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";

type Series = Extract<ViewBlock, { kind: "series" }>;
type Line = Series["lines"][number];
type Point = SeriesSurface["lines"][number]["points"][number];

const dayMs = 86_400_000;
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

/** Resolves all bindings in the whiteboard together and shares each distinct window. */
export function createSeriesSurface(
  database: CenterDatabase,
  at: number,
  now: number,
) {
  const bounds = {
    from: Math.max(-8_640_000_000_000_000, at - dayMs),
    at,
    now,
  };
  const cache = new Map<string, MetricWindow | undefined>();
  function hydrate({ lines, ...block }: Series): SeriesSurface {
    return {
      ...block,
      lines: lines.map((line) => {
        const key = JSON.stringify([line.nodeId, line.metricKey]);
        if (!cache.has(key))
          cache.set(
            key,
            database.readMetricWindow(line.nodeId, line.metricKey, bounds),
          );
        const window = cache.get(key);
        return {
          ...line,
          points:
            window === undefined ? [] : seriesPoints(window, line.transform),
        };
      }),
    };
  }
  return {
    resolve: (blocks: ViewBlock[]): SeriesSurface[] =>
      blocks.filter((block) => block.kind === "series").map(hydrate),
    fallback(
      nodes: readonly NodeSurface[],
      consumed: ReadonlyMap<string, ReadonlySet<string>>,
      global = false,
    ): FallbackMetricGroup[] {
      const groups = new Map<string, FallbackMetricGroup>();
      for (const node of nodes) {
        const used = consumed.get(node.nodeId);
        for (const metric of database.readLatestMetrics(node.nodeId, at, now)) {
          if (used?.has(metric.key)) continue;
          const [prefix] = metric.key.split(".", 1);
          const groupId = JSON.stringify([node.nodeId, prefix]);
          const title = global ? `${node.title} · ${prefix}` : prefix!;
          const group = groups.get(groupId) ?? { groupId, title, series: [] };
          const chart = hydrate({
            kind: "series",
            blockId: JSON.stringify([node.nodeId, metric.key]),
            title: metric.key,
            unit: metric.unit,
            stale:
              node.healthState !== "up" || at - metric.observedAt > 300_000,
            lines: [
              {
                label: metric.key,
                nodeId: node.nodeId,
                metricKey: metric.key,
                transform:
                  metric.kind === "counter" ? "cumulative_delta" : "raw",
              },
            ],
          });
          if (
            chart.lines.some(({ points }) =>
              points.some(([, value]) => value !== null),
            )
          ) {
            group.series.push(chart);
            groups.set(groupId, group);
          }
        }
      }
      return [...groups.values()];
    },
  };
}

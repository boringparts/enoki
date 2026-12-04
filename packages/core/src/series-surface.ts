import type {
  FallbackMetricGroup,
  SeriesSurface,
  SeriesTransform,
  ViewBlock,
} from "./lenses.ts";
import type { MetricReading, MetricWindow } from "./metrics.ts";
import type { MetricUnit } from "./observation-envelope.ts";
import type { NodeSurface } from "./surfaces.ts";

type Series = Extract<ViewBlock, { kind: "series" }>;
type Line = Series["lines"][number];
type Point = SeriesSurface["lines"][number]["points"][number];
export type SeriesBucket = [number, number, number | null];

export type MetricSeriesData = {
  readonly key: string;
  readonly kind: "gauge" | "counter";
  readonly unit: MetricUnit;
  readonly from: number;
  readonly to: number;
  readonly status: "available" | "insufficient";
  readonly latestAt?: number;
  readonly delta?: number;
  readonly hours: ReadonlyArray<{
    readonly from: number;
    readonly avg?: number;
    readonly delta?: number;
  }>;
  readonly samples: ReadonlyArray<{
    readonly observedAt: number;
    readonly value: number;
    readonly delta?: number;
  }>;
  readonly gaps: ReadonlyArray<{ readonly from: number; readonly to: number }>;
};

const hourSeconds = 3600;
const hourMs = hourSeconds * 1000;

function computeSeriesPoints(
  kind: "gauge" | "counter",
  from: number,
  to: number,
  gaps: ReadonlyArray<{ readonly from: number; readonly to: number }>,
  hours: ReadonlyArray<{
    readonly from: number;
    readonly avg?: number;
    readonly delta?: number;
  }>,
  samples: ReadonlyArray<{
    readonly observedAt: number;
    readonly value: number;
    readonly delta?: number;
  }>,
  transform: SeriesTransform = "raw",
  scale = 1,
): Point[] {
  const points = new Map<number, number | null>();
  let total = 0;
  let previousAt: number | undefined;
  for (const gap of gaps) {
    if (gap.from > from && gap.to < to) {
      points.set((gap.from + gap.to) / 2, null);
    }
  }

  function applySample(
    at: number,
    isRaw: boolean,
    rawVal: number | undefined,
    delta: number | undefined,
  ): void {
    let value: number | undefined;
    if (transform === "raw") {
      value = rawVal;
    } else if (kind === "counter") {
      if (transform === "cumulative_delta") {
        if (delta !== undefined) total += delta;
        value = delta !== undefined ? total : undefined;
      } else if (transform === "delta") {
        value = delta;
      } else if (delta !== undefined) {
        const interval = !isRaw
          ? hourSeconds
          : previousAt === undefined
            ? 0
            : (at - previousAt) / 1000;
        if (interval > 0) value = delta / interval;
      }
    }
    const scaled =
      value !== undefined && Number.isFinite(value) ? value * scale : null;
    points.set(at, scaled !== null && Number.isFinite(scaled) ? scaled : null);
    previousAt = at;
  }

  for (const hour of hours) {
    applySample(hour.from + hourMs, false, hour.avg, hour.delta);
  }
  for (const sample of samples) {
    applySample(sample.observedAt, true, sample.value, sample.delta);
  }
  return [...points].sort(([a], [b]) => a - b);
}

/** Shows gaps between retained samples and uses the same counter increments as metric windows. */
export function seriesPoints(
  window: MetricWindow,
  transform: Line["transform"] = "raw",
  scale = 1,
): Point[] {
  const hours: Array<{ from: number; avg?: number; delta?: number }> = [];
  const samples: Array<{ observedAt: number; value: number; delta?: number }> =
    [];
  for (const segment of window.segments) {
    if (segment.granularity === "hour") {
      for (const point of segment.points) {
        hours.push({
          from: point.from,
          ...(point.avg === undefined ? {} : { avg: point.avg }),
          ...(point.delta === undefined ? {} : { delta: point.delta }),
        });
      }
    } else {
      for (const point of segment.points) {
        samples.push({
          observedAt: point.observedAt,
          value: point.value,
          ...(point.delta === undefined ? {} : { delta: point.delta }),
        });
      }
    }
  }
  return computeSeriesPoints(
    window.kind,
    window.from,
    window.to,
    window.gaps,
    hours,
    samples,
    transform,
    scale,
  );
}

/** Projects unbucketed points from lightweight MetricSeriesData without sampleRef overhead. */
export function hydrateSeriesPoints(
  data: MetricSeriesData,
  transform: Line["transform"] = "raw",
  scale = 1,
): Point[] {
  return computeSeriesPoints(
    data.kind,
    data.from,
    data.to,
    data.gaps,
    data.hours,
    data.samples,
    transform,
    scale,
  );
}

/** Builds empty null buckets for [from, to] aligned backward from `to`. */
export function buildEmptySeriesBuckets(
  from: number,
  to: number,
  bucketSeconds: number,
): SeriesBucket[] {
  const bucketMs = bucketSeconds * 1000;
  const count = Math.max(1, Math.ceil((to - from) / bucketMs));
  const origin = to - count * bucketMs;
  const buckets = Array.from({ length: count }, (_, i): SeriesBucket => [
    Math.max(from, origin + i * bucketMs),
    origin + (i + 1) * bucketMs,
    null,
  ]);
  return buckets;
}

/** Streams raw samples and legacy hours into fixed-width buckets over half-open (bFrom, bTo] intervals. */
export function createSeriesBucketAggregator(options: {
  from: number;
  to: number;
  bucketSeconds: number;
  kind: "gauge" | "counter";
  transform?: SeriesTransform;
  scale?: number;
}) {
  const {
    from,
    to,
    bucketSeconds,
    kind,
    transform = "raw",
    scale = 1,
  } = options;
  const bucketMs = bucketSeconds * 1000;
  const count = Math.max(1, Math.ceil((to - from) / bucketMs));
  const origin = to - count * bucketMs;
  const values = new Float64Array(count);
  const counts = new Uint32Array(count);

  function bucketIndex(observedAt: number): number {
    if (observedAt <= from || observedAt > to) return -1;
    return Math.min(
      count - 1,
      Math.max(0, Math.ceil((observedAt - origin) / bucketMs) - 1),
    );
  }

  return {
    pushSample(observedAt: number, value: number, delta?: number): void {
      const idx = bucketIndex(observedAt);
      if (idx < 0) return;
      if (transform === "raw") {
        if (!Number.isFinite(value)) return;
        values[idx] = values[idx]! + value;
        counts[idx] = counts[idx]! + 1;
        return;
      }
      if (kind === "counter" && delta !== undefined && Number.isFinite(delta)) {
        values[idx] = values[idx]! + delta;
        counts[idx] = counts[idx]! + 1;
      }
    },
    pushHour(
      hourFrom: number,
      hourCount: number,
      avg?: number,
      delta?: number,
    ): void {
      // Sub-hourly buckets cannot be reconstructed from legacy hourly summaries.
      if (bucketSeconds < hourSeconds) return;
      const idx = bucketIndex(hourFrom + hourMs);
      if (idx < 0) return;
      if (
        transform === "raw" &&
        kind === "gauge" &&
        avg !== undefined &&
        Number.isFinite(avg)
      ) {
        const weight = Math.max(1, hourCount);
        values[idx] = values[idx]! + avg * weight;
        counts[idx] = counts[idx]! + weight;
      } else if (
        transform !== "raw" &&
        kind === "counter" &&
        delta !== undefined &&
        Number.isFinite(delta)
      ) {
        values[idx] = values[idx]! + delta;
        counts[idx] = counts[idx]! + 1;
      }
    },
    finish(): {
      buckets: SeriesBucket[];
      hasValues: boolean;
      hasAnyDelta: boolean;
    } {
      const buckets: SeriesBucket[] = Array.from({ length: count }, (_, i) => [
        Math.max(from, origin + i * bucketMs),
        origin + (i + 1) * bucketMs,
        null,
      ]);
      let runningDelta = 0;
      let hasValues = false;
      let hasAnyDelta = false;
      for (let i = 0; i < count; i++) {
        const bFrom = Math.max(from, origin + i * bucketMs);
        const bTo = origin + (i + 1) * bucketMs;
        let val: number | null = null;
        const n = counts[i]!;
        if (n > 0) {
          if (transform === "raw") {
            val = (values[i]! / n) * scale;
          } else if (kind === "counter") {
            const bucketDelta = values[i]!;
            hasAnyDelta = true;
            if (transform === "delta") {
              val = bucketDelta * scale;
            } else if (transform === "rate") {
              const durationSeconds = (bTo - bFrom) / 1000;
              if (durationSeconds > 0)
                val = (bucketDelta / durationSeconds) * scale;
            } else if (transform === "cumulative_delta") {
              runningDelta += bucketDelta;
              val = runningDelta * scale;
            }
          }
        }
        if (val !== null && Number.isFinite(val)) {
          hasValues = true;
          buckets[i] = [bFrom, bTo, val];
        } else {
          buckets[i] = [bFrom, bTo, null];
        }
      }
      return { buckets, hasValues, hasAnyDelta };
    },
  };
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
            window === undefined
              ? []
              : seriesPoints(window, line.transform, line.scale),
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

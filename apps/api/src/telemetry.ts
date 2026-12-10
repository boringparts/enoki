import type {
  DiagnosticsEntry,
  DiagnosticsSnapshot,
  TelemetryCategory,
  TelemetryEntryStats,
  TelemetryRuleKind,
  TelemetryStats,
} from "@enoki/core";

/**
 * Identity of one bounded telemetry aggregate.
 *
 * Rule scopes use `key: "${ruleKind}:${ruleId}"`; operations without a rule
 * identity (ingest, catch-up, snapshot cache, outbox, delivery) use a stable
 * operation name. `nodeId` is metadata for the most recent sample and is not
 * part of the key, so per-node rules never evict the rest of the registry.
 */
export type TelemetryScope = {
  readonly category: TelemetryCategory;
  readonly key: string;
  readonly ruleKind?: TelemetryRuleKind;
  readonly ruleId?: string;
  readonly nodeId?: string;
};

export type TelemetryRecord = TelemetryScope & {
  readonly durationMs: number;
  readonly steps?: number;
  readonly dbReads?: number;
  readonly error?: boolean;
};

export type TelemetryQueueWatermark = {
  readonly depth?: number;
  readonly bytes?: number;
  readonly oldestAt?: number;
};

/**
 * The center's single internal self-observation seam.
 *
 * Implementations keep bounded in-memory samples and never throw or perform
 * I/O. A future OpenTelemetry exporter can implement this interface without
 * adding an OTel dependency to the center.
 *
 * Scope conventions used by neighboring tickets:
 * - catch-up queue: `{ category: "catchup", key: "catchup" }` with
 *   `watermark(...)` for `depth`, `bytes`, and `oldestAt` and
 *   `increment(..., "rejected")` for backpressure rejections.
 * - read snapshots: `{ category: "snapshot", key: "snapshot-cache" }` with
 *   `increment(..., "hits" | "misses")`.
 * - notification outbox and delivery: `{ category: "outbox", key: "outbox" }`
 *   and `{ category: "delivery", key: "delivery:<sink>" }`.
 */
export type TelemetrySink = {
  /** Records one completed operation, including failed ones. */
  record(record: TelemetryRecord): void;
  /** Adds a monotonic counter such as snapshot cache hits or sent deliveries. */
  increment(scope: TelemetryScope, counter: string, amount?: number): void;
  /** Replaces the latest gauge such as queue depth or oldest pending timestamp. */
  gauge(scope: TelemetryScope, name: string, value: number): void;
  /** Stores the latest queue watermarks on the queue's entry. */
  watermark(scope: TelemetryScope, watermark: TelemetryQueueWatermark): void;
  /** Returns a cost-ranked snapshot suitable for `GET /api/diagnostics`. */
  snapshot(generatedAt: number): DiagnosticsSnapshot;
};

export const catchupTelemetryScope = {
  category: "catchup",
  key: "catchup",
} as const;

const catchupAggregateId = `${catchupTelemetryScope.category}\0${catchupTelemetryScope.key}`;
const maxEntries = 256;
const sampleLimit = 128;
const maxNamedValues = 16;

type Aggregate = {
  scope: TelemetryScope;
  calls: number;
  errors: number;
  lastDuration: number;
  maxDuration: number;
  totalDuration: number;
  lastSteps: number;
  maxSteps: number;
  totalSteps: number;
  dbReads: number;
  durationSamples: number[];
  stepSamples: number[];
  gauges: Map<string, number>;
  counters: Map<string, number>;
};

function emptyAggregate(scope: TelemetryScope): Aggregate {
  return {
    scope,
    calls: 0,
    errors: 0,
    lastDuration: 0,
    maxDuration: 0,
    totalDuration: 0,
    lastSteps: 0,
    maxSteps: 0,
    totalSteps: 0,
    dbReads: 0,
    durationSamples: [],
    stepSamples: [],
    gauges: new Map(),
    counters: new Map(),
  };
}

function percentile(samples: readonly number[], fraction: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(fraction * sorted.length) - 1),
  );
  return sorted[index]!;
}

function stats(
  last: number,
  samples: readonly number[],
  max: number,
  total: number,
): TelemetryStats {
  return { last, p95: percentile(samples, 0.95), max, total };
}

function namedValues(values: Map<string, number>): Record<string, number> {
  return Object.fromEntries(values);
}

function entryStats(aggregate: Aggregate): TelemetryEntryStats {
  return {
    calls: aggregate.calls,
    errors: aggregate.errors,
    durationMs: stats(
      aggregate.lastDuration,
      aggregate.durationSamples,
      aggregate.maxDuration,
      aggregate.totalDuration,
    ),
    steps: stats(
      aggregate.lastSteps,
      aggregate.stepSamples,
      aggregate.maxSteps,
      aggregate.totalSteps,
    ),
    dbReads: aggregate.dbReads,
  };
}

/** Lexicographic cost order: max, p95, total duration, max steps, calls, then key. */
function compareDiagnosticsEntries(
  left: DiagnosticsEntry,
  right: DiagnosticsEntry,
): number {
  return (
    right.stats.durationMs.max - left.stats.durationMs.max ||
    right.stats.durationMs.p95 - left.stats.durationMs.p95 ||
    right.stats.durationMs.total - left.stats.durationMs.total ||
    right.stats.steps.max - left.stats.steps.max ||
    right.stats.calls - left.stats.calls ||
    left.key.localeCompare(right.key) ||
    left.category.localeCompare(right.category)
  );
}

/** Creates a bounded in-memory telemetry sink. No duration threshold is applied. */
export function createTelemetrySink(): TelemetrySink {
  const aggregates = new Map<string, Aggregate>();

  function aggregateFor(scope: TelemetryScope): Aggregate {
    const id = `${scope.category}\0${scope.key}`;
    let aggregate = aggregates.get(id);
    if (aggregate !== undefined) {
      aggregates.delete(id);
      aggregates.set(id, aggregate);
      const merged: TelemetryScope = {
        category: scope.category,
        key: scope.key,
        ...(scope.ruleKind !== undefined
          ? { ruleKind: scope.ruleKind }
          : aggregate.scope.ruleKind !== undefined
            ? { ruleKind: aggregate.scope.ruleKind }
            : {}),
        ...(scope.ruleId !== undefined
          ? { ruleId: scope.ruleId }
          : aggregate.scope.ruleId !== undefined
            ? { ruleId: aggregate.scope.ruleId }
            : {}),
        ...(scope.nodeId !== undefined
          ? { nodeId: scope.nodeId }
          : aggregate.scope.nodeId !== undefined
            ? { nodeId: aggregate.scope.nodeId }
            : {}),
      };
      aggregate.scope = merged;
      return aggregate;
    }
    aggregate = emptyAggregate(scope);
    aggregates.set(id, aggregate);
    if (aggregates.size > maxEntries) {
      // Queue state is updated by ingest and draining, so rule churn must
      // not evict it in between those events.
      for (const candidate of aggregates.keys()) {
        if (candidate === catchupAggregateId) continue;
        aggregates.delete(candidate);
        break;
      }
    }
    return aggregate;
  }

  function remember(samples: number[], value: number): void {
    samples.push(value);
    if (samples.length > sampleLimit) samples.shift();
  }

  function rememberNamed(
    values: Map<string, number>,
    name: string,
    value: number,
  ): void {
    values.set(name, value);
    if (values.size > maxNamedValues)
      values.delete(values.keys().next().value!);
  }

  return {
    record(record) {
      const aggregate = aggregateFor(record);
      const durationMs = Math.max(0, record.durationMs);
      const steps = Math.max(0, record.steps ?? 0);
      aggregate.calls++;
      if (record.error === true) aggregate.errors++;
      aggregate.lastDuration = durationMs;
      aggregate.maxDuration = Math.max(aggregate.maxDuration, durationMs);
      aggregate.totalDuration += durationMs;
      aggregate.lastSteps = steps;
      aggregate.maxSteps = Math.max(aggregate.maxSteps, steps);
      aggregate.totalSteps += steps;
      aggregate.dbReads += Math.max(0, record.dbReads ?? 0);
      remember(aggregate.durationSamples, durationMs);
      remember(aggregate.stepSamples, steps);
    },
    increment(scope, counter, amount = 1) {
      const aggregate = aggregateFor(scope);
      rememberNamed(
        aggregate.counters,
        counter,
        (aggregate.counters.get(counter) ?? 0) + amount,
      );
    },
    gauge(scope, name, value) {
      const aggregate = aggregateFor(scope);
      rememberNamed(aggregate.gauges, name, value);
    },
    watermark(scope, watermark) {
      const aggregate = aggregateFor(scope);
      if (watermark.depth !== undefined)
        rememberNamed(aggregate.gauges, "depth", watermark.depth);
      if (watermark.bytes !== undefined)
        rememberNamed(aggregate.gauges, "bytes", watermark.bytes);
      if (watermark.oldestAt !== undefined)
        rememberNamed(aggregate.gauges, "oldestAt", watermark.oldestAt);
    },
    snapshot(generatedAt) {
      const entries: DiagnosticsEntry[] = [...aggregates.values()].map(
        (aggregate) => ({
          category: aggregate.scope.category,
          key: aggregate.scope.key,
          ...(aggregate.scope.ruleKind === undefined
            ? {}
            : { ruleKind: aggregate.scope.ruleKind }),
          ...(aggregate.scope.ruleId === undefined
            ? {}
            : { ruleId: aggregate.scope.ruleId }),
          ...(aggregate.scope.nodeId === undefined
            ? {}
            : { nodeId: aggregate.scope.nodeId }),
          stats: entryStats(aggregate),
          gauges: namedValues(aggregate.gauges),
          counters: namedValues(aggregate.counters),
        }),
      );
      entries.sort(compareDiagnosticsEntries);
      return { generatedAt, entries, edgeAgents: [] };
    },
  };
}

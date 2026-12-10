import type { DatabaseSync } from "node:sqlite";

import {
  createSeriesBucketAggregator,
  decodeMetricSampleRef,
  encodeMetricSampleRef,
  type MetricDescriptor,
  type MetricPointResponse,
  type MetricReading,
  type MetricSampleResponse,
  type MetricSeriesData,
  type MetricWindow,
  type ObservationEnvelope,
  type Provenance,
  type SeriesBucket,
  type SeriesTransform,
} from "@enoki/core";

import { retentionBatchSize } from "./history-retention.ts";
import {
  ceilHour,
  compareSamples,
  floorHour,
  hourDelta,
  hourMs,
  hourRetentionMs,
  increment,
  rawRetentionMs,
  type CounterHour,
  type MetricHour,
  type Sample,
  type SamplePosition,
} from "./metric-hours.ts";

type OmitUnion<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;
type MetricPointReading = OmitUnion<
  MetricPointResponse,
  "at" | "nodeId" | "retiredAt" | "snapshotAt"
>;

type Series = Pick<
  MetricReading,
  "key" | "kind" | "unit" | "observerId" | "collectorId"
> & {
  id: number;
  firstAt: number;
};
type WindowBounds = { from: number; at: number; now: number };
type StoredHour = { from: number; data: string };
type Segment = MetricWindow["segments"][number];

/** Aggregated counter/gauge window summary without per-sample JS materialization. */
export type MetricWindowSummary = Omit<MetricWindow, "segments"> & {
  lastRawProvenance?: Provenance;
};

export type EdgeCollectorSelfObservation = {
  collectorId: string;
  durationMs: number;
  steps?: number;
  observedAt: number;
};

export type EdgeObserverSelfObservation = {
  bufferBacklogCount?: number;
  bufferBacklogBytes?: number;
  lastUploadRttMs?: number;
  lastUploadSuccessAt?: number;
  collectors: EdgeCollectorSelfObservation[];
};

type EdgeSampleRow = {
  observedAt: number;
  envelopeId: string;
  sampleIndex: number;
  value: number;
};

function isNewerEdgeSample(next: EdgeSampleRow, prev: EdgeSampleRow): boolean {
  if (next.observedAt !== prev.observedAt) {
    return next.observedAt > prev.observedAt;
  }
  if (next.envelopeId !== prev.envelopeId) {
    return next.envelopeId > prev.envelopeId;
  }
  return next.sampleIndex > prev.sampleIndex;
}

const sampleColumns = `
  observed_at AS observedAt, envelope_id AS envelopeId, sample_index AS sampleIndex,
  value, previous_value AS previousValue
`;

function rawCutoff(now: number): number {
  return now <= Number.MIN_SAFE_INTEGER + rawRetentionMs
    ? Number.MIN_SAFE_INTEGER
    : now - rawRetentionMs;
}

function hourCutoff(now: number): number {
  return now <= Number.MIN_SAFE_INTEGER + hourRetentionMs
    ? Number.MIN_SAFE_INTEGER
    : ceilHour(now - hourRetentionMs);
}

function uncovered(
  from: number,
  to: number,
  segments: Segment[],
): MetricWindow["gaps"] {
  const gaps: MetricWindow["gaps"] = [];
  let next = from;
  for (const segment of segments) {
    if (next < segment.from) gaps.push({ from: next, to: segment.from });
    next = segment.to;
  }
  if (next < to) gaps.push({ from: next, to });
  return gaps;
}

export function createMetricStore(sqlite: DatabaseSync) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS metric_series (
      id INTEGER PRIMARY KEY,
      observer_id TEXT NOT NULL,
      collector_id TEXT NOT NULL,
      key TEXT NOT NULL,
      kind TEXT NOT NULL,
      unit TEXT NOT NULL,
      first_at INTEGER NOT NULL,
      UNIQUE (observer_id, collector_id, key, kind, unit)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS metric_hours (
      series_id INTEGER NOT NULL REFERENCES metric_series(id),
      hour_at INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (series_id, hour_at)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS metric_hours_by_age ON metric_hours(hour_at);
  `);

  // Clustered WITHOUT ROWID layout cuts 365-day disk footprint by >50% and keeps
  // single-sample, window, and backfill operations on one primary B-tree.
  const samplesTable = sqlite
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'metric_samples'",
    )
    .get() as { sql: string } | undefined;
  if (samplesTable === undefined) {
    sqlite.exec(`
      CREATE TABLE metric_samples (
        series_id INTEGER NOT NULL REFERENCES metric_series(id),
        observed_at INTEGER NOT NULL,
        envelope_id TEXT NOT NULL,
        sample_index INTEGER NOT NULL,
        value REAL NOT NULL,
        previous_value REAL,
        PRIMARY KEY (series_id, observed_at, envelope_id, sample_index)
      ) STRICT, WITHOUT ROWID;
    `);
  } else if (!/\bWITHOUT\s+ROWID\b/iu.test(samplesTable.sql)) {
    sqlite.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE metric_samples_without_rowid (
        series_id INTEGER NOT NULL REFERENCES metric_series(id),
        observed_at INTEGER NOT NULL,
        envelope_id TEXT NOT NULL,
        sample_index INTEGER NOT NULL,
        value REAL NOT NULL,
        previous_value REAL,
        PRIMARY KEY (series_id, observed_at, envelope_id, sample_index)
      ) STRICT, WITHOUT ROWID;
      INSERT INTO metric_samples_without_rowid
        SELECT series_id, observed_at, envelope_id, sample_index, value, previous_value
        FROM metric_samples
        ORDER BY series_id, observed_at, envelope_id, sample_index;
      DROP TABLE metric_samples;
      ALTER TABLE metric_samples_without_rowid RENAME TO metric_samples;
      COMMIT;
    `);
  }

  const registerSeries = sqlite.prepare(`
    INSERT INTO metric_series(observer_id, collector_id, key, kind, unit, first_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET first_at = min(first_at, excluded.first_at)
    RETURNING id
  `);
  const seriesForNode = sqlite.prepare(`
    SELECT s.id, s.key, s.kind, s.unit, s.observer_id AS observerId,
      s.collector_id AS collectorId, s.first_at AS firstAt
    FROM topology_identities i
    JOIN metric_series s
      ON substr(i.identity, 1, 9) = 'observer:' AND s.observer_id = substr(i.identity, 10)
    WHERE i.node_id = ? AND s.first_at <= ? AND (? IS NULL OR s.key = ?)
    ORDER BY s.key, s.observer_id, s.collector_id, s.kind, s.unit
  `);
  const addSample = sqlite.prepare(
    "INSERT INTO metric_samples VALUES (?, ?, ?, ?, ?, ?)",
  );
  const previousSample = sqlite.prepare(`
    SELECT ${sampleColumns} FROM metric_samples
    WHERE series_id = ? AND (observed_at, envelope_id, sample_index) < (?, ?, ?)
    ORDER BY observed_at DESC, envelope_id DESC, sample_index DESC LIMIT 1
  `);
  const nextSample = sqlite.prepare(`
    SELECT ${sampleColumns} FROM metric_samples
    WHERE series_id = ? AND (observed_at, envelope_id, sample_index) > (?, ?, ?)
    ORDER BY observed_at, envelope_id, sample_index LIMIT 1
  `);
  const fixSample = sqlite.prepare(`
    UPDATE metric_samples SET previous_value = ?
    WHERE series_id = ? AND (observed_at, envelope_id, sample_index) = (?, ?, ?)
  `);
  const lastSample = sqlite.prepare(`
    SELECT observed_at AS observedAt, value
    FROM metric_samples WHERE series_id = ? AND observed_at BETWEEN ? AND ?
    ORDER BY observed_at DESC, envelope_id DESC, sample_index DESC LIMIT 1
  `);
  const edgeSeriesForObserver = sqlite.prepare(`
    SELECT id, collector_id AS collectorId, key
    FROM metric_series
    WHERE observer_id = ?
      AND first_at <= ?
      AND key IN (
        'edge.collector.duration_ms',
        'edge.collector.steps',
        'edge.buffer.backlog_count',
        'edge.buffer.backlog_bytes',
        'edge.uplink.last_rtt_ms',
        'edge.uplink.last_success_at'
      )
    ORDER BY collector_id, key, id
  `);
  const lastEdgeSample = sqlite.prepare(`
    SELECT observed_at AS observedAt, envelope_id AS envelopeId, sample_index AS sampleIndex, value
    FROM metric_samples WHERE series_id = ? AND observed_at BETWEEN ? AND ?
    ORDER BY observed_at DESC, envelope_id DESC, sample_index DESC LIMIT 1
  `);
  const lastSampleWithProvenance = sqlite.prepare(`
    SELECT m.observed_at AS observedAt, m.envelope_id AS envelopeId, m.sample_index AS sampleIndex,
      m.value, coalesce(o.collector_version, '') AS collectorVersion
    FROM metric_samples m
    LEFT JOIN observations o ON o.observer_id = ? AND o.envelope_id = m.envelope_id
    WHERE m.series_id = ? AND m.observed_at BETWEEN ? AND ?
    ORDER BY m.observed_at DESC, m.envelope_id DESC, m.sample_index DESC
    LIMIT 1
  `);
  const sampleByKey = sqlite.prepare(`
    SELECT s.key, s.kind, s.unit, s.observer_id AS observerId, s.collector_id AS collectorId,
      m.observed_at AS observedAt, m.value, m.previous_value AS previousValue,
      coalesce(o.collector_version, '') AS collectorVersion
    FROM metric_samples m
    JOIN metric_series s ON s.id = m.series_id
    JOIN topology_identities i ON i.identity = 'observer:' || s.observer_id
    LEFT JOIN observations o ON o.observer_id = s.observer_id AND o.envelope_id = m.envelope_id
    WHERE s.id = ? AND i.node_id = ? AND s.key = ?
      AND m.observed_at = ? AND m.envelope_id = ? AND m.sample_index = ?
      AND m.observed_at >= ?
  `);
  const earliestSample = sqlite.prepare(`
    SELECT observed_at AS observedAt
    FROM metric_samples WHERE series_id = ? AND observed_at >= ?
    ORDER BY observed_at ASC LIMIT 1
  `);
  const samplesWithin = sqlite.prepare(`
    SELECT ${sampleColumns}
    FROM metric_samples WHERE series_id = ? AND observed_at BETWEEN ? AND ?
    ORDER BY observed_at, envelope_id, sample_index
  `);
  const sampleSummaryWithin = sqlite.prepare(`
    SELECT
      MIN(observed_at) AS firstObservedAt,
      MAX(observed_at) AS lastObservedAt,
      COUNT(*) AS sampleCount,
      COUNT(previous_value) AS deltaCount,
      COUNT(
        CASE
          WHEN previous_value IS NULL THEN NULL
          WHEN value < previous_value THEN value
          ELSE value - previous_value
        END
      ) AS validDeltaCount,
      TOTAL(
        CASE
          WHEN previous_value IS NULL THEN 0.0
          WHEN value < previous_value THEN value
          ELSE value - previous_value
        END
      ) AS rawDelta
    FROM metric_samples
    WHERE series_id = ? AND observed_at BETWEEN ? AND ?
  `);
  sqlite.exec(
    "CREATE INDEX IF NOT EXISTS metric_samples_by_retention ON metric_samples(observed_at)",
  );
  const anyExpiredSample = sqlite.prepare(
    "SELECT 1 FROM metric_samples WHERE observed_at < ? LIMIT 1",
  );
  const anyExpiredHour = sqlite.prepare(
    "SELECT 1 FROM metric_hours WHERE hour_at < ? LIMIT 1",
  );
  const removeExpiredSamples = sqlite.prepare(`
    DELETE FROM metric_samples WHERE (series_id, observed_at, envelope_id, sample_index) IN (
      SELECT series_id, observed_at, envelope_id, sample_index FROM metric_samples
      WHERE observed_at < ? ORDER BY observed_at LIMIT ${retentionBatchSize}
    )
  `);
  const removeExpiredHours = sqlite.prepare(`
    DELETE FROM metric_hours WHERE rowid IN (
      SELECT rowid FROM metric_hours WHERE hour_at < ? ORDER BY hour_at LIMIT ${retentionBatchSize}
    )
  `);
  const previousHour = sqlite.prepare(`
    SELECT hour_at AS "from", data FROM metric_hours WHERE series_id = ? AND hour_at < ?
    ORDER BY hour_at DESC LIMIT 1
  `);
  const latestHourAtOrBefore = sqlite.prepare(`
    SELECT hour_at AS "from", data FROM metric_hours
    WHERE series_id = ? AND hour_at >= ? AND hour_at <= ?
    ORDER BY hour_at DESC LIMIT 1
  `);
  const hoursWithin = sqlite.prepare(`
    SELECT hour_at AS "from", data FROM metric_hours WHERE series_id = ? AND hour_at >= ? AND hour_at < ?
    ORDER BY hour_at
  `);

  function sampleKey({ observedAt, envelopeId, sampleIndex }: SamplePosition) {
    return [observedAt, envelopeId, sampleIndex] as const;
  }

  function precedingCounter(
    id: number,
    hourAt: number,
    minHourAt: number,
    sample: SamplePosition,
  ): CounterHour | undefined {
    const row = previousHour.get(id, hourAt) as StoredHour | undefined;
    if (row === undefined || row.from < minHourAt) return undefined;
    const hour = JSON.parse(row.data) as CounterHour;
    return compareSamples(hour.last, sample) < 0 ? hour : undefined;
  }

  function writeRaw(
    id: number,
    kind: Series["kind"],
    sample: Sample,
    now: number,
  ): void {
    if (kind === "counter") {
      const previous = previousSample.get(id, ...sampleKey(sample)) as
        | Sample
        | undefined;
      sample.previousValue =
        previous?.value ??
        precedingCounter(
          id,
          floorHour(sample.observedAt) + hourMs,
          hourCutoff(now),
          sample,
        )?.last.value ??
        null;
      const next = nextSample.get(id, ...sampleKey(sample)) as
        | Sample
        | undefined;
      // The next sample may retain a predecessor that has already left retention.
      sample.previousValue ??= next?.previousValue ?? null;
      if (next !== undefined)
        fixSample.run(sample.value, id, ...sampleKey(next));
    }
    addSample.run(id, ...sampleKey(sample), sample.value, sample.previousValue);
  }

  function readLatest(
    series: Series,
    at: number,
    now: number,
  ): MetricReading | undefined {
    const cutoff = rawCutoff(now);
    const { id, firstAt: _firstAt, ...descriptor } = series;
    const sample = lastSample.get(id, cutoff, at) as
      | Pick<Sample, "observedAt" | "value">
      | undefined;
    return sample === undefined
      ? undefined
      : { ...descriptor, ...sample, granularity: "raw" };
  }

  function seriesFor(nodeId: string, at: number, key?: string): Series[] {
    if (!/^n[0-9]{8,}$/u.test(nodeId)) return [];
    return seriesForNode.all(
      nodeId.slice(1),
      at,
      key ?? null,
      key ?? null,
    ) as Series[];
  }

  function latestForNode(
    nodeId: string,
    at: number,
    now: number,
    key?: string,
  ) {
    const latest = new Map<
      string,
      { series: Series; reading: MetricReading }
    >();
    for (const series of seriesFor(nodeId, at, key)) {
      const reading = readLatest(series, at, now);
      if (
        reading !== undefined &&
        (latest.get(series.key)?.reading.observedAt ?? -Infinity) <
          reading.observedAt
      )
        latest.set(series.key, { series, reading });
    }
    return latest;
  }

  function resolveWindowContext(
    nodeId: string,
    key: string,
    { from, at, now }: WindowBounds,
  ) {
    const series =
      latestForNode(nodeId, at, now, key).get(key)?.series ??
      seriesFor(nodeId, at, key)[0];
    if (series === undefined) return undefined;
    const cutoff = rawCutoff(now);
    const earliestRaw = earliestSample.get(series.id, cutoff) as
      | { observedAt: number }
      | undefined;
    const historicalFrom = ceilHour(Math.max(from, hourCutoff(now)));
    const historicalTo = floorHour(
      earliestRaw === undefined ? at : Math.min(at, earliestRaw.observedAt),
    );
    const rawFrom = Math.max(from, cutoff);
    return { series, cutoff, historicalFrom, historicalTo, rawFrom };
  }

  return {
    record(envelope: ObservationEnvelope, now: number): void {
      const { observerId, collectorId, observedAt, envelopeId } = envelope;
      const cutoff = rawCutoff(now);
      if (observedAt < cutoff) return;
      for (const [sampleIndex, { key, kind, unit, value }] of (
        envelope.output.metrics ?? []
      ).entries()) {
        const { id } = registerSeries.get(
          observerId,
          collectorId,
          key,
          kind,
          unit,
          observedAt,
        ) as { id: number };
        const sample = {
          observedAt,
          envelopeId,
          sampleIndex,
          value,
          previousValue: null,
        };
        writeRaw(id, kind, sample, now);
      }
    },
    needsMaintenance(now: number): boolean {
      return (
        anyExpiredSample.get(rawCutoff(now)) !== undefined ||
        anyExpiredHour.get(hourCutoff(now)) !== undefined
      );
    },
    maintain(now: number): boolean {
      const removeExpiredSamplesCount = Number(
        removeExpiredSamples.run(rawCutoff(now)).changes,
      );
      const removeExpiredHoursCount = Number(
        removeExpiredHours.run(hourCutoff(now)).changes,
      );
      return (
        removeExpiredSamplesCount === retentionBatchSize ||
        removeExpiredHoursCount === retentionBatchSize
      );
    },
    readLatestMetric(
      nodeId: string,
      key: string,
      at: number,
      now: number,
    ): MetricReading | undefined {
      return latestForNode(nodeId, at, now, key).get(key)?.reading;
    },
    readLatestMetrics(
      nodeId: string,
      at: number,
      now: number,
    ): MetricReading[] {
      return [...latestForNode(nodeId, at, now).values()].map(
        ({ reading }) => reading,
      );
    },
    readLatestMetricsWithProvenance(
      nodeId: string,
      at: number,
      now: number,
    ): (MetricReading & { provenance: Provenance })[] {
      const retainedFrom = rawCutoff(now);
      const latest = new Map<
        string,
        MetricReading & { provenance: Provenance }
      >();
      for (const series of seriesFor(nodeId, at)) {
        const row = lastSampleWithProvenance.get(
          series.observerId,
          series.id,
          retainedFrom,
          at,
        ) as
          | {
              observedAt: number;
              envelopeId: string;
              sampleIndex: number;
              value: number;
              collectorVersion: string;
            }
          | undefined;
        if (
          row !== undefined &&
          (latest.get(series.key)?.observedAt ?? -Infinity) < row.observedAt
        ) {
          latest.set(series.key, {
            key: series.key,
            kind: series.kind,
            unit: series.unit,
            value: row.value,
            observedAt: row.observedAt,
            observerId: series.observerId,
            collectorId: series.collectorId,
            granularity: "raw",
            provenance: {
              observerId: series.observerId,
              collectorId: series.collectorId,
              collectorVersion: row.collectorVersion,
              observedAt: row.observedAt,
            },
          });
        }
      }
      return [...latest.values()];
    },
    listMetricKeys(nodeId: string, at = Number.MAX_SAFE_INTEGER): string[] {
      return [...new Set(seriesFor(nodeId, at).map(({ key }) => key))];
    },
    listMetricDescriptors(
      nodeId: string,
      at: number,
      now: number,
    ): MetricDescriptor[] {
      const latest = latestForNode(nodeId, at, now);
      const descriptors = new Map<string, MetricDescriptor>();
      for (const series of seriesFor(nodeId, at)) {
        if (descriptors.has(series.key)) continue;
        const { key, kind, unit } = latest.get(series.key)?.series ?? series;
        descriptors.set(key, { key, kind, unit });
      }
      return [...descriptors.values()];
    },
    readMetricPoint(
      nodeId: string,
      key: string,
      at: number,
      now: number,
      knownBefore = Number.MAX_SAFE_INTEGER,
    ): MetricPointReading | undefined {
      const known = seriesFor(nodeId, knownBefore, key);
      if (known.length === 0) return undefined;
      const retainedFrom = rawCutoff(now);
      let winner:
        | {
            series: Series;
            observedAt: number;
            envelopeId: string;
            sampleIndex: number;
            value: number;
            collectorVersion: string;
          }
        | undefined;
      for (const series of known) {
        if (series.firstAt > at) continue;
        const row = lastSampleWithProvenance.get(
          series.observerId,
          series.id,
          retainedFrom,
          at,
        ) as
          | {
              observedAt: number;
              envelopeId: string;
              sampleIndex: number;
              value: number;
              collectorVersion: string;
            }
          | undefined;
        if (
          row !== undefined &&
          (winner === undefined || winner.observedAt < row.observedAt)
        ) {
          winner = { series, ...row };
        }
      }
      if (winner !== undefined) {
        const { series, observedAt, envelopeId, sampleIndex, value } = winner;
        return {
          key: series.key,
          kind: series.kind,
          unit: series.unit,
          status: "available",
          sample: {
            sampleRef: encodeMetricSampleRef(
              series.id,
              observedAt,
              envelopeId,
              sampleIndex,
            ),
            observedAt,
            value,
            provenance: {
              observerId: series.observerId,
              collectorId: series.collectorId,
              collectorVersion: winner.collectorVersion,
              observedAt,
            },
          },
        };
      }

      const reference = known.find((s) => s.firstAt <= at) ?? known[0]!;
      const minFirstAt = Math.min(...known.map((s) => s.firstAt));
      if (at < minFirstAt) {
        return {
          key: reference.key,
          kind: reference.kind,
          unit: reference.unit,
          status: "insufficient",
          reason: "before_first_sample",
          retainedFrom,
        };
      }

      const minHourAt = hourCutoff(now);
      const maxHourAt = floorHour(at);
      let latestHour:
        | { series: Series; from: number; hour: MetricHour }
        | undefined;
      if (minHourAt <= maxHourAt) {
        for (const series of known) {
          if (series.firstAt > at) continue;
          const row = latestHourAtOrBefore.get(
            series.id,
            minHourAt,
            maxHourAt,
          ) as StoredHour | undefined;
          if (
            row !== undefined &&
            (latestHour === undefined || latestHour.from < row.from)
          ) {
            latestHour = {
              series,
              from: row.from,
              hour: JSON.parse(row.data) as MetricHour,
            };
          }
        }
      }
      if (latestHour !== undefined) {
        const { series, from: hourFrom, hour } = latestHour;
        const amount = hour.kind === "counter" ? hourDelta(hour) : undefined;
        return {
          key: series.key,
          kind: series.kind,
          unit: series.unit,
          status: "insufficient",
          reason: "hourly_summary_only",
          retainedFrom,
          hourlySummary: {
            hourFrom,
            hourTo: hourFrom + hourMs,
            ...(hour.kind === "gauge"
              ? { min: hour.min, avg: hour.avg, max: hour.max }
              : amount === undefined
                ? {}
                : { delta: amount }),
          },
        };
      }
      return {
        key: reference.key,
        kind: reference.kind,
        unit: reference.unit,
        status: "insufficient",
        reason: "retention_expired",
        retainedFrom,
      };
    },
    readMetricSample(
      nodeId: string,
      key: string,
      sampleRef: string,
      now: number,
    ): MetricSampleResponse | undefined {
      const decoded = decodeMetricSampleRef(sampleRef);
      if (decoded === undefined || !/^n[0-9]{8,}$/u.test(nodeId))
        return undefined;
      const row = sampleByKey.get(
        decoded.seriesId,
        nodeId.slice(1),
        key,
        decoded.observedAt,
        decoded.envelopeId,
        decoded.sampleIndex,
        rawCutoff(now),
      ) as
        | {
            key: string;
            kind: Series["kind"];
            unit: Series["unit"];
            observerId: string;
            collectorId: string;
            observedAt: number;
            value: number;
            previousValue: number | null;
            collectorVersion: string;
          }
        | undefined;
      if (row === undefined) return undefined;
      const delta =
        row.kind === "counter"
          ? increment(row.previousValue, row.value)
          : undefined;
      return {
        nodeId,
        key: row.key,
        kind: row.kind,
        unit: row.unit,
        sampleRef,
        observedAt: row.observedAt,
        value: row.value,
        ...(delta === undefined || !Number.isFinite(delta) ? {} : { delta }),
        provenance: {
          observerId: row.observerId,
          collectorId: row.collectorId,
          collectorVersion: row.collectorVersion,
          observedAt: row.observedAt,
        },
      };
    },
    readMetricWindow(
      nodeId: string,
      key: string,
      bounds: WindowBounds,
    ): MetricWindow | undefined {
      const resolved = resolveWindowContext(nodeId, key, bounds);
      if (resolved === undefined) return undefined;
      const { from, at } = bounds;
      const { series, historicalFrom, historicalTo, rawFrom } = resolved;
      const { id, kind, unit } = series;
      const segments: Segment[] = [];
      let hourSegment: Extract<Segment, { granularity: "hour" }> | undefined;
      let latestAt: number | undefined;
      let delta: number | undefined;
      let uncertain = false;
      if (historicalFrom < historicalTo) {
        for (const row of hoursWithin.iterate(
          id,
          historicalFrom,
          historicalTo,
        )) {
          const { from: hourAt, data } = row as StoredHour;
          const hour = JSON.parse(data) as MetricHour;
          if (hour.kind === "counter" && hour.uncertain) {
            uncertain = true;
            continue;
          }
          if (hourSegment?.to !== hourAt) {
            hourSegment = {
              granularity: "hour",
              from: hourAt,
              to: hourAt,
              points: [],
            };
            segments.push(hourSegment);
          }
          hourSegment.to = hourAt + hourMs;
          if (hour.kind === "gauge") {
            latestAt = hour.lastAt;
            hourSegment.points.push({
              from: hourAt,
              min: hour.min,
              avg: hour.avg,
              max: hour.max,
            });
          } else {
            latestAt = hour.last.observedAt;
            const amount = hourDelta(hour);
            if (amount !== undefined) delta = (delta ?? 0) + amount;
            hourSegment.points.push({
              from: hourAt,
              ...(amount === undefined ? {} : { delta: amount }),
            });
          }
        }
      }
      const points =
        rawFrom <= at
          ? (samplesWithin.all(id, rawFrom, at) as Sample[]).map(
              ({
                observedAt,
                envelopeId,
                sampleIndex,
                value,
                previousValue,
              }) => {
                latestAt = observedAt;
                const amount =
                  kind === "counter"
                    ? increment(previousValue, value)
                    : undefined;
                if (amount !== undefined) delta = (delta ?? 0) + amount;
                return {
                  sampleRef: encodeMetricSampleRef(
                    id,
                    observedAt,
                    envelopeId,
                    sampleIndex,
                  ),
                  observedAt,
                  value,
                  ...(amount === undefined || !Number.isFinite(amount)
                    ? {}
                    : { delta: amount }),
                };
              },
            )
          : [];
      const first = points[0];
      const last = points.at(-1);
      if (first !== undefined && last !== undefined)
        segments.push({
          granularity: "raw",
          from: first.observedAt,
          to: last.observedAt,
          points,
        });
      const sufficient =
        kind === "gauge"
          ? segments.length > 0
          : !uncertain && delta !== undefined && Number.isFinite(delta);
      return {
        key,
        kind,
        unit,
        from,
        to: at,
        status: sufficient ? "available" : "insufficient",
        ...(latestAt === undefined ? {} : { latestAt }),
        ...(sufficient && delta !== undefined ? { delta } : {}),
        segments,
        gaps: uncovered(from, at, segments),
      };
    },
    readMetricWindowSummary(
      nodeId: string,
      key: string,
      bounds: WindowBounds,
    ): MetricWindowSummary | undefined {
      const resolved = resolveWindowContext(nodeId, key, bounds);
      if (resolved === undefined) return undefined;
      const { from, at } = bounds;
      const { series, historicalFrom, historicalTo, rawFrom } = resolved;
      const { id, kind, unit } = series;
      const coverageSegments: Segment[] = [];
      let hourSegment: Segment | undefined;
      let latestAt: number | undefined;
      let delta: number | undefined;
      let uncertain = false;
      if (historicalFrom < historicalTo) {
        for (const row of hoursWithin.iterate(
          id,
          historicalFrom,
          historicalTo,
        )) {
          const { from: hourAt, data } = row as StoredHour;
          const hour = JSON.parse(data) as MetricHour;
          if (hour.kind === "counter" && hour.uncertain) {
            uncertain = true;
            continue;
          }
          if (hourSegment?.to !== hourAt) {
            hourSegment = {
              granularity: "hour",
              from: hourAt,
              to: hourAt,
              points: [],
            };
            coverageSegments.push(hourSegment);
          }
          hourSegment.to = hourAt + hourMs;
          if (hour.kind === "gauge") {
            latestAt = hour.lastAt;
          } else {
            latestAt = hour.last.observedAt;
            const amount = hourDelta(hour);
            if (amount !== undefined) delta = (delta ?? 0) + amount;
          }
        }
      }
      let lastRawProvenance: Provenance | undefined;
      if (rawFrom <= at) {
        const summary = sampleSummaryWithin.get(id, rawFrom, at) as {
          firstObservedAt: number | null;
          lastObservedAt: number | null;
          sampleCount: number;
          deltaCount: number;
          validDeltaCount: number;
          rawDelta: number;
        };
        if (
          summary.sampleCount > 0 &&
          summary.firstObservedAt !== null &&
          summary.lastObservedAt !== null
        ) {
          latestAt = summary.lastObservedAt;
          if (kind === "counter" && summary.deltaCount > 0) {
            const rawDelta =
              summary.validDeltaCount === summary.deltaCount
                ? summary.rawDelta
                : Number.NaN;
            delta = (delta ?? 0) + rawDelta;
          }
          coverageSegments.push({
            granularity: "raw",
            from: summary.firstObservedAt,
            to: summary.lastObservedAt,
            points: [],
          });
          const lastRaw = lastSampleWithProvenance.get(
            series.observerId,
            id,
            rawFrom,
            at,
          ) as
            | {
                observedAt: number;
                collectorVersion: string;
              }
            | undefined;
          if (lastRaw !== undefined) {
            lastRawProvenance = {
              observerId: series.observerId,
              collectorId: series.collectorId,
              collectorVersion: lastRaw.collectorVersion,
              observedAt: lastRaw.observedAt,
            };
          }
        }
      }
      const sufficient =
        kind === "gauge"
          ? coverageSegments.length > 0
          : !uncertain && delta !== undefined && Number.isFinite(delta);
      return {
        key,
        kind,
        unit,
        from,
        to: at,
        status: sufficient ? "available" : "insufficient",
        ...(latestAt === undefined ? {} : { latestAt }),
        ...(sufficient && delta !== undefined ? { delta } : {}),
        gaps: uncovered(from, at, coverageSegments),
        ...(lastRawProvenance === undefined ? {} : { lastRawProvenance }),
      };
    },
    readMetricSeries(
      nodeId: string,
      key: string,
      bounds: WindowBounds,
    ): MetricSeriesData | undefined {
      const resolved = resolveWindowContext(nodeId, key, bounds);
      if (resolved === undefined) return undefined;
      const { from, at } = bounds;
      const { series, historicalFrom, historicalTo, rawFrom } = resolved;
      const { id, kind, unit, observerId, collectorId } = series;
      const hours: Array<{ from: number; avg?: number; delta?: number }> = [];
      const samples: Array<{
        observedAt: number;
        value: number;
        delta?: number;
      }> = [];
      const coverageSegments: Segment[] = [];
      let hourSegment: Segment | undefined;
      let latestAt: number | undefined;
      let delta: number | undefined;
      let uncertain = false;
      if (historicalFrom < historicalTo) {
        for (const row of hoursWithin.iterate(
          id,
          historicalFrom,
          historicalTo,
        )) {
          const { from: hourAt, data } = row as StoredHour;
          const hour = JSON.parse(data) as MetricHour;
          if (hour.kind === "counter" && hour.uncertain) {
            uncertain = true;
            continue;
          }
          if (hourSegment?.to !== hourAt) {
            hourSegment = {
              granularity: "hour",
              from: hourAt,
              to: hourAt,
              points: [],
            };
            coverageSegments.push(hourSegment);
          }
          hourSegment.to = hourAt + hourMs;
          if (hour.kind === "gauge") {
            latestAt = hour.lastAt;
            hours.push({ from: hourAt, avg: hour.avg });
          } else {
            latestAt = hour.last.observedAt;
            const amount = hourDelta(hour);
            if (amount !== undefined) delta = (delta ?? 0) + amount;
            hours.push({
              from: hourAt,
              ...(amount === undefined ? {} : { delta: amount }),
            });
          }
        }
      }
      if (rawFrom <= at) {
        let firstObservedAt: number | undefined;
        let lastObservedAt: number | undefined;
        for (const row of samplesWithin.iterate(id, rawFrom, at)) {
          const { observedAt, value, previousValue } = row as Sample;
          firstObservedAt ??= observedAt;
          lastObservedAt = observedAt;
          latestAt = observedAt;
          const amount =
            kind === "counter" ? increment(previousValue, value) : undefined;
          if (amount !== undefined) delta = (delta ?? 0) + amount;
          samples.push({
            observedAt,
            value,
            ...(amount === undefined || !Number.isFinite(amount)
              ? {}
              : { delta: amount }),
          });
        }
        if (firstObservedAt !== undefined && lastObservedAt !== undefined) {
          coverageSegments.push({
            granularity: "raw",
            from: firstObservedAt,
            to: lastObservedAt,
            points: [],
          });
        }
      }
      const sufficient =
        kind === "gauge"
          ? hours.length > 0 || samples.length > 0
          : !uncertain && delta !== undefined && Number.isFinite(delta);
      return {
        key,
        kind,
        unit,
        observerId,
        collectorId,
        from,
        to: at,
        status: sufficient ? "available" : "insufficient",
        ...(latestAt === undefined ? {} : { latestAt }),
        ...(sufficient && delta !== undefined ? { delta } : {}),
        hours,
        samples,
        gaps: uncovered(from, at, coverageSegments),
      };
    },
    readEdgeObserverSelfObservation(
      observerId: string,
      at: number,
      now: number,
    ): EdgeObserverSelfObservation {
      const retainedFrom = rawCutoff(now);
      const nodeGauges = new Map<string, EdgeSampleRow>();
      const byCollector = new Map<
        string,
        { duration?: EdgeSampleRow; steps?: EdgeSampleRow }
      >();

      for (const series of edgeSeriesForObserver.all(observerId, at) as Array<{
        id: number;
        collectorId: string;
        key: string;
      }>) {
        const sample = lastEdgeSample.get(series.id, retainedFrom, at) as
          | EdgeSampleRow
          | undefined;
        if (sample === undefined || !Number.isFinite(sample.value)) continue;
        if (
          series.key === "edge.collector.duration_ms" ||
          series.key === "edge.collector.steps"
        ) {
          const entry = byCollector.get(series.collectorId) ?? {};
          const slot =
            series.key === "edge.collector.duration_ms" ? "duration" : "steps";
          const current = entry[slot];
          if (current === undefined || isNewerEdgeSample(sample, current)) {
            entry[slot] = sample;
            byCollector.set(series.collectorId, entry);
          }
          continue;
        }
        const current = nodeGauges.get(series.key);
        if (current === undefined || isNewerEdgeSample(sample, current)) {
          nodeGauges.set(series.key, sample);
        }
      }

      const collectors: EdgeCollectorSelfObservation[] = [];
      for (const [collectorId, entry] of byCollector) {
        if (entry.duration === undefined) continue;
        const duration = entry.duration;
        const steps =
          entry.steps !== undefined &&
          (entry.steps.envelopeId === duration.envelopeId ||
            entry.steps.observedAt >= duration.observedAt)
            ? Math.max(0, Math.round(entry.steps.value))
            : undefined;
        collectors.push({
          collectorId,
          durationMs: Math.max(0, duration.value),
          ...(steps === undefined ? {} : { steps }),
          observedAt: duration.observedAt,
        });
      }
      collectors.sort(
        (left, right) =>
          right.durationMs - left.durationMs ||
          right.observedAt - left.observedAt ||
          left.collectorId.localeCompare(right.collectorId),
      );

      const backlogCount = nodeGauges.get("edge.buffer.backlog_count")?.value;
      const backlogBytes = nodeGauges.get("edge.buffer.backlog_bytes")?.value;
      const uploadRtt = nodeGauges.get("edge.uplink.last_rtt_ms")?.value;
      const uploadSuccessAt = nodeGauges.get(
        "edge.uplink.last_success_at",
      )?.value;

      return {
        ...(backlogCount === undefined
          ? {}
          : { bufferBacklogCount: Math.max(0, Math.round(backlogCount)) }),
        ...(backlogBytes === undefined
          ? {}
          : { bufferBacklogBytes: Math.max(0, Math.round(backlogBytes)) }),
        ...(uploadRtt === undefined
          ? {}
          : { lastUploadRttMs: Math.max(0, uploadRtt) }),
        ...(uploadSuccessAt === undefined
          ? {}
          : { lastUploadSuccessAt: Math.max(0, Math.round(uploadSuccessAt)) }),
        collectors,
      };
    },
    readMetricBuckets(
      nodeId: string,
      key: string,
      options: WindowBounds & {
        bucketSeconds: number;
        transform?: SeriesTransform;
        scale?: number;
      },
    ):
      | {
          key: string;
          kind: "gauge" | "counter";
          unit: Series["unit"];
          observerId: string;
          collectorId: string;
          from: number;
          to: number;
          latestAt?: number;
          uncertain: boolean;
          hasValues: boolean;
          hasAnyDelta: boolean;
          buckets: SeriesBucket[];
        }
      | undefined {
      const resolved = resolveWindowContext(nodeId, key, options);
      if (resolved === undefined) return undefined;
      const { from, at, bucketSeconds, transform = "raw", scale = 1 } = options;
      const { series, cutoff, historicalFrom, historicalTo } = resolved;
      const { id, kind, unit, observerId, collectorId } = series;
      const aggregator = createSeriesBucketAggregator({
        from,
        to: at,
        bucketSeconds,
        kind,
        transform,
        scale,
      });
      let latestAt: number | undefined;
      let uncertain = false;
      if (bucketSeconds >= 3600 && historicalFrom < historicalTo) {
        for (const row of hoursWithin.iterate(
          id,
          historicalFrom,
          historicalTo,
        )) {
          const { from: hourAt, data } = row as StoredHour;
          const hour = JSON.parse(data) as MetricHour;
          if (hour.kind === "counter" && hour.uncertain) {
            uncertain = true;
            continue;
          }
          if (hour.kind === "gauge") {
            latestAt = hour.lastAt;
            aggregator.pushHour(hourAt, hour.count, hour.avg);
          } else {
            latestAt = hour.last.observedAt;
            aggregator.pushHour(hourAt, hour.count, undefined, hourDelta(hour));
          }
        }
      }
      const minRawObservedAt = Math.max(from + 1, cutoff);
      if (minRawObservedAt <= at) {
        for (const row of samplesWithin.iterate(id, minRawObservedAt, at)) {
          const { observedAt, value, previousValue } = row as Sample;
          latestAt = observedAt;
          const delta =
            kind === "counter" ? increment(previousValue, value) : undefined;
          aggregator.pushSample(observedAt, value, delta);
        }
      }
      const { buckets, hasValues, hasAnyDelta } = aggregator.finish();
      return {
        key,
        kind,
        unit,
        observerId,
        collectorId,
        from,
        to: at,
        ...(latestAt === undefined ? {} : { latestAt }),
        uncertain,
        hasValues,
        hasAnyDelta,
        buckets,
      };
    },
  };
}

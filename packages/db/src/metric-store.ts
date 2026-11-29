import type { DatabaseSync } from "node:sqlite";

import type {
  MetricDescriptor,
  MetricReading,
  MetricWindow,
  ObservationEnvelope,
} from "@enoki/core";

import {
  addGauge,
  appendCounter,
  ceilHour,
  compareSamples,
  floorHour,
  hourDelta,
  hourMs,
  hourRetentionMs,
  increment,
  insertIntoCounterHour,
  rawRetentionMs,
  updateCounterStart,
  type CounterHour,
  type GaugeHour,
  type MetricHour,
  type Sample,
  type SamplePosition,
} from "./metric-hours.ts";

type Series = Pick<
  MetricReading,
  "key" | "kind" | "unit" | "observerId" | "collectorId"
> & {
  id: number;
};
type WindowBounds = { from: number; at: number; now: number };
type StoredHour = { from: number; data: string };
type Segment = MetricWindow["segments"][number];

const sampleColumns = `
  observed_at AS observedAt, envelope_id AS envelopeId, sample_index AS sampleIndex,
  value, previous_value AS previousValue
`;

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
    CREATE TABLE IF NOT EXISTS metric_samples (
      series_id INTEGER NOT NULL REFERENCES metric_series(id),
      observed_at INTEGER NOT NULL,
      envelope_id TEXT NOT NULL,
      sample_index INTEGER NOT NULL,
      value REAL NOT NULL,
      previous_value REAL,
      PRIMARY KEY (series_id, observed_at, envelope_id, sample_index)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS metric_samples_by_age ON metric_samples(observed_at);
    CREATE TABLE IF NOT EXISTS metric_hours (
      series_id INTEGER NOT NULL REFERENCES metric_series(id),
      hour_at INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (series_id, hour_at)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS metric_hours_by_age ON metric_hours(hour_at);
  `);
  const registerSeries = sqlite.prepare(`
    INSERT INTO metric_series(observer_id, collector_id, key, kind, unit, first_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET first_at = min(first_at, excluded.first_at)
    RETURNING id
  `);
  const seriesForNode = sqlite.prepare(`
    SELECT s.id, s.key, s.kind, s.unit, s.observer_id AS observerId, s.collector_id AS collectorId
    FROM metric_series s
    JOIN topology_identities i ON i.identity = 'observer:' || s.observer_id
    WHERE i.node_id = ? AND s.first_at <= ? AND (? IS NULL OR key = ?)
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
  const samplesWithin = sqlite.prepare(`
    SELECT ${sampleColumns}
    FROM metric_samples WHERE series_id = ? AND observed_at BETWEEN ? AND ?
    ORDER BY observed_at, envelope_id, sample_index
  `);
  const expiredSamples = sqlite.prepare(`
    SELECT ${sampleColumns}, series_id AS seriesId, s.kind
    FROM metric_samples p JOIN metric_series s ON s.id = p.series_id
    WHERE observed_at < ?
    ORDER BY series_id, observed_at, envelope_id, sample_index
  `);
  const anyExpiredSample = sqlite.prepare(
    "SELECT 1 FROM metric_samples WHERE observed_at < ? LIMIT 1",
  );
  const anyExpiredHour = sqlite.prepare(
    "SELECT 1 FROM metric_hours WHERE hour_at < ? LIMIT 1",
  );
  const removeExpiredSamples = sqlite.prepare(
    "DELETE FROM metric_samples WHERE observed_at < ?",
  );
  const removeExpiredHours = sqlite.prepare(
    "DELETE FROM metric_hours WHERE hour_at < ?",
  );
  const getHour = sqlite.prepare(
    "SELECT data FROM metric_hours WHERE series_id = ? AND hour_at = ?",
  );
  const previousHour = sqlite.prepare(`
    SELECT hour_at AS "from", data FROM metric_hours WHERE series_id = ? AND hour_at < ?
    ORDER BY hour_at DESC LIMIT 1
  `);
  const nextHour = sqlite.prepare(`
    SELECT hour_at AS "from", data FROM metric_hours WHERE series_id = ? AND hour_at > ?
    ORDER BY hour_at LIMIT 1
  `);
  const hoursWithin = sqlite.prepare(`
    SELECT hour_at AS "from", data FROM metric_hours WHERE series_id = ? AND hour_at >= ? AND hour_at < ?
    ORDER BY hour_at
  `);
  const putHour = sqlite.prepare(`
    INSERT INTO metric_hours VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET data = excluded.data
  `);

  function sampleKey({ observedAt, envelopeId, sampleIndex }: SamplePosition) {
    return [observedAt, envelopeId, sampleIndex] as const;
  }

  function retainHour(id: number, from: number, hour: MetricHour): void {
    // A non-finite total cannot be encoded as JSON or returned as an exact increment.
    if (hour.kind === "counter" && !Number.isFinite(hour.delta)) {
      hour.delta = 0;
      hour.uncertain = true;
    }
    putHour.run(id, from, JSON.stringify(hour));
  }

  function precedingCounter(
    id: number,
    hourAt: number,
  ): CounterHour | undefined {
    const row = previousHour.get(id, hourAt) as StoredHour | undefined;
    return row === undefined
      ? undefined
      : (JSON.parse(row.data) as CounterHour);
  }

  function writeHistorical(
    id: number,
    kind: Series["kind"],
    sample: Sample,
  ): void {
    const from = floorHour(sample.observedAt);
    const stored = getHour.get(id, from) as
      | Pick<StoredHour, "data">
      | undefined;
    const hour =
      stored === undefined
        ? undefined
        : (JSON.parse(stored.data) as MetricHour);
    if (kind === "gauge") {
      retainHour(id, from, addGauge(hour as GaugeHour | undefined, sample));
      return;
    }
    const counter = hour as CounterHour | undefined;
    if (counter !== undefined && compareSamples(sample, counter.last) < 0) {
      retainHour(id, from, insertIntoCounterHour(counter, sample));
      return;
    }
    const next = nextHour.get(id, from) as StoredHour | undefined;
    const successor =
      next === undefined ? undefined : (JSON.parse(next.data) as CounterHour);
    const raw =
      successor === undefined
        ? (nextSample.get(id, ...sampleKey(sample)) as Sample | undefined)
        : undefined;
    sample.previousValue =
      counter?.last.value ??
      precedingCounter(id, from)?.last.value ??
      successor?.first.previousValue ??
      raw?.previousValue ??
      null;
    retainHour(id, from, appendCounter(counter, sample));
    if (next !== undefined && successor !== undefined) {
      updateCounterStart(successor, sample.value);
      retainHour(id, next.from, successor);
    } else if (raw !== undefined) {
      fixSample.run(sample.value, id, ...sampleKey(raw));
    }
  }

  function writeRaw(id: number, kind: Series["kind"], sample: Sample): void {
    if (kind === "counter") {
      const previous = previousSample.get(id, ...sampleKey(sample)) as
        | Sample
        | undefined;
      sample.previousValue =
        previous?.value ??
        precedingCounter(id, floorHour(sample.observedAt) + hourMs)?.last
          .value ??
        null;
      const next = nextSample.get(id, ...sampleKey(sample)) as
        | Sample
        | undefined;
      // The next sample may retain a predecessor that has already left the hourly ring.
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
    const rawFrom = now - rawRetentionMs;
    const { id, ...descriptor } = series;
    const sample = lastSample.get(id, rawFrom, at) as
      | Pick<Sample, "observedAt" | "value">
      | undefined;
    if (sample !== undefined)
      return { ...descriptor, ...sample, granularity: "raw" };
    const row = previousHour.get(id, floorHour(Math.min(at, rawFrom))) as
      | StoredHour
      | undefined;
    if (row === undefined || row.from < ceilHour(now - hourRetentionMs))
      return undefined;
    const hour = JSON.parse(row.data) as MetricHour;
    return {
      ...descriptor,
      observedAt: hour.kind === "gauge" ? hour.lastAt : hour.last.observedAt,
      value: hour.kind === "gauge" ? hour.avg : hour.last.value,
      granularity: "hour",
    };
  }

  function seriesFor(nodeId: string, at: number, key?: string): Series[] {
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

  return {
    /** The owning transaction compacts expired raw samples before placing new historical samples. */
    record(envelope: ObservationEnvelope, now: number): void {
      const { observerId, collectorId, observedAt, envelopeId } = envelope;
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
        if (observedAt >= now - rawRetentionMs) writeRaw(id, kind, sample);
        else if (floorHour(observedAt) >= ceilHour(now - hourRetentionMs))
          writeHistorical(id, kind, sample);
      }
    },
    needsMaintenance(now: number): boolean {
      return (
        anyExpiredSample.get(now - rawRetentionMs) !== undefined ||
        anyExpiredHour.get(ceilHour(now - hourRetentionMs)) !== undefined
      );
    },
    maintain(now: number): void {
      const cutoff = now - rawRetentionMs;
      let current:
        | { id: number; from: number; hour: MetricHour | undefined }
        | undefined;
      // Group consecutive rows so a large clock advance needs one write per series and hour.
      for (const item of expiredSamples.iterate(cutoff)) {
        const {
          kind,
          seriesId: id,
          ...sample
        } = item as Sample & { kind: Series["kind"]; seriesId: number };
        const from = floorHour(sample.observedAt);
        if (current?.id !== id || current.from !== from) {
          if (current?.hour !== undefined)
            retainHour(current.id, current.from, current.hour);
          const row = getHour.get(id, from) as
            | Pick<StoredHour, "data">
            | undefined;
          current = {
            id,
            from,
            hour:
              row === undefined
                ? undefined
                : (JSON.parse(row.data) as MetricHour),
          };
        }
        current.hour =
          kind === "gauge"
            ? addGauge(current.hour as GaugeHour | undefined, sample)
            : appendCounter(current.hour as CounterHour | undefined, sample);
      }
      if (current?.hour !== undefined)
        retainHour(current.id, current.from, current.hour);
      removeExpiredSamples.run(cutoff);
      removeExpiredHours.run(ceilHour(now - hourRetentionMs));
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
    readMetricWindow(
      nodeId: string,
      key: string,
      { from, at, now }: WindowBounds,
    ): MetricWindow | undefined {
      const series =
        latestForNode(nodeId, at, now, key).get(key)?.series ??
        seriesFor(nodeId, at, key)[0];
      if (series === undefined) return undefined;
      const { id, kind, unit } = series;
      const cutoff = now - rawRetentionMs;
      const historicalFrom = ceilHour(Math.max(from, now - hourRetentionMs));
      const historicalTo = floorHour(Math.min(at, cutoff));
      const rawFrom = Math.max(from, cutoff);
      const segments: Segment[] = [];
      let hourSegment: Extract<Segment, { granularity: "hour" }> | undefined;
      let latestAt: number | undefined;
      let delta: number | undefined;
      let uncertain = false;
      for (const row of hoursWithin.iterate(id, historicalFrom, historicalTo)) {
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
      const points = (samplesWithin.all(id, rawFrom, at) as Sample[]).map(
        ({ observedAt, value, previousValue }) => {
          latestAt = observedAt;
          const amount =
            kind === "counter" ? increment(previousValue, value) : undefined;
          if (amount !== undefined) delta = (delta ?? 0) + amount;
          return {
            observedAt,
            value,
            ...(amount === undefined || !Number.isFinite(amount)
              ? {}
              : { delta: amount }),
          };
        },
      );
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
  };
}

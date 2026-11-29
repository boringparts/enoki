export const hourMs = 3_600_000;
export const rawRetentionMs = 7 * 24 * hourMs;
export const hourRetentionMs = 365 * 24 * hourMs;

export const floorHour = (at: number): number =>
  Math.floor(at / hourMs) * hourMs;
export const ceilHour = (at: number): number => Math.ceil(at / hourMs) * hourMs;

export type SamplePosition = {
  observedAt: number;
  envelopeId: string;
  sampleIndex: number;
};
export type Sample = SamplePosition & {
  value: number;
  previousValue: number | null;
};

export type GaugeHour = {
  kind: "gauge";
  count: number;
  lastAt: number;
  min: number;
  avg: number;
  max: number;
};
export type CounterHour = {
  kind: "counter";
  count: number;
  first: Sample;
  last: SamplePosition & { value: number };
  delta: number;
  uncertain: boolean;
};

export type MetricHour = GaugeHour | CounterHour;

export function increment(
  previous: number | null,
  value: number,
): number | undefined {
  if (previous === null) return undefined;
  return value < previous ? value : value - previous;
}

export function hourDelta(hour: CounterHour): number | undefined {
  return !hour.uncertain &&
    Number.isFinite(hour.delta) &&
    (hour.count > 1 || hour.first.previousValue !== null)
    ? hour.delta
    : undefined;
}

export function addGauge(
  hour: GaugeHour | undefined,
  sample: Sample,
): GaugeHour {
  const { observedAt, value } = sample;
  if (hour === undefined)
    return {
      kind: "gauge",
      count: 1,
      lastAt: observedAt,
      min: value,
      avg: value,
      max: value,
    };
  const count = hour.count + 1;
  // Weight each term before adding so the average remains finite for large gauges.
  return {
    kind: "gauge",
    count,
    lastAt: Math.max(hour.lastAt, observedAt),
    min: Math.min(hour.min, value),
    avg: hour.avg * (hour.count / count) + value / count,
    max: Math.max(hour.max, value),
  };
}

export function appendCounter(
  hour: CounterHour | undefined,
  sample: Sample,
): CounterHour {
  const { previousValue, ...last } = sample;
  const delta =
    (hour?.delta ?? 0) + (increment(previousValue, sample.value) ?? 0);
  return {
    kind: "counter",
    count: (hour?.count ?? 0) + 1,
    first: hour?.first ?? sample,
    last,
    delta,
    uncertain: (hour?.uncertain ?? false) || !Number.isFinite(delta),
  };
}

export function updateCounterStart(
  hour: CounterHour,
  previousValue: number | null,
): void {
  const { first } = hour;
  const delta =
    hour.delta -
    (increment(first.previousValue, first.value) ?? 0) +
    (increment(previousValue, first.value) ?? 0);
  hour.delta = Number.isFinite(delta) ? delta : 0;
  hour.uncertain ||= !Number.isFinite(delta);
  hour.first = { ...first, previousValue };
}

/** Matches SQLite's BINARY collation when distinct envelopes share an observation time. */
export function compareSamples(
  left: SamplePosition,
  right: SamplePosition,
): number {
  return (
    left.observedAt - right.observedAt ||
    Buffer.compare(
      Buffer.from(left.envelopeId),
      Buffer.from(right.envelopeId),
    ) ||
    left.sampleIndex - right.sampleIndex
  );
}

export function insertIntoCounterHour(
  hour: CounterHour,
  sample: Sample,
): CounterHour {
  if (compareSamples(sample, hour.first) < 0) {
    const first = { ...sample, previousValue: hour.first.previousValue };
    updateCounterStart(hour, sample.value);
    return {
      ...hour,
      count: hour.count + 1,
      first,
      delta: hour.delta + (increment(first.previousValue, first.value) ?? 0),
    };
  }
  if (hour.count === 2) {
    const delta =
      hour.delta -
      (increment(hour.first.value, hour.last.value) ?? 0) +
      (increment(hour.first.value, sample.value) ?? 0) +
      (increment(sample.value, hour.last.value) ?? 0);
    return { ...hour, count: 3, delta };
  }
  // With a third original sample, the retained endpoints cannot identify both neighbors.
  return { ...hour, count: hour.count + 1, uncertain: true };
}

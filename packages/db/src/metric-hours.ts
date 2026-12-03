export const hourMs = 3_600_000;
export const rawRetentionMs = 365 * 24 * hourMs;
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

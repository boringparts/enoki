import { formatUnitValue, type UnitFormat } from "@enoki/core";

/** Formats a reading and includes the absolute UTC deadline for a countdown. */
export function formatReading(
  value: string | number | boolean | null | undefined,
  unit?: UnitFormat,
  at?: number,
): { text: string; title?: string | undefined } {
  if (value == null) return { text: "—" };
  if (typeof value !== "number") return { text: String(value) };

  const text = formatUnitValue(value, unit, { at });
  if (
    typeof unit !== "object" ||
    !("kind" in unit) ||
    unit.kind !== "countdown"
  ) {
    return { text };
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return { text };
  return {
    text,
    title: date
      .toISOString()
      .replace("T", " ")
      .replace(/(?:\.000)?Z$/u, " UTC"),
  };
}

/** Formats meter endpoints for the visible readout and its ARIA value text. */
export function formatMeterReading(
  {
    current,
    max,
    unit,
    detail,
  }: {
    current?: number | undefined;
    max?: number | undefined;
    unit?: UnitFormat | undefined;
    detail?: string | undefined;
  },
  at?: number,
): { text: string; title?: string | undefined } {
  const start = formatReading(current, unit, at);
  const end = formatReading(max, unit, at);
  const endpoints = `${start.text} / ${end.text}`;
  return {
    text: detail ? `${endpoints} · ${detail}` : endpoints,
    title:
      start.title && end.title
        ? `${start.title} / ${end.title}`
        : (start.title ?? end.title),
  };
}

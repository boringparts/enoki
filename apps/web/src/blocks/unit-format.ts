import {
  formatUnitValue,
  type ProgrammaticReading,
  type UnitFormat,
} from "@enoki/core";

/** Formats a reading and includes the absolute UTC deadline for a countdown. */
export function formatReading(
  value: string | number | boolean | null | undefined,
  unit?: UnitFormat,
  at?: number,
): { text: string; title?: string | undefined } {
  if (value == null) return { text: "—" };
  if (typeof value !== "number") return { text: String(value) };

  const text = formatUnitValue(value, unit, { at });
  if (unit?.kind !== "countdown") return { text };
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

/** Formats an optional probe or alert programmatic reading using the core unit formatter. */
export function formatProgrammaticReading(
  reading: ProgrammaticReading | undefined,
  at?: number,
): { text: string; title?: string | undefined } | undefined {
  if (reading === undefined) return undefined;
  return "unit" in reading
    ? formatReading(reading.value, reading.unit, at)
    : formatReading(reading.value, undefined, at);
}

/** Formats both meter endpoints, or uses a supplied status for missing readings. */
export function formatMeterReading(
  {
    current,
    max,
    unit,
  }: {
    current?: number | undefined;
    max?: number | undefined;
    unit?: UnitFormat | undefined;
  },
  at?: number,
  missingText?: string,
): { text: string; title?: string | undefined } {
  if (missingText !== undefined && current === undefined && max === undefined)
    return { text: missingText };
  const start = formatReading(current ?? missingText, unit, at);
  const end = formatReading(max ?? missingText, unit, at);
  return {
    text: `${start.text} / ${end.text}`,
    title:
      start.title && end.title
        ? `${start.title} / ${end.title}`
        : (start.title ?? end.title),
  };
}

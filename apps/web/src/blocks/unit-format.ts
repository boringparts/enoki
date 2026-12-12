import {
  formatUnitValue,
  type ProgrammaticReading,
  type UnitFormat,
  type UnitFormatContext,
} from "@enoki/core";

import {
  formatLocalChineseTimestamp,
  formatLocalTimestamp,
} from "../state/local-time.ts";

/**
 * Formats a numeric reading for Web views using the browser's local time zone for semantic
 * timestamps while delegating all other units to `@enoki/core`.
 */
export function formatWebUnitValue(
  value: number,
  unit?: UnitFormat,
  context: UnitFormatContext = {},
): string {
  if (!Number.isFinite(value)) return "—";
  if (unit?.kind === "timestamp") return formatLocalChineseTimestamp(value);
  return formatUnitValue(value, unit, context);
}

/** Formats a reading and includes the absolute local-time deadline for a countdown. */
export function formatReading(
  value: string | number | boolean | null | undefined,
  unit?: UnitFormat,
  at?: number,
): { text: string; title?: string | undefined } {
  if (value == null) return { text: "—" };
  if (typeof value !== "number") return { text: String(value) };

  const text = formatWebUnitValue(value, unit, { at });
  if (unit?.kind !== "countdown") return { text };
  const title = formatLocalTimestamp(value);
  return title === "—" ? { text } : { text, title };
}

/** Formats an optional probe or alert programmatic reading for Web display using local time formatting. */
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

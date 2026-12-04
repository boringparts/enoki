import { formatUnitValue, type UnitFormat } from "@enoki/core";

const legacyUnits: Record<string, UnitFormat> = {
  bytes: "B",
  bps: "bit/s",
  s: "s",
  ms: "ms",
  pct: "%",
  celsius: "°C",
  watts: "W",
  volts: "V",
  count: "",
};

/** Resolves legacy L1 physical unit tokens into declarative `UnitFormat` rules. */
export function resolveUnitFormat(unit?: UnitFormat): UnitFormat | undefined {
  if (typeof unit === "string" && Object.hasOwn(legacyUnits, unit)) {
    return legacyUnits[unit];
  }
  return unit;
}

/** Formats a numeric reading using `@enoki/core`'s declarative `UnitFormat` rules. */
export function formatBlockUnit(value: number, unit?: UnitFormat): string {
  return formatUnitValue(value, resolveUnitFormat(unit));
}

/** Formats a table cell value, applying `UnitFormat` scaling when the cell is numeric. */
export function formatTableCell(
  value: string | number | undefined,
  unit?: UnitFormat,
): string {
  if (value === undefined) return "—";
  if (typeof value === "string") return value;
  return formatBlockUnit(value, unit);
}

/** Formats the `"current / max · detail"` summary string shared by meter headers and ARIA text. */
export function formatMeterReading({
  current,
  max,
  unit,
  detail,
}: {
  current?: number | undefined;
  max?: number | undefined;
  unit?: UnitFormat | undefined;
  detail?: string | undefined;
}): string {
  const currentText =
    current === undefined ? "—" : formatBlockUnit(current, unit);
  const maxText = max === undefined ? "—" : formatBlockUnit(max, unit);
  return detail
    ? `${currentText} / ${maxText} · ${detail}`
    : `${currentText} / ${maxText}`;
}

/**
 * Returns whether a table column should be right-aligned. Explicit `align`
 * takes precedence; otherwise columns declaring a `unit` auto-align right.
 */
export function isTableColumnRightAligned(column: {
  unit?: UnitFormat | undefined;
  align?: "left" | "right" | undefined;
}): boolean {
  if (column.align !== undefined) return column.align === "right";
  return column.unit !== undefined;
}

/**
 * Resolves the scale divisor and unit suffix for a reference magnitude so
 * chart axes and multi-series comparisons share a consistent scale step.
 */
export function resolveUnitStep(
  referenceMagnitude: number,
  unit?: UnitFormat,
): { divisor: number; suffix: string } {
  const resolved = resolveUnitFormat(unit);
  if (resolved === undefined) return { divisor: 1, suffix: "" };
  if (typeof resolved === "string") return { divisor: 1, suffix: resolved };
  const abs = Math.abs(referenceMagnitude);
  if ("base" in resolved) {
    let divisor = 1;
    let index = 0;
    while (
      Number.isFinite(abs) &&
      abs / divisor >= resolved.base &&
      index < resolved.units.length - 1
    ) {
      divisor *= resolved.base;
      index += 1;
    }
    return { divisor, suffix: resolved.units[index]! };
  }
  let chosen = resolved.steps[0];
  for (let index = 1; index < resolved.steps.length; index += 1) {
    const candidate = resolved.steps[index]!;
    if (Number.isFinite(abs) && abs >= candidate[0]) {
      chosen = candidate;
    } else {
      break;
    }
  }
  return { divisor: chosen[0], suffix: chosen[1] };
}

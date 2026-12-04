import { formatUnitValue, type UnitFormat } from "@enoki/core";

/** Formats a numeric reading using `@enoki/core`'s declarative `UnitFormat` rules. */
export function formatBlockUnit(value: number, unit?: UnitFormat): string {
  return formatUnitValue(value, unit);
}

/** Formats a table cell value, applying `UnitFormat` scaling when the cell is numeric. */
export function formatTableCell(
  value: string | number | boolean | null | undefined,
  unit?: UnitFormat,
): string {
  if (value === null || value === undefined) return "—";
  return typeof value === "number"
    ? formatBlockUnit(value, unit)
    : String(value);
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

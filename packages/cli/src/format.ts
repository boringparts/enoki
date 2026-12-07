import {
  formatUnitValue,
  type LensBlockOutcome,
  type LensPartial,
  type ProgrammaticReading,
  type UnitFormat,
} from "@enoki/core";
import stringWidth from "fast-string-width";

export const structuredOutput = {
  description: "Machine-readable JSON",
} as const;

export type TableColumn = {
  readonly title: string;
  readonly align?: "left" | "right" | undefined;
};

/** Formats visual-width-aligned terminal tables for CLI outputs using fast-string-width. */
export function formatTable(
  columns: readonly TableColumn[],
  rows: readonly (readonly string[])[],
  indent = "",
): string[] {
  if (columns.length === 0) return [];
  const allRows = [columns.map((col) => col.title), ...rows];
  const widths = columns.map((_, colIndex) =>
    allRows.reduce(
      (max, row) => Math.max(max, stringWidth(row[colIndex] ?? "")),
      0,
    ),
  );
  return allRows.map((row) => {
    const line = columns
      .map((col, colIndex) => {
        const cell = row[colIndex] ?? "";
        const pad = " ".repeat(
          Math.max(0, widths[colIndex]! - stringWidth(cell)),
        );
        if (col.align === "right") return `${pad}${cell}`;
        return colIndex === columns.length - 1 ? cell : `${cell}${pad}`;
      })
      .join("  ");
    return `${indent}${line}`;
  });
}

export function formatTime(at: number): string {
  return new Date(at).toISOString();
}

export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const units = [
    [Math.floor(seconds / 86_400), "d"],
    [Math.floor((seconds % 86_400) / 3600), "h"],
    [Math.floor((seconds % 3600) / 60), "m"],
    [seconds % 60, "s"],
  ] as const;
  return (
    units
      .filter(([value]) => value > 0)
      .slice(0, 2)
      .map(([value, unit]) => `${value}${unit}`)
      .join(" ") || "0s"
  );
}

export function formatReading(
  reading: ProgrammaticReading,
  at?: number,
): string {
  if (typeof reading.value === "number") {
    const unit = "unit" in reading ? reading.unit : undefined;
    return formatUnitValue(
      reading.value,
      unit,
      at === undefined ? undefined : { at },
    );
  }
  return String(reading.value);
}

export function formatBytes(bytes: number): string {
  return formatUnitValue(bytes, { kind: "bytes" });
}

function previewValue(
  value: number | string | boolean | null | undefined,
  unit: UnitFormat | undefined,
  at: number,
): string {
  if (value === null || value === undefined) return "—";
  return typeof value === "number"
    ? formatUnitValue(value, unit, { at })
    : String(value);
}

function tableReadings(
  { columns, rows = [] }: LensPartial,
  at: number,
): string[] {
  if (!columns?.length) return [];
  const readings = columns.map(({ key, label, unit }, index) => {
    const values = rows.map((row) => row[key]);
    const cells = [
      label,
      ...values.map((value) => previewValue(value, unit, at)),
    ];
    const widths = cells.map((cell) => stringWidth(cell));
    const width = widths.reduce(
      (max, cellWidth) => Math.max(max, cellWidth),
      0,
    );
    const rightAligned =
      unit !== undefined || values.some((value) => typeof value === "number");
    return cells.map((cell, row) => {
      const padding = " ".repeat(width - widths[row]!);
      if (rightAligned) return padding + cell;
      return index === columns.length - 1 ? cell : cell + padding;
    });
  });
  return Array.from({ length: rows.length + 1 }, (_, row) =>
    readings.map((column) => column[row]).join(" | "),
  );
}

function seriesReadings({ lines, unit }: LensPartial, at: number): string[] {
  return (lines ?? []).map(({ label, points, buckets }) => {
    const latest =
      points?.findLast(([, value]) => value !== null)?.[1] ??
      buckets?.findLast(([, , value]) => value !== null)?.[2];
    return `Latest ${label}: ${previewValue(latest, unit, at)}`;
  });
}

function comparisonReadings(
  { fields, items, unit }: LensPartial,
  at: number,
): string[] {
  return (items ?? []).map((item) => {
    const reading =
      "values" in item
        ? fields
            ?.map(
              ({ key, label }) =>
                `${label}: ${previewValue(item.values[key], unit, at)}`,
            )
            .join(" | ")
        : previewValue(item.value, unit, at);
    return `${item.label}: ${reading ?? "—"}`;
  });
}

function meterReading({ current, max, unit }: LensPartial, at: number): string {
  return `${previewValue(current, unit, at)}/${previewValue(max, unit, at)}`;
}

function partialReadings(
  outcome: Extract<LensBlockOutcome, { status: "insufficient" }>,
  at: number,
): string[] {
  const { partial } = outcome;
  if (partial === undefined) return [];
  switch (outcome.kind) {
    case "stat":
      return partial.value === undefined
        ? []
        : [previewValue(partial.value, partial.unit, at)];
    case "meter":
      return partial.current === undefined && partial.max === undefined
        ? []
        : [meterReading(partial, at)];
    case "table":
      return tableReadings(partial, at);
    case "series":
      return seriesReadings(partial, at);
    case "comparison":
      return comparisonReadings(partial, at);
  }
}

/** Formats one lens view block outcome for `push` previews and `enoki node` view sections. */
export function formatLensOutcome(
  outcome: LensBlockOutcome,
  at: number,
): [string, ...string[]] {
  if (outcome.status === "not_applicable") return ["not applicable"];
  if (outcome.status === "insufficient")
    return [
      `${outcome.title} (insufficient data)`,
      ...partialReadings(outcome, at),
    ];
  if (outcome.status === "failed")
    return [`${outcome.title} (failed: ${outcome.error})`];
  const { block } = outcome;
  switch (block.kind) {
    case "stat":
      return [`${block.title} ${previewValue(block.value, block.unit, at)}`];
    case "meter":
      return [`${block.title} ${meterReading(block, at)}`];
    case "table":
      return [
        `${block.title} (${block.rows.length} rows)`,
        ...tableReadings(block, at),
      ];
    case "series": {
      const count =
        block.bucketSeconds === undefined
          ? `${block.lines.length} series`
          : `${block.lines.length} series, ${block.lines[0]?.buckets?.length ?? 0} buckets @ ${block.bucketSeconds}s`;
      return [`${block.title} (${count})`, ...seriesReadings(block, at)];
    }
    case "comparison": {
      const count =
        block.fields === undefined
          ? `${block.items.length} items`
          : `${block.items.length} items, ${block.fields.length} fields`;
      return [`${block.title} (${count})`, ...comparisonReadings(block, at)];
    }
  }
}

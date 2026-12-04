import { formatUnitValue, type UnitFormat, type ViewBlock } from "@enoki/core";

export type CompactBlock = Extract<ViewBlock, { kind: "meter" | "stat" }>;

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

export function metricValue(value: number, unit?: UnitFormat): string {
  const resolved =
    typeof unit === "string" && Object.hasOwn(legacyUnits, unit)
      ? legacyUnits[unit]
      : unit;
  return formatUnitValue(value, resolved);
}

export function meterCurrent(
  block: Extract<CompactBlock, { kind: "meter" }>,
): string {
  const formatted = metricValue(block.current, block.unit);
  return block.detail ? `${formatted} · ${block.detail}` : formatted;
}

export function compactBlocks(blocks: ViewBlock[]): CompactBlock[] {
  return [
    ...blocks.filter((block) => block.kind === "meter"),
    ...blocks.filter((block) => block.kind === "stat"),
  ];
}

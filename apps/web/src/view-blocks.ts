import type { ViewBlock } from "@enoki/core";

export type CompactBlock = Extract<ViewBlock, { kind: "meter" | "stat" }>;

const digits = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const units = {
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

export function metricValue(value: number, unit?: keyof typeof units): string {
  const label = unit === undefined ? "" : units[unit];
  return label ? `${digits.format(value)} ${label}` : digits.format(value);
}

export function meterCurrent(
  block: Extract<CompactBlock, { kind: "meter" }>,
): string {
  return block.displayCurrent ?? metricValue(block.current, block.unit);
}

export function compactBlocks(blocks: ViewBlock[]): CompactBlock[] {
  return [
    ...blocks.filter((block) => block.kind === "meter"),
    ...blocks.filter((block) => block.kind === "stat"),
  ];
}

import {
  calculateCheckAvailability,
  checkAvailabilityTier,
  knownCheckCount,
  type CheckCounts,
  type CheckDailyCount,
  type CheckUptimeSummary,
  type RecentCheckEvaluations,
} from "@enoki/core";

/** Shared check-row shape accepted from `/api/nodes/:nodeId` and `/api/check-results`. */
export type CheckRowItem = {
  checkId: string;
  revisionId?: number | undefined;
  name: string;
  status?: "evaluated" | "failed" | "insufficient" | undefined;
  recent?: RecentCheckEvaluations | undefined;
  uptime?: CheckUptimeSummary | undefined;
  counts?: CheckCounts | undefined;
  days?: CheckDailyCount[] | undefined;
};

const dayMs = 86_400_000;
const percentFormat = new Intl.NumberFormat("zh-CN", {
  style: "percent",
  maximumFractionDigits: 1,
});

export const availabilityToneClasses: Record<
  ReturnType<typeof checkAvailabilityTier>,
  string
> = {
  unknown: "border-line bg-paper text-muted",
  healthy: "border-emerald-200 bg-emerald-50 text-emerald-800",
  warning: "border-amber-200 bg-amber-50 text-amber-800",
  critical: "border-rose-200 bg-rose-50 text-rose-800",
};

/** Formats 90-day check availability without rounding below-threshold values up to a higher tier. */
export function formatCheckAvailability(counts: CheckCounts): string {
  const known = knownCheckCount(counts);
  if (known === 0) return "—";
  const formatted = percentFormat.format(counts.up / known);
  if (
    (counts.up < known && formatted === percentFormat.format(1)) ||
    (counts.up * 100 < known * 99 &&
      formatted === percentFormat.format(0.99)) ||
    (counts.up * 100 < known * 95 && formatted === percentFormat.format(0.95))
  ) {
    const truncated = Math.floor((counts.up * 1000) / known) / 1000;
    return percentFormat.format(truncated);
  }
  return formatted;
}

/** Resolves the 90-day summary from either enriched API fields or legacy fixture counts. */
export function resolveCheckUptimeSummary(
  item: CheckRowItem,
): CheckUptimeSummary {
  if (item.uptime !== undefined) return item.uptime;
  const counts = item.counts ?? { up: 0, degraded: 0, down: 0, unknown: 0 };
  const days = item.days ?? [];
  const from = days[0]?.from ?? 0;
  const to = days.length ? days.at(-1)!.from + dayMs - 1 : from;
  return {
    from,
    to,
    status: "available",
    availability: calculateCheckAvailability(counts),
    counts,
    days,
    gaps: [],
  };
}

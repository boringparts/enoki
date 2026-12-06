import {
  checkAvailabilityTier,
  knownCheckCount,
  type CheckAvailabilitySummary,
  type CheckCounts,
  type RecentCheckEvaluations,
} from "@enoki/core";

/** Shared check-row shape accepted from `/api/nodes/:nodeId` and `/api/check-results`. */
export type CheckRowItem = {
  checkId: string;
  revisionId?: number | undefined;
  name: string;
  status?: "evaluated" | "failed" | "insufficient" | undefined;
  recent?: RecentCheckEvaluations | undefined;
  availability?: CheckAvailabilitySummary | undefined;
};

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

const emptyAvailability: CheckAvailabilitySummary = {
  from: 0,
  to: 0,
  status: "available",
  availability: null,
  counts: { up: 0, degraded: 0, down: 0, unknown: 0 },
  days: [],
  gaps: [],
};

/** Resolves the embedded 90-day summary, falling back to an empty window when none was requested. */
export function resolveCheckAvailabilitySummary(
  item: CheckRowItem,
): CheckAvailabilitySummary {
  return item.availability ?? emptyAvailability;
}

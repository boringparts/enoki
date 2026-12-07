import {
  knownProbeCount,
  probeAvailabilityTier,
  type ProbeAvailabilitySummary,
  type ProbeCounts,
  type RecentProbeEvaluations,
} from "@enoki/core";

/** Shared probe-row shape accepted from `/api/probe-results` and test fixtures. */
export type ProbeRowItem = {
  probeId: string;
  revisionId?: number | undefined;
  name: string;
  status?: "evaluated" | "failed" | "insufficient" | undefined;
  recent?: RecentProbeEvaluations | undefined;
  availability?: ProbeAvailabilitySummary | undefined;
};

const percentFormat = new Intl.NumberFormat("zh-CN", {
  style: "percent",
  maximumFractionDigits: 1,
});

export const availabilityToneClasses: Record<
  ReturnType<typeof probeAvailabilityTier>,
  string
> = {
  unknown: "border-line bg-paper text-muted",
  healthy: "border-emerald-200 bg-emerald-50 text-emerald-800",
  warning: "border-amber-200 bg-amber-50 text-amber-800",
  critical: "border-rose-200 bg-rose-50 text-rose-800",
};

/** Formats 90-day probe availability without rounding below-threshold values up to a higher tier. */
export function formatProbeAvailability(counts: ProbeCounts): string {
  const known = knownProbeCount(counts);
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

const emptyAvailability: ProbeAvailabilitySummary = {
  from: 0,
  to: 0,
  status: "available",
  availability: null,
  counts: { up: 0, down: 0, unknown: 0 },
  days: [],
  gaps: [],
};

/** Resolves the embedded 90-day summary, falling back to an empty window when none was requested. */
export function resolveProbeAvailabilitySummary(
  item: ProbeRowItem,
): ProbeAvailabilitySummary {
  return item.availability ?? emptyAvailability;
}

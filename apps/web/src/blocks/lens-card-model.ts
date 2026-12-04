import type { LensCardOutcome, LensPartial } from "@enoki/core";

import {
  hasComparisonValues,
  isMultiMetricItem,
  isSeriesLineAvailable,
} from "../charts/chart-data.ts";
import type {
  ComparisonChartInput,
  SeriesChartInput,
} from "../charts/types.ts";

type CardState = "available" | "partial" | "insufficient" | "failed";
type VisibleOutcome = Exclude<LensCardOutcome, { status: "not_applicable" }>;

type CardMetadata = {
  lensId: string;
  blockId: string;
  nodeId: string | undefined;
  title: string;
  stale: boolean;
  state: CardState;
  missing?: string | undefined;
};

export type LensCardModel = CardMetadata &
  (
    | {
        kind: "stat";
        content: Pick<LensPartial, "value" | "unit" | "subtitle">;
      }
    | {
        kind: "meter";
        content: Pick<
          LensPartial,
          "current" | "max" | "ratio" | "unit" | "detail"
        >;
      }
    | {
        kind: "table";
        content: Pick<LensPartial, "columns" | "rows">;
      }
    | { kind: "series"; content: SeriesChartInput | undefined }
    | { kind: "comparison"; content: ComparisonChartInput | undefined }
  );

export type ScalarLensCard = Extract<LensCardModel, { kind: "meter" | "stat" }>;

function cardState(
  status: VisibleOutcome["status"],
  hasData: boolean,
  hasMissing = false,
): CardState {
  if (status === "failed") return "failed";
  if (!hasData) return "insufficient";
  return status === "insufficient" || hasMissing ? "partial" : "available";
}

function missingLabel(items: readonly string[]): string | undefined {
  return items.length > 0 ? `缺 ${items.join("、")}` : undefined;
}

function comparisonMissingItems(input: ComparisonChartInput): string[] {
  return input.items.flatMap((item) => {
    if (isMultiMetricItem(item)) {
      return (input.fields ?? [])
        .filter((field) => item.values[field.key] == null)
        .map((field) => `${item.label}:${field.label}`);
    }
    return item.value == null ? [item.label] : [];
  });
}

function toLensCard(
  outcome: VisibleOutcome,
  at: number | undefined,
): LensCardModel {
  const block = outcome.status === "available" ? outcome.block : undefined;
  const partial =
    outcome.status === "insufficient" ? outcome.partial : undefined;
  const metadata = {
    lensId: block?.lensId ?? outcome.lensId,
    blockId: outcome.blockId,
    nodeId: outcome.nodeId,
    title: block?.title ?? outcome.title,
    stale:
      block?.stale ??
      (outcome.status === "insufficient" ? (outcome.stale ?? false) : false),
  };
  const kind = block?.kind ?? outcome.kind;
  switch (kind) {
    case "stat": {
      const data = block?.kind === "stat" ? block : partial;
      return {
        ...metadata,
        kind,
        state: cardState(outcome.status, data?.value !== undefined),
        content: {
          value: data?.value,
          unit: data?.unit,
          subtitle: data?.subtitle,
        },
      };
    }
    case "meter": {
      const data = block?.kind === "meter" ? block : partial;
      const hasData = data?.current !== undefined && data.max !== undefined;
      return {
        ...metadata,
        kind,
        state: cardState(outcome.status, hasData),
        content: {
          current: data?.current,
          max: data?.max,
          ratio: data?.ratio,
          unit: data?.unit,
          detail: data?.detail,
        },
      };
    }
    case "table": {
      const data = block?.kind === "table" ? block : partial;
      const hasData =
        block?.kind === "table" ||
        ((data?.columns?.length ?? 0) > 0 && (data?.rows?.length ?? 0) > 0);
      return {
        ...metadata,
        kind,
        state: cardState(outcome.status, hasData),
        content: { columns: data?.columns, rows: data?.rows },
      };
    }
    case "series": {
      const data = block?.kind === "series" ? block : partial;
      const lines = data?.lines ?? [];
      const missing = lines.filter((line) => !isSeriesLineAvailable(line));
      const hasData = lines.length > missing.length;
      const content: SeriesChartInput | undefined =
        data === undefined
          ? undefined
          : {
              blockId: metadata.blockId,
              title: metadata.title,
              at,
              stale: metadata.stale,
              unit: data.unit,
              windowSeconds: data.windowSeconds,
              bucketSeconds: data.bucketSeconds,
              relation: data.relation,
              capacity: data.capacity,
              from: data.from,
              to: data.to,
              lines,
            };
      return {
        ...metadata,
        kind,
        state: cardState(outcome.status, hasData, missing.length > 0),
        missing: hasData
          ? missingLabel(missing.map((line) => line.label))
          : undefined,
        content,
      };
    }
    case "comparison": {
      const data = block?.kind === "comparison" ? block : partial;
      const content: ComparisonChartInput | undefined =
        data === undefined
          ? undefined
          : {
              blockId: metadata.blockId,
              title: metadata.title,
              at,
              stale: metadata.stale,
              unit: data.unit,
              partial: outcome.status === "insufficient",
              composition: data.composition,
              total: data.total,
              fields: data.fields,
              items: data.items ?? [],
            };
      const hasData =
        block?.kind === "comparison" ||
        (content !== undefined && hasComparisonValues(content));
      return {
        ...metadata,
        kind,
        state: cardState(outcome.status, hasData),
        missing:
          outcome.status === "insufficient" && hasData && content !== undefined
            ? missingLabel(comparisonMissingItems(content))
            : undefined,
        content,
      };
    }
  }
}

/** Resolves cards in server order and gives each chart the observation time of its readings. */
export function normalizeLensCards(
  outcomes: readonly LensCardOutcome[] = [],
  overrides?: ReadonlyMap<string, LensCardOutcome>,
  at?: number,
): LensCardModel[] {
  const cards: LensCardModel[] = [];
  for (const original of outcomes) {
    const outcome = overrides?.get(original.blockId) ?? original;
    if (outcome.status !== "not_applicable")
      cards.push(toLensCard(outcome, at));
  }
  return cards;
}

/** Lists meters before stats and preserves the server order within each kind. */
export function partitionScalarLensCards(cards: readonly LensCardModel[]) {
  const meters = cards.filter((card) => card.kind === "meter");
  const stats = cards.filter((card) => card.kind === "stat");
  return { meters, stats, ordered: [...meters, ...stats] };
}

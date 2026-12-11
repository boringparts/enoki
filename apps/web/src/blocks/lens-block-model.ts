import type { LensBlockOutcome, LensPartial, UnitFormat } from "@enoki/core";

import {
  hasComparisonValues,
  hasSeriesSamples,
  isMultiMetricItem,
} from "../charts/chart-data.ts";
import type {
  ComparisonChartInput,
  SeriesChartInput,
} from "../charts/types.ts";
import { describeLensFailure } from "./lens-failure.ts";

type BlockViewState = "available" | "partial" | "insufficient" | "failed";
type VisibleOutcome = Exclude<LensBlockOutcome, { status: "not_applicable" }>;

export type TableColumn = {
  readonly key: string;
  readonly label?: string | undefined;
  readonly unit?: UnitFormat | undefined;
};

type BlockMetadata = {
  lensId: string;
  blockId: string;
  nodeId: string | undefined;
  title: string;
  stale: boolean;
  state: BlockViewState;
  missing?: string | undefined;
  failureReason?: string | undefined;
};

export type LensBlockModel = BlockMetadata &
  (
    | {
        kind: "stat";
        content: Pick<LensPartial, "value" | "unit">;
      }
    | {
        kind: "meter";
        content: Pick<LensPartial, "current" | "max" | "ratio" | "unit">;
      }
    | {
        kind: "table";
        content: Pick<LensPartial, "rows"> & {
          columns: readonly TableColumn[];
        };
      }
    | { kind: "series"; content: SeriesChartInput | undefined }
    | { kind: "comparison"; content: ComparisonChartInput | undefined }
  );

export type ScalarLensBlock = Extract<
  LensBlockModel,
  { kind: "meter" | "stat" }
>;

function blockState(
  status: VisibleOutcome["status"],
  hasData: boolean,
  hasMissing = false,
): BlockViewState {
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

function toLensBlock(
  outcome: VisibleOutcome,
  at: number | undefined,
): LensBlockModel {
  const block = outcome.status === "available" ? outcome.block : undefined;
  const partial =
    outcome.status === "insufficient" ? outcome.partial : undefined;
  const metadata = {
    lensId: block?.lensId ?? outcome.lensId,
    blockId: outcome.blockId,
    nodeId: outcome.nodeId,
    title: block?.title ?? outcome.title,
    failureReason:
      outcome.status === "failed"
        ? describeLensFailure(outcome.error)
        : undefined,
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
        state: blockState(outcome.status, data?.value !== undefined),
        content: {
          value: data?.value,
          unit: data?.unit,
        },
      };
    }
    case "meter": {
      const data = block?.kind === "meter" ? block : partial;
      const hasData = data?.current !== undefined && data.max !== undefined;
      return {
        ...metadata,
        kind,
        state: blockState(outcome.status, hasData),
        content: {
          current: data?.current,
          max: data?.max,
          ratio: data?.ratio,
          unit: data?.unit,
        },
      };
    }
    case "table": {
      const data = block?.kind === "table" ? block : partial;
      const rows = data?.rows;
      // A partial table can provide rows without columns. Use these keys only
      // to align cells across the returned rows.
      const columns: readonly TableColumn[] =
        data?.columns ??
        Array.from(
          new Set(rows?.flatMap((row) => Object.keys(row))),
          (key) => ({
            key,
          }),
        );
      const hasData =
        block?.kind === "table" ||
        (rows?.some((row) =>
          columns.some(
            ({ key }) => Object.hasOwn(row, key) && row[key] != null,
          ),
        ) ??
          false);
      return {
        ...metadata,
        kind,
        state: blockState(outcome.status, hasData),
        content: { columns, rows },
      };
    }
    case "series": {
      const data = block?.kind === "series" ? block : partial;
      const lines = data?.lines ?? [];
      const missing = lines.filter((line) => !hasSeriesSamples(line));
      const hasData = lines.length > missing.length;
      const hasGap =
        missing.length > 0 ||
        lines.some((line) => line.status === "insufficient");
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
        state: blockState(outcome.status, hasData, hasGap),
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
        state: blockState(outcome.status, hasData),
        missing:
          outcome.status === "insufficient" && hasData && content !== undefined
            ? missingLabel(comparisonMissingItems(content))
            : undefined,
        content,
      };
    }
  }
}

/** Resolves blocks in server order and gives each block the observation time of its readings. */
export function normalizeLensBlocks(
  outcomes: readonly LensBlockOutcome[] = [],
  overrides?: ReadonlyMap<string, LensBlockOutcome>,
  at?: number,
): LensBlockModel[] {
  const blocks: LensBlockModel[] = [];
  for (const original of outcomes) {
    const outcome = overrides?.get(original.blockId) ?? original;
    if (outcome.status !== "not_applicable")
      blocks.push(toLensBlock(outcome, at));
  }
  return blocks;
}

/** Lists meters before stats and preserves the server order within each kind. */
export function partitionScalarLensBlocks(blocks: readonly LensBlockModel[]) {
  const meters = blocks.filter((block) => block.kind === "meter");
  const stats = blocks.filter((block) => block.kind === "stat");
  return { meters, stats, ordered: [...meters, ...stats] };
}

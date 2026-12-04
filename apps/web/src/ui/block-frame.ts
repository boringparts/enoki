import type { LensCardOutcome, LensPartial, ViewBlock } from "@enoki/core";

export type BlockFrameState =
  | "available"
  | "partial"
  | "insufficient"
  | "failed"
  | "hidden";

export type OutcomePresentation = {
  readonly state: BlockFrameState;
  readonly lensId: string;
  readonly blockId: string;
  readonly kind: LensCardOutcome["kind"];
  readonly title: string;
  readonly stale: boolean;
  readonly block: ViewBlock | undefined;
  readonly partial: LensPartial | undefined;
};

type PartialSeriesLine = NonNullable<LensPartial["lines"]>[number];

function hasSeriesLineValues(line: PartialSeriesLine): boolean {
  return (
    (line.points?.some(([, value]) => value !== null) ?? false) ||
    (line.buckets?.some(([, , value]) => value !== null) ?? false)
  );
}

function assertNever(value: never): never {
  throw new Error(`Unhandled case: ${String(value)}`);
}

function hasPartialViewData(
  kind: LensCardOutcome["kind"],
  partial: LensPartial | undefined,
): boolean {
  if (partial === undefined) return false;
  switch (kind) {
    case "stat":
      return partial.value !== undefined;
    case "meter":
      return partial.current !== undefined && partial.max !== undefined;
    case "table":
      return (
        (partial.columns?.length ?? 0) > 0 && (partial.rows?.length ?? 0) > 0
      );
    case "series":
      return partial.lines?.some(hasSeriesLineValues) ?? false;
    case "comparison":
      return (
        partial.items?.some((item) =>
          "values" in item
            ? Object.values(item.values).some(
                (val) => val !== null && Number.isFinite(val),
              )
            : item.value !== undefined && Number.isFinite(item.value),
        ) ?? false
      );
    default:
      return assertNever(kind);
  }
}

function isSeriesBlockInsufficient(
  block: Extract<ViewBlock, { kind: "series" }>,
  hasPartialData?: boolean,
): BlockFrameState {
  const hydratedOnBlock = block.lines.some(
    (line) =>
      line.status !== undefined ||
      line.points !== undefined ||
      line.buckets !== undefined,
  );
  if (hydratedOnBlock) {
    const anyValues = hasPartialData ?? block.lines.some(hasSeriesLineValues);
    const anyMissing = block.lines.some(
      (line) => line.status === "insufficient" || !hasSeriesLineValues(line),
    );
    if (!anyValues) return "insufficient";
    if (anyMissing) return "partial";
    return "available";
  }
  return hasPartialData === false ? "insufficient" : "available";
}

function resolveAvailableBlockState(
  block: ViewBlock,
  hasPartialData?: boolean,
): BlockFrameState {
  switch (block.kind) {
    case "series":
      return isSeriesBlockInsufficient(block, hasPartialData);
    case "stat":
    case "meter":
    case "table":
    case "comparison":
      return "available";
    default:
      return assertNever(block);
  }
}

/**
 * Classifies a `LensCardOutcome` into the unified four-state surface matrix
 * shared by `BlockFrame` and `CompactBlockFrame`.
 */
export function resolveOutcomePresentation(
  outcome: LensCardOutcome,
  options?: { hasPartialData?: boolean | undefined },
): OutcomePresentation {
  switch (outcome.status) {
    case "not_applicable":
      return {
        state: "hidden",
        lensId: outcome.lensId,
        blockId: outcome.blockId,
        kind: outcome.kind,
        title: outcome.title,
        stale: false,
        block: undefined,
        partial: undefined,
      };
    case "failed":
      return {
        state: "failed",
        lensId: outcome.lensId,
        blockId: outcome.blockId,
        kind: outcome.kind,
        title: outcome.title,
        stale: false,
        block: undefined,
        partial: undefined,
      };
    case "available": {
      const { block } = outcome;
      return {
        state: resolveAvailableBlockState(block, options?.hasPartialData),
        lensId: block.lensId ?? outcome.lensId,
        blockId: outcome.blockId,
        kind: outcome.kind,
        title: block.title,
        stale: block.stale,
        block,
        partial: undefined,
      };
    }
    case "insufficient": {
      const partialData =
        options?.hasPartialData ??
        hasPartialViewData(outcome.kind, outcome.partial);
      return {
        state: partialData ? "partial" : "insufficient",
        lensId: outcome.lensId,
        blockId: outcome.blockId,
        kind: outcome.kind,
        title: outcome.title,
        stale: outcome.stale ?? false,
        block: undefined,
        partial: outcome.partial,
      };
    }
    default:
      return assertNever(outcome);
  }
}

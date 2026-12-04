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
  }
}

export function toSyntheticAvailableOutcome(
  block: ViewBlock,
  scope: "node" | "global" = "node",
): Extract<LensCardOutcome, { status: "available" }> {
  return {
    status: "available",
    lensId: block.lensId ?? block.blockId,
    blockId: block.blockId,
    scope,
    kind: block.kind,
    title: block.title,
    block,
    inputs: [],
    presentedMetrics: [],
  };
}

/**
 * Classifies a `LensCardOutcome` into the unified four-state surface matrix
 * shared by `BlockFrame` and `CompactBlockFrame`.
 */
export function resolveOutcomePresentation(
  outcome: LensCardOutcome,
  options?: { hasPartialData?: boolean | undefined },
): OutcomePresentation {
  if (outcome.status === "not_applicable") {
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
  }
  if (outcome.status === "failed") {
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
  }
  if (outcome.status === "available") {
    const { block } = outcome;
    let state: BlockFrameState = "available";
    if (block.kind === "series") {
      const hydratedOnBlock = block.lines.some(
        (line) =>
          line.status !== undefined ||
          line.points !== undefined ||
          line.buckets !== undefined,
      );
      if (hydratedOnBlock) {
        const anyValues =
          options?.hasPartialData ?? block.lines.some(hasSeriesLineValues);
        const anyMissing = block.lines.some(
          (line) =>
            line.status === "insufficient" || !hasSeriesLineValues(line),
        );
        if (!anyValues) state = "insufficient";
        else if (anyMissing) state = "partial";
      } else if (options?.hasPartialData === false) {
        state = "insufficient";
      }
    }
    return {
      state,
      lensId: block.lensId ?? outcome.lensId,
      blockId: outcome.blockId,
      kind: outcome.kind,
      title: block.title,
      stale: block.stale,
      block,
      partial: undefined,
    };
  }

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

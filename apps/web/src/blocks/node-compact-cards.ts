import type { LensCardOutcome, ViewBlock } from "@enoki/core";

import type { LensRetryOverride } from "../state/use-lens-retries.ts";
import { formatBlockUnit } from "./unit-format.ts";

export type NodeCompactTileRow = {
  readonly blockId: string;
  readonly title: string;
  readonly summary: string;
  readonly status: "available" | "insufficient" | "failed";
  readonly stale: boolean;
};

function assertNever(value: never): never {
  throw new Error(`Unhandled case: ${String(value)}`);
}

function isCompactKind(kind: LensCardOutcome["kind"]): boolean {
  switch (kind) {
    case "meter":
    case "stat":
      return true;
    case "table":
    case "series":
    case "comparison":
      return false;
    default:
      return assertNever(kind);
  }
}

function isCompactOutcome(
  item: LensCardOutcome,
): item is Exclude<LensCardOutcome, { status: "not_applicable" }> {
  return item.status !== "not_applicable" && isCompactKind(item.kind);
}

function orderCompactOutcomes(
  outcomes: readonly LensCardOutcome[],
): Exclude<LensCardOutcome, { status: "not_applicable" }>[] {
  const compact = outcomes.filter(isCompactOutcome);
  return [
    ...compact.filter((item) => item.kind === "meter"),
    ...compact.filter((item) => item.kind === "stat"),
  ];
}

function meterCurrentSummary(
  block: Extract<ViewBlock, { kind: "meter" }>,
): string {
  const formatted = formatBlockUnit(block.current, block.unit);
  return block.detail ? `${formatted} · ${block.detail}` : formatted;
}

function availableBlockCompactSummary(block: ViewBlock): string {
  switch (block.kind) {
    case "meter":
      return meterCurrentSummary(block);
    case "stat":
      return block.value;
    case "table":
    case "series":
    case "comparison":
      return "";
    default:
      return assertNever(block);
  }
}

/** Projects a compact `meter | stat` lens outcome into a topology micro-tile summary row. */
export function toNodeCompactTileRow(
  outcome: Exclude<LensCardOutcome, { status: "not_applicable" }>,
): NodeCompactTileRow {
  switch (outcome.status) {
    case "failed":
      return {
        blockId: outcome.blockId,
        title: outcome.title,
        summary: "计算失败",
        status: "failed",
        stale: false,
      };
    case "insufficient":
      return {
        blockId: outcome.blockId,
        title: outcome.title,
        summary: "数据不足",
        status: "insufficient",
        stale: outcome.stale ?? false,
      };
    case "available": {
      const { block } = outcome;
      return {
        blockId: block.blockId,
        title: block.title,
        summary: availableBlockCompactSummary(block),
        status: "available",
        stale: block.stale,
      };
    }
    default:
      return assertNever(outcome);
  }
}

/**
 * Groups node-scoped meter/stat lens outcomes by `nodeId` and merges any active
 * per-card retry overrides without exposing outcome internals to view callers.
 */
export function groupNodeCompactCards(
  items: readonly LensCardOutcome[] | undefined,
  overrides?: ReadonlyMap<string, LensRetryOverride>,
): Map<string, LensCardOutcome[]> {
  const byNode = new Map<string, LensCardOutcome[]>();
  if (items === undefined) return byNode;
  for (const raw of items) {
    if (raw.nodeId === undefined) continue;
    const item = overrides?.get(raw.blockId)?.item ?? raw;
    if (!isCompactOutcome(item)) continue;
    const list = byNode.get(raw.nodeId) ?? [];
    list.push(item);
    byNode.set(raw.nodeId, list);
  }
  return byNode;
}

/**
 * Groups node-scoped compact outcomes into ordered topology micro-tile rows,
 * retaining `insufficient` and `failed` cards alongside `available` ones.
 */
export function groupNodeCompactTileRows(
  items: readonly LensCardOutcome[] | undefined,
): Map<string, NodeCompactTileRow[]> {
  const grouped = groupNodeCompactCards(items);
  const byNode = new Map<string, NodeCompactTileRow[]>();
  for (const [nodeId, outcomes] of grouped) {
    const ordered = orderCompactOutcomes(outcomes);
    if (ordered.length > 0) {
      byNode.set(nodeId, ordered.map(toNodeCompactTileRow));
    }
  }
  return byNode;
}

/** Resolves topology micro-tile rows from paired node outcomes or embedded node surfaces. */
export function resolveNodeCompactTileRows(
  node: {
    nodeId: string;
    lensOutcomes?: readonly LensCardOutcome[] | undefined;
  },
  compactTilesByNode?: ReadonlyMap<string, readonly NodeCompactTileRow[]>,
): NodeCompactTileRow[] {
  const paired = compactTilesByNode?.get(node.nodeId);
  if (paired !== undefined) return [...paired];
  if (node.lensOutcomes !== undefined) {
    return orderCompactOutcomes(node.lensOutcomes).map(toNodeCompactTileRow);
  }
  return [];
}

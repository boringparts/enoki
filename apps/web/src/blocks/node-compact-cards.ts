import type { LensCardOutcome } from "@enoki/core";

import {
  normalizeLensCards,
  partitionScalarLensCards,
  type ScalarLensCard,
} from "./lens-card-model.ts";
import { formatBlockUnit } from "./unit-format.ts";

export type NodeCompactTileRow = {
  readonly blockId: string;
  readonly title: string;
  readonly summary: string;
  readonly status: "available" | "insufficient" | "failed";
  readonly stale: boolean;
};

function orderedScalarCards(
  outcomes?: readonly LensCardOutcome[],
  overrides?: ReadonlyMap<string, LensCardOutcome>,
): ScalarLensCard[] {
  return partitionScalarLensCards(normalizeLensCards(outcomes, overrides))
    .ordered;
}

/** Groups scalar lens cards by node, with meters first and server order within each kind. */
export function groupNodeCompactCards(
  items: readonly LensCardOutcome[] | undefined,
  overrides?: ReadonlyMap<string, LensCardOutcome>,
): Map<string, ScalarLensCard[]> {
  const byNode = new Map<string, ScalarLensCard[]>();
  for (const card of orderedScalarCards(items, overrides)) {
    if (card.nodeId === undefined) continue;
    const list = byNode.get(card.nodeId) ?? [];
    list.push(card);
    byNode.set(card.nodeId, list);
  }
  return byNode;
}

function toNodeCompactTileRow(card: ScalarLensCard): NodeCompactTileRow {
  const status = card.state === "partial" ? "insufficient" : card.state;
  let summary: string;
  if (status === "failed") summary = "计算失败";
  else if (status === "insufficient") summary = "数据不足";
  else if (card.kind === "stat") summary = String(card.content.value ?? "");
  else {
    const { current, unit, detail } = card.content;
    const formatted =
      current === undefined ? "—" : formatBlockUnit(current, unit);
    summary = detail ? `${formatted} · ${detail}` : formatted;
  }
  return {
    blockId: card.blockId,
    title: card.title,
    summary,
    status,
    stale: card.stale,
  };
}

/** Groups ordered topology micro-tile rows without dropping failed or insufficient cards. */
export function groupNodeCompactTileRows(
  items: readonly LensCardOutcome[] | undefined,
): Map<string, NodeCompactTileRow[]> {
  const byNode = new Map<string, NodeCompactTileRow[]>();
  for (const [nodeId, cards] of groupNodeCompactCards(items)) {
    byNode.set(nodeId, cards.map(toNodeCompactTileRow));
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
  return paired === undefined
    ? orderedScalarCards(node.lensOutcomes).map(toNodeCompactTileRow)
    : [...paired];
}

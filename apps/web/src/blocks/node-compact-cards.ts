import type { LensCardOutcome, LensResultsCollection } from "@enoki/core";

import {
  normalizeLensCards,
  partitionScalarLensCards,
  type ScalarLensCard,
} from "./lens-card-model.ts";
import { formatReading } from "./unit-format.ts";

export type NodeCompactTileRow = {
  readonly blockId: string;
  readonly title: string;
  readonly summary: string;
  readonly readingTitle?: string | undefined;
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

function toNodeCompactTileRow(
  card: ScalarLensCard,
  at: number,
): NodeCompactTileRow {
  const status = card.state === "partial" ? "insufficient" : card.state;
  const reading =
    status === "failed"
      ? { text: "计算失败" }
      : status === "insufficient"
        ? { text: "数据不足" }
        : formatReading(
            card.kind === "stat" ? card.content.value : card.content.current,
            card.content.unit,
            at,
          );
  const detail =
    status === "available" && card.kind === "meter"
      ? card.content.detail
      : undefined;
  return {
    blockId: card.blockId,
    title: card.title,
    summary: detail ? `${reading.text} · ${detail}` : reading.text,
    readingTitle: reading.title,
    status,
    stale: card.stale,
  };
}

/** Groups ordered topology micro-tile rows without dropping failed or insufficient cards. */
export function groupNodeCompactTileRows(
  results: LensResultsCollection | undefined,
): Map<string, NodeCompactTileRow[]> {
  const byNode = new Map<string, NodeCompactTileRow[]>();
  if (results === undefined) return byNode;
  for (const [nodeId, cards] of groupNodeCompactCards(results.items)) {
    byNode.set(
      nodeId,
      cards.map((card) => toNodeCompactTileRow(card, results.at)),
    );
  }
  return byNode;
}

/** Resolves topology micro-tile rows from paired node outcomes or embedded node surfaces. */
export function resolveNodeCompactTileRows(
  node: {
    nodeId: string;
    at?: number | undefined;
    lensOutcomes?: readonly LensCardOutcome[] | undefined;
  },
  topologyAt: number,
  compactTilesByNode?: ReadonlyMap<string, readonly NodeCompactTileRow[]>,
): NodeCompactTileRow[] {
  const paired = compactTilesByNode?.get(node.nodeId);
  return paired === undefined
    ? orderedScalarCards(node.lensOutcomes).map((card) =>
        toNodeCompactTileRow(card, node.at ?? topologyAt),
      )
    : [...paired];
}

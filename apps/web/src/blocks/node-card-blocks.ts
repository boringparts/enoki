import type { LensBlockOutcome, LensResultsCollection } from "@enoki/core";

import {
  normalizeLensBlocks,
  partitionScalarLensBlocks,
  type ScalarLensBlock,
} from "./lens-block-model.ts";
import { formatReading } from "./unit-format.ts";

export type NodeCardBlockRow = {
  readonly blockId: string;
  readonly title: string;
  readonly summary: string;
  readonly readingTitle?: string | undefined;
  readonly status: "available" | "insufficient" | "failed";
  readonly stale: boolean;
};

function orderedScalarBlocks(
  outcomes?: readonly LensBlockOutcome[],
  overrides?: ReadonlyMap<string, LensBlockOutcome>,
): ScalarLensBlock[] {
  return partitionScalarLensBlocks(normalizeLensBlocks(outcomes, overrides))
    .ordered;
}

/** Groups scalar lens blocks by node, with meters first and server order within each kind. */
export function groupNodeCardBlocks(
  items: readonly LensBlockOutcome[] | undefined,
  overrides?: ReadonlyMap<string, LensBlockOutcome>,
): Map<string, ScalarLensBlock[]> {
  const byNode = new Map<string, ScalarLensBlock[]>();
  for (const block of orderedScalarBlocks(items, overrides)) {
    if (block.nodeId === undefined) continue;
    const list = byNode.get(block.nodeId) ?? [];
    list.push(block);
    byNode.set(block.nodeId, list);
  }
  return byNode;
}

function toNodeCardBlockRow(
  block: ScalarLensBlock,
  at: number,
): NodeCardBlockRow {
  const status = block.state === "partial" ? "insufficient" : block.state;
  const reading =
    status === "failed"
      ? { text: "计算失败" }
      : status === "insufficient"
        ? { text: "数据不足" }
        : formatReading(
            block.kind === "stat" ? block.content.value : block.content.current,
            block.content.unit,
            at,
          );
  return {
    blockId: block.blockId,
    title: block.title,
    summary: reading.text,
    readingTitle: reading.title,
    status,
    stale: block.stale,
  };
}

/** Groups ordered node card block rows without dropping failed or insufficient blocks. */
export function groupNodeCardBlockRows(
  results: LensResultsCollection | undefined,
): Map<string, NodeCardBlockRow[]> {
  const byNode = new Map<string, NodeCardBlockRow[]>();
  if (results === undefined) return byNode;
  for (const [nodeId, blocks] of groupNodeCardBlocks(results.items)) {
    byNode.set(
      nodeId,
      blocks.map((block) => toNodeCardBlockRow(block, results.at)),
    );
  }
  return byNode;
}

/** Resolves node block block rows from paired node outcomes or embedded node surfaces. */
export function resolveNodeCardBlockRows(
  node: {
    nodeId: string;
    at?: number | undefined;
    lensOutcomes?: readonly LensBlockOutcome[] | undefined;
  },
  topologyAt: number,
  compactTilesByNode?: ReadonlyMap<string, readonly NodeCardBlockRow[]>,
): NodeCardBlockRow[] {
  const paired = compactTilesByNode?.get(node.nodeId);
  return paired === undefined
    ? orderedScalarBlocks(node.lensOutcomes).map((block) =>
        toNodeCardBlockRow(block, node.at ?? topologyAt),
      )
    : [...paired];
}

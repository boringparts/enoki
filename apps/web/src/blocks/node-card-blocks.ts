import type { LensBlockOutcome } from "@enoki/core";

import {
  normalizeLensBlocks,
  partitionScalarLensBlocks,
  type ScalarLensBlock,
} from "./lens-block-model.ts";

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

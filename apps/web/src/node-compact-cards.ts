import type { LensCardOutcome, ViewBlock } from "@enoki/core";

export type NodeCompactCardGroup = {
  blocks: ViewBlock[];
  outcomes: LensCardOutcome[];
};

/** Groups node-scoped meter/stat lens outcomes by nodeId so list and topology surfaces pair them cleanly. */
export function groupNodeCompactCards(
  items: readonly LensCardOutcome[] | undefined,
): Map<string, NodeCompactCardGroup> {
  const byNode = new Map<string, NodeCompactCardGroup>();
  if (items === undefined) return byNode;
  for (const item of items) {
    if (
      item.nodeId === undefined ||
      item.status === "not_applicable" ||
      (item.kind !== "meter" && item.kind !== "stat")
    ) {
      continue;
    }
    const group = byNode.get(item.nodeId) ?? { blocks: [], outcomes: [] };
    group.outcomes.push(item);
    if (item.status === "available") group.blocks.push(item.block);
    byNode.set(item.nodeId, group);
  }
  return byNode;
}

/** Resolves compact blocks from an external lookup map or falls back to embedded node blocks when present. */
export function resolveNodeBlocks(
  node: { nodeId: string; blocks?: readonly ViewBlock[] | undefined },
  compactBlocks?: ReadonlyMap<string, readonly ViewBlock[]>,
): ViewBlock[] {
  const paired = compactBlocks?.get(node.nodeId);
  if (paired !== undefined) return [...paired];
  return node.blocks === undefined ? [] : [...node.blocks];
}

import type { RuleDiagnostic } from "./rule-compiler.ts";

function editDistance(left: string, right: string): number {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let index = 0; index < left.length; index++) {
    const next = [index + 1];
    for (let column = 0; column < right.length; column++)
      next.push(
        Math.min(
          next[column]! + 1,
          row[column + 1]! + 1,
          row[column]! + Number(left[index] !== right[column]),
        ),
      );
    row = next;
  }
  return row[right.length]!;
}

function closestKeys(key: string, catalog: Iterable<string>): string[] {
  return [...new Set(catalog)]
    .filter((known) => known !== key)
    .map((known) => ({ known, distance: editDistance(known, key) }))
    .sort(
      (left, right) =>
        left.distance - right.distance || left.known.localeCompare(right.known),
    )
    .slice(0, 3)
    .map(({ known }) => known);
}

function suggestion(nearest: readonly string[]): string {
  return nearest.length === 0 ? "" : ` Closest keys: ${nearest.join(", ")}.`;
}

/** Checks a rule read against the observed keys for its target and suggests close matches. */
export function unobservedKeyDiagnostic(
  path: string,
  nodeId: string,
  key: string,
  catalog: readonly string[],
): RuleDiagnostic | undefined {
  if (catalog.includes(key)) return undefined;
  return {
    path,
    message: `Node ${nodeId} has never observed ${JSON.stringify(key)}.${suggestion(closestKeys(key, catalog))}`,
  };
}

/**
 * Merges node-scoped lens reads by rule path and key so a lens that reads the
 * same missing key across many nodes reports one warning instead of one per node.
 */
export function unobservedLensKeyDiagnostic(
  path: string,
  key: string,
  kind: "attribute" | "metric" | "attribute or metric",
  nodeCount: number,
  catalog: Iterable<string>,
): RuleDiagnostic {
  return {
    path,
    message: `Unobserved ${kind} key ${JSON.stringify(key)} on ${nodeCount} node${nodeCount === 1 ? "" : "s"}.${suggestion(closestKeys(key, catalog))}`,
  };
}

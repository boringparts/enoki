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

/** Checks a rule read against the observed keys for its target and suggests close matches. */
export function unobservedKeyDiagnostic(
  path: string,
  nodeId: string,
  key: string,
  catalog: readonly string[],
): RuleDiagnostic | undefined {
  if (catalog.includes(key)) return undefined;
  const nearest = catalog
    .map((known) => ({ known, distance: editDistance(known, key) }))
    .sort(
      (left, right) =>
        left.distance - right.distance || left.known.localeCompare(right.known),
    )
    .slice(0, 3)
    .map(({ known }) => known);
  return {
    path,
    message: `Node ${nodeId} has never observed ${JSON.stringify(key)}.${nearest.length === 0 ? "" : ` Closest keys: ${nearest.join(", ")}.`}`,
  };
}

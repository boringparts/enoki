import type { AttributeValue } from "@enoki/core";

export type RuleCatalog = {
  nodeRefs: Iterable<string>;
  attributes: ReadonlyMap<string, ReadonlySet<string>>;
  metricKeys: Iterable<string>;
};

function literalUnion(values: Iterable<string>): string {
  return (
    [...new Set(values)]
      .sort()
      .map((item) => JSON.stringify(item))
      .join(" | ") || "never"
  );
}

export function attributeType(value: AttributeValue): string {
  if (value === null) return "null";
  return typeof value;
}

/** Generates the same ambient declaration for editor tooling and the server compiler. */
export function createRuleSdk(catalog: RuleCatalog): string {
  const attributes = [...catalog.attributes]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(
      ([key, types]) =>
        `    ${JSON.stringify(key)}: ${[...types].sort().join(" | ")};`,
    )
    .join("\n");
  return `declare module "@enoki/sdk" {
  export type NodeRef = ${literalUnion(catalog.nodeRefs)};
  export interface Attributes {
${attributes}
  }
  export type MetricKey = ${literalUnion(catalog.metricKeys)};
  export type CheckVerdict = { state: "up" | "degraded" | "down" | "unknown"; detail: string };
  export interface CheckNodeReader<A = Attributes, M extends string = MetricKey> {
    readonly id: string;
    readonly healthState: "up" | "asleep" | "unknown";
    attr<K extends keyof A & string>(key: K): A[K];
    attr<T = unknown>(key: string): T;
    metric(key: M | (string & {})): number;
    counterDelta(keys: M | string | readonly string[], window: { windowSeconds: number } | { monthlyResetDayAttr: keyof A & string | (string & {}) }): number;
    untilDays(key: keyof A & string | (string & {})): number;
    sinceSeconds(key: keyof A & string | (string & {})): number;
    isFresh(key: string, customTtlSeconds?: number): boolean;
  }
  export interface CheckEvalContext<N extends string = NodeRef, A = Attributes, M extends string = MetricKey> {
    readonly at: string;
    readonly self: CheckNodeReader<A, M>;
    readonly target: CheckNodeReader<A, M> | null;
    node(ref: N): CheckNodeReader<A, M>;
    up(detail?: string): CheckVerdict;
    degraded(detail: string): CheckVerdict;
    down(detail: string): CheckVerdict;
    unknown(detail: string): CheckVerdict;
  }
  export interface CheckDefinition<N extends string = NodeRef, A = Attributes, M extends string = MetricKey> {
    name: string;
    source: N;
    target?: { node: N } | { address: string; scope?: string };
    ttlSeconds: number;
    debounce?: number;
    evaluate(ctx: CheckEvalContext<N, A, M>): CheckVerdict;
  }
}
`;
}

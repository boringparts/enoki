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
    readonly onlineState: "up" | "asleep" | "offline" | "unmanaged";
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
  export type MetricUnit = "bytes" | "bps" | "s" | "ms" | "pct" | "count" | "celsius" | "watts" | "volts";
  export type UnitFormat =
    | string
    | { readonly base: number; readonly units: readonly [string, ...string[]] }
    | {
        readonly steps: readonly [
          readonly [number, string],
          ...Array<readonly [number, string]>,
        ];
      };
  export interface LensUnits {
    readonly bytes: UnitFormat;
    readonly bytesPerSec: UnitFormat;
    readonly bitsPerSec: UnitFormat;
    readonly duration: UnitFormat;
  }
  const lensResult: unique symbol;
  export type ViewBlock = { readonly [lensResult]: "block" };
  export type LensOutcome = ViewBlock | { readonly [lensResult]: "empty" };
  export interface LensNodeReader<A = Attributes, M extends string = MetricKey, N extends string = NodeRef> {
    readonly id: N;
    readonly title: string;
    readonly onlineState: "up" | "asleep" | "offline" | "unmanaged";
    readonly nodeCheckState: "up" | "degraded" | "down" | "unknown" | "unchecked";
    attr<K extends keyof A & string>(key: K): A[K] | undefined;
    attr<T = unknown>(key: string): T | undefined;
    metric(key: M | (string & {})): number | undefined;
    listMetrics(prefix?: string): Array<{ key: string; kind: "gauge" | "counter"; value: number; unit: MetricUnit }>;
    counterDelta(keys: M | string | readonly string[], window: { windowSeconds: number } | { monthlyResetDayAttr: keyof A & string | (string & {}) }): number | undefined;
    untilDays(key: keyof A & string | (string & {})): number | undefined;
  }
  export type SeriesTransform = "raw" | "rate" | "delta" | "cumulative_delta";
  export type SeriesLineSpec<N extends string = NodeRef, M extends string = MetricKey> = {
    label: string;
    node: N;
    metricKey: M | (string & {});
    transform?: SeriesTransform;
    scale?: number;
  };
  export type SeriesSpec<N extends string = NodeRef, M extends string = MetricKey> =
    | {
        id?: string;
        title?: string;
        unit: UnitFormat;
        windowSeconds?: number;
        bucketSeconds?: number;
        relation?: "independent" | "parts";
        capacity?: { value: number; label?: string };
        lines: Array<SeriesLineSpec<N, M> & { direction?: never }>;
      }
    | {
        id?: string;
        title?: string;
        unit: UnitFormat;
        windowSeconds?: number;
        bucketSeconds?: number;
        relation: "bidirectional";
        capacity?: { value: number; label?: string };
        lines: Array<SeriesLineSpec<N, M> & { direction: "in" | "out" }>;
      };
  export interface LensProjectContext<N extends string = NodeRef, A = Attributes, M extends string = MetricKey> {
    readonly at: string;
    readonly self: LensNodeReader<A, M, N>;
    readonly units: LensUnits;
    nodes(): Array<LensNodeReader<A, M, N>>;
    notApplicable(): LensOutcome;
    insufficient(partial?: {
      value?: string;
      subtitle?: string;
      current?: number;
      max?: number;
      unit?: UnitFormat;
      detail?: string;
      columns?: Array<{ key: string; label: string; unit?: UnitFormat; align?: "left" | "right" }>;
      rows?: Array<Record<string, string | number>>;
      windowSeconds?: number;
      bucketSeconds?: number;
      relation?: "independent" | "parts" | "bidirectional";
      capacity?: { value: number; label?: string };
      lines?: Array<SeriesLineSpec<N, M> & { direction?: "in" | "out" }>;
      composition?: "independent" | "parts";
      total?: number;
      fields?: Array<{ key: string; label: string; direction?: "in" | "out" }>;
      items?: Array<
        | { label: string; value?: number }
        | { label: string; values: Record<string, number | null>; total?: number }
      >;
    }): LensOutcome;
    stat(spec: { id?: string; title?: string; value: string; subtitle?: string }): ViewBlock;
    meter(spec: { id?: string; title?: string; current: number; max: number; unit?: UnitFormat; detail?: string }): ViewBlock;
    table<Row extends Record<string, string | number>>(spec: {
      id?: string; title?: string;
      columns: Array<{ key: keyof Row & string; label: string; unit?: UnitFormat; align?: "left" | "right" }>;
      rows: Row[];
    }): ViewBlock;
    series(spec: SeriesSpec<N, M>): ViewBlock;
    comparison<FieldKey extends string = never>(spec: {
      id?: string;
      title?: string;
      unit: UnitFormat;
      composition?: "independent" | "parts";
      total?: number;
      fields?: Array<{ key: FieldKey; label: string; direction?: "in" | "out" }>;
      items: Array<
        [FieldKey] extends [never]
          ? { label: string; value: number }
          : { label: string; values: Record<FieldKey, number>; total?: number }
      >;
    }): ViewBlock;
  }
  export interface LensDefinition<N extends string = NodeRef, A = Attributes, M extends string = MetricKey> {
    scope: "node" | "global";
    id?: string;
    kind: "stat" | "meter" | "table" | "series" | "comparison";
    title: string;
    project(ctx: LensProjectContext<N, A, M>): LensOutcome;
  }
}
`;
}

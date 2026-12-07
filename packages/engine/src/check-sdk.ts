import { semanticUnitKinds, type AttributeValue } from "@enoki/core";

export type RuleCatalog = {
  nodeRefs: Iterable<string>;
  attributes: ReadonlyMap<string, ReadonlySet<string>>;
  metricKeys: Iterable<string>;
  probeIds?: readonly string[];
  sinkNames?: readonly string[];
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
  export type ProbeRef = ${literalUnion(catalog.probeIds ?? [])};
  export type SinkName = ${literalUnion(catalog.sinkNames ?? [])};
  export type CheckVerdict = { state: "up" | "degraded" | "down" | "unknown"; detail: string };
  export interface CheckNodeReader<A = Attributes, M extends string = MetricKey> {
    readonly id: string;
    readonly onlineState: "up" | "asleep" | "offline" | "unmanaged";
    attr<K extends keyof A & string>(key: K): A[K];
    attr<T = unknown>(key: string & {}): T;
    metric(key: M | (string & {})): number;
    counterDelta(key: M | (string & {}), window: { windowSeconds: number } | { monthlyResetDayAttr: keyof A & string | (string & {}) }): number;
    counterDelta(keys: readonly (M | (string & {}))[], window: { windowSeconds: number } | { monthlyResetDayAttr: keyof A & string | (string & {}) }): number;
    untilDays(key: keyof A & string | (string & {})): number;
    sinceSeconds(key: keyof A & string | (string & {})): number;
    isFresh(key: keyof A & string | M | (string & {}), customTtlSeconds?: number): boolean;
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
  export type SemanticUnitKind = ${literalUnion(semanticUnitKinds)};
  type UnitBase = { readonly base: number; readonly units: readonly [string, ...string[]] };
  type UnitSteps = { readonly steps: readonly [readonly [number, string], ...Array<readonly [number, string]>] };
  export type CustomUnitSpec = { readonly suffix: string } | UnitBase | UnitSteps;
  type CustomUnit = { readonly kind: "custom" } & CustomUnitSpec;
  export type UnitFormat = { readonly kind: SemanticUnitKind } | CustomUnit;
  export type LensUnits = {
    readonly [Kind in SemanticUnitKind]: { readonly kind: Kind };
  } & { readonly custom: (spec: CustomUnitSpec) => CustomUnit };
  export type ProgrammaticReading =
    | { value: number; unit?: UnitFormat }
    | { value: string | boolean };
  export type ProbeVerdict =
    | { state: "up"; reading?: ProgrammaticReading }
    | { state: "down"; reading?: ProgrammaticReading }
    | { state: "unknown" };
  export interface ProbeNodeReader<A = Attributes, M extends string = MetricKey, N extends string = NodeRef> {
    readonly id: N | (string & {});
    readonly title: string;
    readonly onlineState: "up" | "asleep" | "offline" | "unmanaged";
    attr<K extends keyof A & string>(key: K): A[K];
    attr<T = unknown>(key: string & {}): T;
    metric(key: M | (string & {})): number;
    counterDelta(key: M | (string & {}), window: { windowSeconds: number } | { monthlyResetDayAttr: keyof A & string | (string & {}) }): number;
    counterDelta(keys: readonly (M | (string & {}))[], window: { windowSeconds: number } | { monthlyResetDayAttr: keyof A & string | (string & {}) }): number;
    /** Reads finite epoch milliseconds or a complete ISO date, treating absent time and offset as UTC. */
    timestamp(key: keyof A & string | (string & {})): number | undefined;
    untilDays(key: keyof A & string | (string & {})): number;
    sinceSeconds(key: keyof A & string | (string & {})): number;
    isFresh(key: keyof A & string | M | (string & {}), customTtlSeconds?: number): boolean;
  }
  export interface ProbeEvalContext<N extends string = NodeRef, A = Attributes, M extends string = MetricKey> {
    readonly at: string;
    readonly self: ProbeNodeReader<A, M, N>;
    readonly source: ProbeNodeReader<A, M, N>;
    readonly target: ProbeNodeReader<A, M, N> | null;
    readonly units: LensUnits;
    node(ref: N): ProbeNodeReader<A, M, N>;
    nodes(): Array<ProbeNodeReader<A, M, N>>;
    up<Discrete extends string | boolean = string | boolean>(
      reading?:
        | { value: number; unit?: UnitFormat }
        | { value: Discrete & (Discrete extends "" ? never : unknown); unit?: never },
    ): ProbeVerdict;
    down<Discrete extends string | boolean = string | boolean>(
      reading?:
        | { value: number; unit?: UnitFormat }
        | { value: Discrete & (Discrete extends "" ? never : unknown); unit?: never },
    ): ProbeVerdict;
    unknown(): ProbeVerdict;
  }
  export interface ProbeDefinition<N extends string = NodeRef, A = Attributes, M extends string = MetricKey> {
    name: string;
    source: N;
    target?: { node: N } | { address: string; scope?: string };
    ttlSeconds?: number;
    evaluate(ctx: ProbeEvalContext<N, A, M>): ProbeVerdict;
  }
  export type NodeIndicator = "critical" | "warning" | "asleep" | "healthy" | "unmanaged";
  export interface ProbeSnapshot<P extends string = ProbeRef, N extends string = NodeRef> {
    readonly id: P | (string & {});
    readonly name: string;
    readonly sourceId: N | (string & {});
    readonly targetId?: N | (string & {});
    readonly ownerNodeId: N | (string & {});
    readonly status: "evaluated" | "failed" | "insufficient";
    readonly state: "up" | "down" | "unknown";
    readonly reading?: ProgrammaticReading;
    readonly consecutiveFailures: number;
    readonly availability: number | null;
  }
  export type AlertProbeSnapshot<P extends string = ProbeRef, N extends string = NodeRef> = ProbeSnapshot<P, N>;
  export type AlertVerdict =
    | { state: "not_applicable" }
    | { state: "ok" }
    | { state: "warning"; reading?: ProgrammaticReading }
    | { state: "critical"; reading?: ProgrammaticReading }
    | { state: "unknown" };
  export interface AlertNodeReader<A = Attributes, M extends string = MetricKey, N extends string = NodeRef> {
    readonly id: N | (string & {});
    readonly title: string;
    readonly onlineState: "up" | "asleep" | "offline" | "unmanaged";
    attr<K extends keyof A & string>(key: K): A[K];
    attr<T = unknown>(key: string & {}): T;
    metric(key: M | (string & {})): number;
    counterDelta(key: M | (string & {}), window: { windowSeconds: number } | { monthlyResetDayAttr: keyof A & string | (string & {}) }): number;
    counterDelta(keys: readonly (M | (string & {}))[], window: { windowSeconds: number } | { monthlyResetDayAttr: keyof A & string | (string & {}) }): number;
    /** Reads finite epoch milliseconds or a complete ISO date, treating absent time and offset as UTC. */
    timestamp(key: keyof A & string | (string & {})): number | undefined;
    untilDays(key: keyof A & string | (string & {})): number;
    sinceSeconds(key: keyof A & string | (string & {})): number;
    isFresh(key: keyof A & string | M | (string & {}), customTtlSeconds?: number): boolean;
  }
  export interface AlertEvalContext<
    N extends string = NodeRef,
    P extends string = ProbeRef,
    A = Attributes,
    M extends string = MetricKey,
  > {
    readonly at: string;
    readonly self: AlertNodeReader<A, M, N>;
    readonly units: LensUnits;
    node(ref: N): AlertNodeReader<A, M, N>;
    nodes(): Array<AlertNodeReader<A, M, N>>;
    probe(id: P | (string & {})): AlertProbeSnapshot<P, N>;
    probes(): Array<AlertProbeSnapshot<P, N>>;
    notApplicable(): AlertVerdict;
    ok(): AlertVerdict;
    warning<Discrete extends string | boolean = string | boolean>(
      reading?:
        | { value: number; unit?: UnitFormat }
        | { value: Discrete & (Discrete extends "" ? never : unknown); unit?: never },
    ): AlertVerdict;
    critical<Discrete extends string | boolean = string | boolean>(
      reading?:
        | { value: number; unit?: UnitFormat }
        | { value: Discrete & (Discrete extends "" ? never : unknown); unit?: never },
    ): AlertVerdict;
    unknown(): AlertVerdict;
  }
  export interface AlertDefinition<
    N extends string = NodeRef,
    P extends string = ProbeRef,
    A = Attributes,
    M extends string = MetricKey,
  > {
    scope: "node" | "global";
    title: string;
    description?: string;
    debounce?: number;
    ttlSeconds?: number;
    subject?: N;
    evaluate(ctx: AlertEvalContext<N, P, A, M>): AlertVerdict;
  }
  export interface LensActiveAlert<N extends string = NodeRef> {
    readonly alertKey: string;
    readonly alertId: string;
    readonly kind: "custom" | "builtin";
    readonly scope: "node" | "global";
    readonly title: string;
    readonly severity: "warning" | "critical";
    readonly subjectNodeId?: N | (string & {});
    readonly reading?: ProgrammaticReading;
    readonly activeSince: number;
  }
  type TableCell = string | number | boolean | null;
  type NumericCellKey<Row> = {
    [Key in keyof Row]-?: Exclude<Row[Key], null> extends number ? Key : never;
  }[keyof Row] & string;
  // Empty row arrays have no row keys to constrain the column declarations.
  type TableColumn<Row> = { label: string } & (
    [Row] extends [never] ? { key: string; unit?: UnitFormat }
    : { key: keyof Row & string; unit?: never }
    | { key: NumericCellKey<Row>; unit?: UnitFormat }
  );
  type PartialTableSpec<Row> =
    | { columns?: Array<TableColumn<never>>; rows?: never }
    | { columns?: Array<TableColumn<NoInfer<Row>>>; rows?: Row[] };
  type StatInput<Discrete extends string | boolean> =
    | { value: number; unit?: UnitFormat }
    | { value: Discrete & (Discrete extends "" ? never : unknown); unit?: never };
  const lensResult: unique symbol;
  export type ViewBlock = { readonly [lensResult]: "block" };
  export type LensOutcome = ViewBlock | { readonly [lensResult]: "empty" };
  export interface LensNodeReader<A = Attributes, M extends string = MetricKey, N extends string = NodeRef> {
    readonly id: N;
    readonly title: string;
    readonly onlineState: "up" | "asleep" | "offline" | "unmanaged";
    readonly nodeIndicator: NodeIndicator;
    alerts(): Array<LensActiveAlert<N>>;
    attr<K extends keyof A & string>(key: K): A[K] | undefined;
    attr<T = unknown>(key: string & {}): T | undefined;
    metric(key: M | (string & {})): number | undefined;
    listMetrics(prefix?: string): Array<{ key: string; kind: "gauge" | "counter"; value: number; unit: MetricUnit }>;
    counterDelta(key: M | (string & {}), window: { windowSeconds: number } | { monthlyResetDayAttr: keyof A & string | (string & {}) }): number | undefined;
    counterDelta(keys: readonly (M | (string & {}))[], window: { windowSeconds: number } | { monthlyResetDayAttr: keyof A & string | (string & {}) }): number | undefined;
    /** Reads finite epoch milliseconds or a complete ISO date, treating absent time and offset as UTC. */
    timestamp(key: keyof A & string | (string & {})): number | undefined;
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
        unit?: UnitFormat;
        windowSeconds?: number;
        bucketSeconds?: number;
        relation?: "independent" | "parts";
        capacity?: number;
        lines: Array<SeriesLineSpec<N, M> & { direction?: never }>;
      }
    | {
        unit?: UnitFormat;
        windowSeconds?: number;
        bucketSeconds?: number;
        relation: "bidirectional";
        capacity?: number;
        lines: Array<SeriesLineSpec<N, M> & { direction: "in" | "out" }>;
      };
  export interface LensProjectContext<N extends string = NodeRef, A = Attributes, M extends string = MetricKey, P extends string = ProbeRef> {
    readonly at: string;
    readonly self: LensNodeReader<A, M, N>;
    readonly units: LensUnits;
    nodes(): Array<LensNodeReader<A, M, N>>;
    alerts(): Array<LensActiveAlert<N>>;
    probe(id: P | (string & {})): ProbeSnapshot<P, N> | undefined;
    probes(): Array<ProbeSnapshot<P, N>>;
    notApplicable(): LensOutcome;
    insufficient<Discrete extends string | boolean, Row extends Record<string, TableCell> = never>(partial?: {
      current?: number;
      max?: number;
      windowSeconds?: number;
      bucketSeconds?: number;
      relation?: "independent" | "parts" | "bidirectional";
      capacity?: number;
      lines?: Array<SeriesLineSpec<N, M> & { direction?: "in" | "out" }>;
      composition?: "independent" | "parts";
      total?: number;
      fields?: Array<{ key: string; label: string; direction?: "in" | "out" }>;
      items?: Array<
        | { label: string; value?: number }
        | { label: string; values: Record<string, number | null>; total?: number }
      >;
    } & PartialTableSpec<Row> & (StatInput<Discrete> | { value?: never; unit?: UnitFormat })): LensOutcome;
    stat<Discrete extends string | boolean>(spec: StatInput<Discrete>): ViewBlock;
    meter(spec: { current: number; max: number; unit?: UnitFormat }): ViewBlock;
    table<Row extends Record<string, TableCell>>(spec: {
      columns: Array<TableColumn<NoInfer<Row>>>;
      rows: Row[];
    }): ViewBlock;
    series(spec: SeriesSpec<N, M>): ViewBlock;
    comparison<FieldKey extends string = never>(spec: {
      unit?: UnitFormat;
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
  export interface LensDefinition<N extends string = NodeRef, A = Attributes, M extends string = MetricKey, P extends string = ProbeRef> {
    scope: "node" | "global";
    id?: string;
    kind: "stat" | "meter" | "table" | "series" | "comparison";
    title: string;
    description?: string;
    project(ctx: LensProjectContext<N, A, M, P>): LensOutcome;
  }
  export type NotificationAction = "open" | "escalate" | "deescalate" | "recover";
  export interface NotificationTransitionInput<N extends string = NodeRef> {
    readonly eventId: string;
    readonly observedAt: number;
    readonly action: NotificationAction;
    readonly alertKey: string;
    readonly alertId: string;
    readonly alertKind: "custom" | "builtin";
    readonly scope: "node" | "global";
    readonly title: string;
    readonly severity: "warning" | "critical";
    readonly fromState: "not_applicable" | "ok" | "warning" | "critical" | "unknown";
    readonly toState: "not_applicable" | "ok" | "warning" | "critical" | "unknown";
    readonly cause: "realityChange" | "standardChange" | "both";
    readonly subjectNodeId?: N | (string & {});
    readonly subjectTitle?: string;
    readonly reading?: ProgrammaticReading;
    readonly activeSince?: number;
  }
  export interface NotificationPolicyNodeReader<A = Attributes, N extends string = NodeRef> {
    readonly id: N | (string & {});
    readonly title: string;
    readonly onlineState: "up" | "asleep" | "offline" | "unmanaged";
    readonly nodeIndicator: NodeIndicator;
    alerts(): Array<LensActiveAlert<N>>;
    attr<K extends keyof A & string>(key: K): A[K] | undefined;
    attr<T = unknown>(key: string & {}): T | undefined;
  }
  const notificationSuppressedResult: unique symbol;
  export type NotificationSuppressed = { readonly [notificationSuppressedResult]: true };
  export type NotificationRouteDecision<S extends string = SinkName> = {
    readonly sinks: readonly S[];
    readonly repeatMinutes?: number;
  };
  export type NotificationPolicyDecision<S extends string = SinkName> =
    | NotificationRouteDecision<S>
    | NotificationSuppressed
    | void;
  export interface NotificationPolicyContext<
    N extends string = NodeRef,
    P extends string = ProbeRef,
    S extends string = SinkName,
    A = Attributes,
  > {
    readonly at: string;
    readonly event: NotificationTransitionInput<N>;
    readonly self?: NotificationPolicyNodeReader<A, N>;
    readonly units: LensUnits;
    node(ref: N): NotificationPolicyNodeReader<A, N>;
    nodes(): Array<NotificationPolicyNodeReader<A, N>>;
    alerts(): Array<LensActiveAlert<N>>;
    probe(id: P | (string & {})): ProbeSnapshot<P, N> | undefined;
    probes(): Array<ProbeSnapshot<P, N>>;
    suppress(reason: string): NotificationSuppressed;
  }
  export interface NotificationPolicyDefinition<
    N extends string = NodeRef,
    P extends string = ProbeRef,
    S extends string = SinkName,
    A = Attributes,
  > {
    route(ctx: NotificationPolicyContext<N, P, S, A>): NotificationPolicyDecision<S>;
  }
}
`;
}

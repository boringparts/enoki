import {
  lensCardOutcomeSchema,
  lensHeaderSchema,
  type LensBlockKind,
  type LensCardOutcome,
  type LensHeader,
  type LensInputEvidence,
  type LensInputWindow,
  type LensScope,
  type MetricReading,
  type Provenance,
  type ViewBlock,
} from "@enoki/core";

import type { CheckRead, CheckReading } from "./check-runner.ts";
import { createRuleScript } from "./rule-vm.ts";

export type LensNode = {
  id: string;
  title: string;
  onlineState: "up" | "asleep" | "offline" | "unmanaged";
  nodeCheckState?: "up" | "degraded" | "down" | "unknown" | "unchecked";
};
export type LensRead = (
  | (CheckRead & { kind: "attr" | "metric" | "counter" })
  | { nodeId: string; kind: "list" | "checkState"; key: string }
) & { relative: boolean };

export type LensContext = {
  path: string;
  self: LensNode | undefined;
  nodes: readonly LensNode[];
  /** A null binding is a known node outside this surface after retirement. */
  refs: Record<string, string | null>;
};
type Invocation = { at: number; context?: LensContext };
export type LensReading = CheckReading & {
  stale: boolean;
  provenance?: Provenance;
  window?: LensInputWindow;
};
type LensMetric = MetricReading & { stale: boolean; provenance?: Provenance };
type LensWireResult =
  | LensReading
  | LensMetric[]
  | LensNode["nodeCheckState"]
  | undefined;

function validateTableShape(
  columns: ReadonlyArray<{ key: string }>,
  rows: ReadonlyArray<Record<string, unknown>>,
): void {
  const keys = new Set(columns.map(({ key }) => key));
  if (
    keys.size !== columns.length ||
    rows.some(
      (row) =>
        Object.keys(row).length !== keys.size ||
        [...keys].some((key) => !Object.hasOwn(row, key)),
    )
  ) {
    throw new Error(
      "A lens table needs unique columns and a value for each column.",
    );
  }
}

function runLens(
  program: (exports: Record<string, unknown>) => void,
  { at, context }: Invocation,
  read: (message: string) => string,
): unknown {
  const exports = Object.create(null) as Record<string, unknown>;
  program(exports);
  const definition = exports.default;
  if (
    typeof definition !== "object" ||
    definition === null ||
    Object.getPrototypeOf(definition) !== Object.prototype
  ) {
    throw new Error("A lens must default-export a definition object.");
  }
  for (const key of Reflect.ownKeys(definition)) {
    if (
      typeof key !== "string" ||
      !["scope", "kind", "id", "title", "project"].includes(key) ||
      !("value" in (Object.getOwnPropertyDescriptor(definition, key) ?? {}))
    ) {
      throw new Error(`Unexpected or non-static lens field: ${String(key)}.`);
    }
  }
  const { project, ...header } = definition as Record<string, unknown>;
  if (
    typeof project !== "function" ||
    Object.prototype.toString.call(project) !== "[object Function]"
  ) {
    throw new Error("A lens must have a synchronous project(ctx) method.");
  }
  if (
    (header.scope !== "node" && header.scope !== "global") ||
    !["stat", "meter", "table", "series"].includes(String(header.kind)) ||
    typeof header.title !== "string" ||
    header.title.trim().length === 0 ||
    (header.id !== undefined &&
      (typeof header.id !== "string" || header.id.trim().length === 0))
  ) {
    throw new Error("Invalid lens header values.");
  }
  if (context === undefined) return header;

  const scope = header.scope;
  const headerKind = header.kind as LensBlockKind;
  const headerTitle = header.title.trim();
  const { self, nodes, refs, path } = context;
  const lensId = path.replace(/^lenses\//u, "").replace(/\.ts$/u, "");
  const headerId = typeof header.id === "string" ? header.id.trim() : lensId;
  const blockId = JSON.stringify([path, self?.id ?? null, headerId]);

  type CreatedOutcome =
    | { status: "available"; block: Record<string, unknown> }
    | { status: "insufficient"; partial?: Record<string, unknown> }
    | { status: "not_applicable" };
  const created = new Map<object, CreatedOutcome>();
  const inputs = new Map<string, LensInputEvidence>();
  const consumed = new Map<string, { nodeId: string; key: string }>();
  // Computed values cannot carry provenance through user code. Mark the result
  // stale if any data used by the projection has passed its freshness window.
  let stale = false;
  function useMetric(nodeId: string, key: string): void {
    consumed.set(JSON.stringify([nodeId, key]), { nodeId, key });
  }
  function recordInput(
    nodeId: string,
    kind: LensInputEvidence["kind"],
    key: string,
    expired: boolean,
    provenance?: Provenance,
    window?: LensInputWindow,
  ): void {
    inputs.set(JSON.stringify([nodeId, kind, key, window ?? null]), {
      nodeId,
      kind,
      key,
      stale: expired,
      ...(provenance === undefined ? {} : { provenance }),
      ...(window === undefined ? {} : { window }),
    });
  }
  function request(payload: LensRead): LensWireResult {
    if (!payload.nodeId) return undefined;
    if (
      typeof payload.key !== "string" ||
      (!payload.key && payload.kind !== "list")
    )
      throw new Error("A lens data key must be a nonempty string.");
    return (JSON.parse(read(JSON.stringify(payload))) ??
      undefined) as LensWireResult;
  }
  function scalar(payload: LensRead): LensReading | undefined {
    const result = request(payload) as LensReading | undefined;
    if (result !== undefined) {
      if (result.stale) stale = true;
      recordInput(
        payload.nodeId,
        payload.kind as LensInputEvidence["kind"],
        payload.key,
        result.stale,
        result.provenance,
        result.window,
      );
      if (payload.kind === "metric") useMetric(payload.nodeId, payload.key);
    }
    return result;
  }
  function reader(node: LensNode, relative: boolean) {
    const { id: nodeId, title, onlineState } = node;
    let checkState = node.nodeCheckState;
    const attr = (key: string) =>
      scalar({ nodeId, kind: "attr", key, relative })?.value;
    return Object.freeze({
      id: nodeId,
      title,
      onlineState,
      // Resolve nodeCheckState on first property read so lenses not inspecting check state avoid running check sandboxes.
      get nodeCheckState() {
        checkState ??=
          (request({
            nodeId,
            kind: "checkState",
            key: "nodeCheckState",
            relative,
          }) as LensNode["nodeCheckState"] | undefined) ?? "unchecked";
        return checkState;
      },
      attr,
      metric: (key: string) =>
        scalar({ nodeId, kind: "metric", key, relative })?.value,
      listMetrics(prefix = "") {
        const metrics = request({
          nodeId,
          kind: "list",
          key: prefix,
          relative,
        }) as LensMetric[] | undefined;
        return (metrics ?? []).map(
          ({ key, kind, value, unit, stale: expired, provenance }) =>
            Object.freeze({
              key,
              kind,
              unit,
              get value() {
                if (expired) stale = true;
                recordInput(nodeId, "metric", key, expired, provenance);
                useMetric(nodeId, key);
                return value;
              },
            }),
        );
      },
      counterDelta(
        keys: string | string[],
        window: { windowSeconds: number } | { monthlyResetDayAttr: string },
      ) {
        if (typeof window !== "object" || window === null)
          throw new Error("A lens counter requires a window.");
        if (
          "monthlyResetDayAttr" in window &&
          attr(window.monthlyResetDayAttr) === undefined
        )
          return undefined;
        const list = typeof keys === "string" ? [keys] : keys;
        if (!Array.isArray(list) || list.length === 0)
          throw new Error("A lens counter requires at least one key.");
        let sum = 0;
        let available = true;
        const readKeys: string[] = [];
        for (const key of new Set(list)) {
          const value = scalar({
            nodeId,
            kind: "counter",
            key,
            window,
            relative,
          })?.value;
          if (typeof value === "number") {
            sum += value;
            readKeys.push(key);
          } else available = false;
        }
        if (available && Number.isFinite(sum)) {
          for (const key of readKeys) useMetric(nodeId, key);
          return sum;
        }
        return undefined;
      },
      untilDays(key: string) {
        const value = attr(key);
        const expiresAt = typeof value === "string" ? Date.parse(value) : NaN;
        return Number.isFinite(expiresAt)
          ? (expiresAt - at) / 86_400_000
          : undefined;
      },
    });
  }
  function resolveSeriesLines(
    lines: Array<{
      label: string;
      node: string;
      metricKey: string;
      transform?: string;
    }>,
  ) {
    return lines.map(({ node, ...line }) => {
      if (!Object.hasOwn(refs, node))
        throw new Error(`Unknown or ambiguous node reference: ${node}.`);
      return { ...line, nodeId: refs[node] };
    });
  }
  function make(
    kind: LensBlockKind,
    spec: { id?: string; title?: string },
    fields: Record<string, unknown> = {},
  ) {
    if (kind !== headerKind)
      throw new Error(`Lens kind is ${headerKind}, not ${kind}.`);
    if (spec.id !== undefined) {
      if (typeof spec.id !== "string" || spec.id.trim() !== headerId)
        throw new Error("Lens block id must match the lens header id.");
    }
    if (spec.title !== undefined) {
      if (typeof spec.title !== "string" || spec.title.trim() !== headerTitle)
        throw new Error("Lens block title must match the lens header title.");
    }
    const { id: _id, title: _title, ...rest } = spec;
    const token = Object.freeze(Object.create(null) as object);
    created.set(token, {
      status: "available",
      block: {
        ...rest,
        ...fields,
        kind,
        lensId,
        blockId,
        title: headerTitle,
        stale: false,
      },
    });
    return token;
  }
  const emptySelf: LensNode = {
    id: "",
    title: "",
    onlineState: "unmanaged",
    nodeCheckState: "unchecked",
  };
  const ctx = Object.freeze({
    at: new Date(at).toISOString(),
    self: reader(self ?? emptySelf, true),
    nodes: () => nodes.map((node) => reader(node, false)),
    notApplicable() {
      const token = Object.freeze(Object.create(null) as object);
      created.set(token, { status: "not_applicable" });
      return token;
    },
    insufficient(partial?: Record<string, unknown>) {
      const token = Object.freeze(Object.create(null) as object);
      if (partial === undefined) {
        created.set(token, { status: "insufficient" });
        return token;
      }
      if (
        typeof partial !== "object" ||
        partial === null ||
        Array.isArray(partial)
      )
        throw new Error("Lens insufficient partial value must be an object.");
      const normalized: Record<string, unknown> = { ...partial };
      if (
        typeof normalized.current === "number" &&
        typeof normalized.max === "number"
      ) {
        if (
          !Number.isFinite(normalized.current) ||
          !Number.isFinite(normalized.max)
        )
          throw new Error("A meter requires finite current and max values.");
        normalized.ratio =
          normalized.max > 0
            ? Math.max(0, Math.min(1, normalized.current / normalized.max))
            : 0;
      }
      if (Array.isArray(normalized.lines)) {
        const resolved = resolveSeriesLines(
          normalized.lines as Array<{
            label: string;
            node: string;
            metricKey: string;
            transform?: string;
          }>,
        );
        normalized.lines = resolved.filter(
          (line): line is Omit<typeof line, "nodeId"> & { nodeId: string } =>
            line.nodeId !== null,
        );
      }
      created.set(token, { status: "insufficient", partial: normalized });
      return token;
    },
    stat: (spec: { id?: string; title?: string }) => make("stat", spec),
    meter(spec: { id?: string; title?: string; current: number; max: number }) {
      if (!Number.isFinite(spec.current) || !Number.isFinite(spec.max))
        throw new Error("A meter requires finite current and max values.");
      const ratio =
        spec.max > 0 ? Math.max(0, Math.min(1, spec.current / spec.max)) : 0;
      return make("meter", spec, { ratio });
    },
    table: (spec: { id?: string; title?: string }) => make("table", spec),
    series(spec: {
      id?: string;
      title?: string;
      lines: Array<{
        label: string;
        node: string;
        metricKey: string;
        transform?: string;
      }>;
    }) {
      if (!Array.isArray(spec.lines))
        throw new Error("A series requires line bindings.");
      return make("series", spec, { lines: resolveSeriesLines(spec.lines) });
    },
  });

  const returned = Reflect.apply(project, undefined, [ctx]);
  if (
    typeof returned !== "object" ||
    returned === null ||
    !created.has(returned)
  ) {
    throw new Error(
      "A lens must return a single result from ctx.stat, ctx.meter, ctx.table, ctx.series, ctx.insufficient, or ctx.notApplicable.",
    );
  }
  const outcome = created.get(returned)!;
  const base = {
    lensId,
    blockId,
    scope,
    ...(self === undefined ? {} : { nodeId: self.id }),
    kind: headerKind,
    title: headerTitle,
  };
  if (outcome.status === "not_applicable") {
    return { ...base, status: "not_applicable" };
  }
  if (outcome.status === "insufficient") {
    const partial = outcome.partial;
    const partialLines = Array.isArray(partial?.lines)
      ? (partial.lines as Array<{ nodeId: string; metricKey: string }>)
      : [];
    const presented = new Map<string, { nodeId: string; key: string }>();
    for (const line of partialLines) {
      scalar({
        nodeId: line.nodeId,
        kind: "metric",
        key: line.metricKey,
        relative: false,
      });
      presented.set(JSON.stringify([line.nodeId, line.metricKey]), {
        nodeId: line.nodeId,
        key: line.metricKey,
      });
    }
    let presentedMetrics: Array<{ nodeId: string; key: string }> = [];
    if (headerKind === "series") {
      presentedMetrics = [...presented.values()];
    } else if (partial !== undefined) {
      const hasPresentedValue =
        (headerKind === "stat" &&
          (partial.value !== undefined || partial.subtitle !== undefined)) ||
        (headerKind === "meter" &&
          (partial.current !== undefined ||
            partial.max !== undefined ||
            partial.displayCurrent !== undefined ||
            partial.displayMax !== undefined)) ||
        (headerKind === "table" &&
          Array.isArray(partial.rows) &&
          partial.rows.length > 0);
      if (hasPresentedValue) presentedMetrics = [...consumed.values()];
    }
    return {
      ...base,
      status: "insufficient",
      stale,
      ...(partial === undefined ? {} : { partial }),
      inputs: [...inputs.values()],
      presentedMetrics,
    };
  }

  const block = outcome.block;
  let presentedMetrics = [...consumed.values()];
  if (block.kind === "series") {
    const lines = block.lines as Array<{
      nodeId: string | null;
      metricKey: string;
    }>;
    const visible: Array<{ nodeId: string; metricKey: string }> = [];
    const bound = new Map<string, { nodeId: string; key: string }>();
    for (const line of lines) {
      const { nodeId, metricKey } = line;
      if (nodeId === null) continue;
      visible.push({ ...line, nodeId });
      scalar({ nodeId, kind: "metric", key: metricKey, relative: false });
      bound.set(JSON.stringify([nodeId, metricKey]), {
        nodeId,
        key: metricKey,
      });
    }
    if (lines.length > 0 && visible.length === 0)
      return { ...base, status: "not_applicable" };
    block.lines = visible;
    presentedMetrics = [...bound.values()];
  }
  block.stale = stale;
  return {
    ...base,
    status: "available",
    block,
    inputs: [...inputs.values()],
    presentedMetrics,
  };
}

/** Holds only the compiled script. Its module and projection are recreated for each invocation. */
export function createLensRunner(javascript: string) {
  const execute = createRuleScript(javascript, runLens);
  const header = (at: number): LensHeader =>
    lensHeaderSchema.parse(execute({ at }));
  return {
    header,
    scope: (at: number): LensScope => header(at).scope,
    project(
      at: number,
      context: LensContext,
      read: (request: LensRead) => LensWireResult,
    ): LensCardOutcome {
      const input: Invocation = { at, context };
      const raw = execute(input, (message) =>
        JSON.stringify(read(JSON.parse(message) as LensRead) ?? null),
      );
      const validated = lensCardOutcomeSchema.safeParse(raw);
      if (!validated.success) {
        throw new Error(
          `Invalid lens block: ${validated.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; ")}`,
        );
      }
      const outcome = validated.data;
      if (outcome.status === "available" && outcome.block.kind === "table") {
        validateTableShape(outcome.block.columns, outcome.block.rows);
      } else if (
        outcome.status === "insufficient" &&
        outcome.partial?.columns !== undefined &&
        outcome.partial?.rows !== undefined
      ) {
        validateTableShape(outcome.partial.columns, outcome.partial.rows);
      }
      return outcome;
    },
  };
}

export type { ViewBlock };

import {
  lensScopeSchema,
  viewBlockSchema,
  type LensScope,
  type MetricReading,
  type ViewBlock,
} from "@enoki/core";

import type { CheckRead, CheckReading } from "./check-runner.ts";
import { createRuleScript } from "./rule-vm.ts";

export type LensNode = {
  id: string;
  title: string;
  onlineState: "up" | "asleep" | "offline" | "unmanaged";
  nodeCheckState: "up" | "degraded" | "down" | "unknown" | "unchecked";
};
export type LensRead = (
  | (CheckRead & { kind: "attr" | "metric" | "counter" })
  | { nodeId: string; kind: "list"; key: string }
) & { relative: boolean };

export type LensContext = {
  path: string;
  self: LensNode | undefined;
  nodes: readonly LensNode[];
  /** A null binding is a known node outside this surface after retirement. */
  refs: Record<string, string | null>;
};
type Invocation = { at: number; context?: LensContext };
type LensReading = CheckReading & { stale: boolean };
type LensMetric = MetricReading & { stale: boolean };
type RunResult = {
  blocks: ViewBlock[];
  consumed: Array<{ nodeId: string; key: string }>;
};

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
    Object.getPrototypeOf(definition) !== Object.prototype ||
    Reflect.ownKeys(definition).length !== 2 ||
    typeof Object.getOwnPropertyDescriptor(definition, "project")?.value !==
      "function"
  )
    throw new Error(
      "A lens must default-export a scope and a project function.",
    );

  const scope = Object.getOwnPropertyDescriptor(definition, "scope")
    ?.value as unknown;
  if (scope !== "node" && scope !== "global")
    throw new Error("A lens scope must be node or global.");
  if (context === undefined) return scope;

  const { self, nodes, refs, path } = context;
  const created = new Map<object, Record<string, unknown>>();
  const consumed = new Map<string, { nodeId: string; key: string }>();
  // Computed values cannot carry provenance through user code. Mark the result
  // stale if any data used by the projection has passed its freshness window.
  let stale = false;
  function useMetric(nodeId: string, key: string): void {
    consumed.set(JSON.stringify([nodeId, key]), { nodeId, key });
  }
  function request(payload: LensRead): LensReading | LensMetric[] | undefined {
    if (!payload.nodeId) return undefined;
    if (
      typeof payload.key !== "string" ||
      (!payload.key && payload.kind !== "list")
    )
      throw new Error("A lens data key must be a nonempty string.");
    return (JSON.parse(read(JSON.stringify(payload))) ?? undefined) as
      | LensReading
      | LensMetric[]
      | undefined;
  }
  function scalar(payload: LensRead): LensReading | undefined {
    const result = request(payload) as LensReading | undefined;
    if (result !== undefined) {
      if (result.stale) stale = true;
      if (payload.kind === "metric" || payload.kind === "counter")
        useMetric(payload.nodeId, payload.key);
    }
    return result;
  }
  function reader(node: LensNode, relative: boolean) {
    const { id: nodeId } = node;
    const attr = (key: string) =>
      scalar({ nodeId, kind: "attr", key, relative })?.value;
    return Object.freeze({
      ...node,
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
          ({ key, kind, value, unit, stale: expired }) =>
            Object.freeze({
              key,
              kind,
              unit,
              get value() {
                if (expired) stale = true;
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
        for (const key of new Set(list)) {
          const value = scalar({
            nodeId,
            kind: "counter",
            key,
            window,
            relative,
          })?.value;
          if (typeof value === "number") sum += value;
          else available = false;
        }
        return available && Number.isFinite(sum) ? sum : undefined;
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
  function make(
    kind: string,
    spec: { id: string; title: string },
    fields: Record<string, unknown> = {},
  ) {
    const { id, ...rest } = spec;
    if (typeof id !== "string" || id.trim().length === 0)
      throw new Error("A lens block requires a nonempty id.");
    const token = Object.freeze(Object.create(null) as object);
    const blockId = JSON.stringify([path, self?.id ?? null, id.trim()]);
    created.set(token, { ...rest, ...fields, kind, blockId, stale: false });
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
    stat: (spec: { id: string; title: string }) => make("stat", spec),
    meter(spec: { id: string; title: string; current: number; max: number }) {
      if (!Number.isFinite(spec.current) || !Number.isFinite(spec.max))
        throw new Error("A meter requires finite current and max values.");
      const ratio =
        spec.max > 0 ? Math.max(0, Math.min(1, spec.current / spec.max)) : 0;
      return make("meter", spec, { ratio });
    },
    table: (spec: { id: string; title: string }) => make("table", spec),
    series(spec: {
      id: string;
      title: string;
      lines: Array<{
        label: string;
        node: string;
        metricKey: string;
        transform?: string;
      }>;
    }) {
      if (!Array.isArray(spec.lines))
        throw new Error("A series requires line bindings.");
      const lines = spec.lines.map(({ node, ...line }) => {
        if (!Object.hasOwn(refs, node))
          throw new Error(`Unknown or ambiguous node reference: ${node}.`);
        return { ...line, nodeId: refs[node] };
      });
      return make("series", spec, { lines });
    },
  });

  const { project } = definition as {
    project(this: void, context: typeof ctx): unknown;
  };
  const returned = project(ctx);
  if (!Array.isArray(returned))
    throw new Error("A lens must return an array of blocks.");

  const blocks: Array<Record<string, unknown>> = [];
  const ids = new Set<unknown>();
  for (const token of returned as object[]) {
    const block = created.get(token);
    if (block === undefined)
      throw new Error("Use a lens constructor for every returned block.");
    if (ids.has(block.blockId))
      throw new Error("A lens returned a duplicate block id.");
    ids.add(block.blockId);
    if (block.kind === "series") {
      const lines = block.lines as Array<{
        nodeId: string | null;
        metricKey: string;
      }>;
      const visible = [];
      for (const line of lines) {
        const { nodeId, metricKey } = line;
        if (nodeId === null) continue;
        visible.push(line);
        scalar({ nodeId, kind: "metric", key: metricKey, relative: false });
        useMetric(nodeId, metricKey);
      }
      if (lines.length > 0 && visible.length === 0) continue;
      block.lines = visible;
    }
    blocks.push(block);
  }
  for (const block of blocks) block.stale = stale;
  return {
    blocks,
    consumed: blocks.length === 0 ? [] : [...consumed.values()],
  };
}

/** Holds only the compiled script. Its module and projection are recreated for each invocation. */
export function createLensRunner(javascript: string) {
  const execute = createRuleScript(javascript, runLens);
  return {
    scope: (at: number): LensScope => lensScopeSchema.parse(execute({ at })),
    project(
      at: number,
      context: LensContext,
      read: (request: LensRead) => LensReading | LensMetric[] | undefined,
    ): RunResult {
      const input: Invocation = { at, context };
      const result = execute(input, (message) =>
        JSON.stringify(read(JSON.parse(message) as LensRead) ?? null),
      ) as RunResult;
      const blocks = result.blocks.map((block) => {
        const validated = viewBlockSchema.safeParse(block);
        if (!validated.success)
          throw new Error(
            `Invalid lens block: ${validated.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; ")}`,
          );
        if (validated.data.kind === "table") {
          const { columns, rows } = validated.data;
          const keys = new Set(columns.map(({ key }) => key));
          if (
            keys.size !== columns.length ||
            rows.some(
              (row) =>
                Object.keys(row).length !== keys.size ||
                [...keys].some((key) => !Object.hasOwn(row, key)),
            )
          )
            throw new Error(
              "A lens table needs unique columns and a value for each column.",
            );
        }
        return validated.data;
      });
      return { blocks, consumed: result.consumed };
    },
  };
}

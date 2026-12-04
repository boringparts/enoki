import {
  lensCardOutcomeSchema,
  lensHeaderSchema,
  semanticUnitKinds,
  type LensBlockKind,
  type LensCardOutcome,
  type LensHeader,
  type LensInputEvidence,
  type LensInputWindow,
  type MetricReading,
  type Provenance,
  type SemanticUnitKind,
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
type Invocation = {
  at: number;
  context?: LensContext;
  unitKinds?: readonly SemanticUnitKind[];
};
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
  { at, context, unitKinds = [] }: Invocation,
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
      !["scope", "kind", "id", "title", "description", "project"].includes(
        key,
      ) ||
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
    !["stat", "meter", "table", "series", "comparison"].includes(
      String(header.kind),
    ) ||
    typeof header.title !== "string" ||
    header.title.trim().length === 0 ||
    (header.id !== undefined &&
      (typeof header.id !== "string" || header.id.trim().length === 0))
  ) {
    throw new Error("Invalid lens header values.");
  }
  if (
    header.description !== undefined &&
    (typeof header.description !== "string" ||
      /[\r\n]/u.test(header.description) ||
      header.description.trim().length === 0)
  ) {
    throw new Error("Lens description must be a non-blank single line.");
  }
  if (context === undefined) return header;

  const maxWindowSeconds = 365 * 86_400;
  function isPlainObject(value: unknown): value is Record<string, unknown> {
    return (
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      (Object.getPrototypeOf(value) === Object.prototype ||
        Object.getPrototypeOf(value) === null)
    );
  }
  function assertOwnKeys(
    target: Record<string, unknown>,
    allowed: readonly string[],
    label: string,
  ): void {
    for (const key of Reflect.ownKeys(target)) {
      if (typeof key !== "string") {
        throw new Error(`Unexpected symbol key in ${label}.`);
      }
      const desc = Object.getOwnPropertyDescriptor(target, key);
      if (desc === undefined || !("value" in desc)) {
        throw new Error(`Non-static property "${key}" in ${label}.`);
      }
      if (!allowed.includes(key)) {
        if (key === "mode") {
          throw new Error(
            'Series field "mode" is not supported; lenses declare pure data only.',
          );
        }
        if (key === "displayCurrent" || key === "displayMax") {
          throw new Error(
            `Meter field "${key}" is not supported; use "unit" and optional "detail" instead.`,
          );
        }
        throw new Error(`Unexpected ${label} field: ${key}.`);
      }
    }
  }
  function validateUnit(
    unit: unknown,
    label: string,
    allowLegacy = true,
  ): void {
    if (allowLegacy && typeof unit === "string") return;
    if (!isPlainObject(unit)) {
      throw new Error(`Invalid UnitFormat in ${label}.`);
    }
    if (unitKinds.some((kind) => kind === unit.kind)) {
      assertOwnKeys(unit, ["kind"], `${label} unit`);
      return;
    }
    const custom = unit.kind === "custom";
    if (!custom && (!allowLegacy || "kind" in unit)) {
      throw new Error(`Invalid UnitFormat kind in ${label}.`);
    }
    const tag = custom ? ["kind"] : [];
    if (custom && "suffix" in unit) {
      assertOwnKeys(unit, [...tag, "suffix"], `${label} unit`);
      if (typeof unit.suffix !== "string" || unit.suffix.trim().length === 0) {
        throw new Error(
          `UnitFormat suffix in ${label} must be a non-blank string.`,
        );
      }
      return;
    }
    if ("base" in unit || "units" in unit) {
      assertOwnKeys(unit, [...tag, "base", "units"], `${label} unit`);
      if (
        typeof unit.base !== "number" ||
        !Number.isFinite(unit.base) ||
        unit.base <= 1
      ) {
        throw new Error(
          `UnitFormat base in ${label} must be a finite number greater than 1.`,
        );
      }
      if (
        !Array.isArray(unit.units) ||
        unit.units.length === 0 ||
        [...unit.units].some((entry) => typeof entry !== "string")
      ) {
        throw new Error(
          `UnitFormat units in ${label} must be a non-empty string array.`,
        );
      }
      return;
    }
    if ("steps" in unit) {
      assertOwnKeys(unit, [...tag, "steps"], `${label} unit`);
      if (!Array.isArray(unit.steps) || unit.steps.length === 0) {
        throw new Error(
          `UnitFormat steps in ${label} must be a non-empty array.`,
        );
      }
      let previous = 0;
      for (const step of unit.steps) {
        if (
          !Array.isArray(step) ||
          step.length !== 2 ||
          typeof step[0] !== "number" ||
          !Number.isFinite(step[0]) ||
          step[0] <= 0 ||
          step[0] <= previous ||
          typeof step[1] !== "string"
        ) {
          throw new Error(
            `UnitFormat steps in ${label} must contain strictly increasing positive thresholds.`,
          );
        }
        previous = step[0];
      }
      return;
    }
    throw new Error(`Invalid UnitFormat object in ${label}.`);
  }
  function validateStatSpec(
    spec: Record<string, unknown>,
    isPartial: boolean,
  ): void {
    assertOwnKeys(
      spec,
      isPartial
        ? ["value", "unit", "subtitle"]
        : ["id", "title", "value", "unit", "subtitle"],
      "stat",
    );
    const { value, unit } = spec;
    if (typeof value === "number" && Number.isFinite(value)) {
      if (unit !== undefined) validateUnit(unit, "stat", false);
    } else {
      if (unit !== undefined)
        throw new Error("A stat unit requires a numeric value.");
      if (
        !(isPartial && value === undefined) &&
        typeof value !== "boolean" &&
        (typeof value !== "string" || value.trim().length === 0)
      ) {
        throw new Error(
          "A stat requires a finite number, a boolean, or a non-blank string value.",
        );
      }
    }
    if (spec.subtitle !== undefined && typeof spec.subtitle !== "string") {
      throw new Error("Stat subtitle must be a string.");
    }
  }
  function validateMeterSpec(
    spec: Record<string, unknown>,
    isPartial: boolean,
  ): Record<string, unknown> {
    assertOwnKeys(
      spec,
      isPartial
        ? ["current", "max", "unit", "detail", "ratio"]
        : ["id", "title", "current", "max", "unit", "detail"],
      "meter",
    );
    if (!isPartial) {
      if (
        typeof spec.current !== "number" ||
        !Number.isFinite(spec.current) ||
        spec.current < 0 ||
        typeof spec.max !== "number" ||
        !Number.isFinite(spec.max) ||
        spec.max < 0
      ) {
        throw new Error(
          "A meter requires finite non-negative current and max values.",
        );
      }
    } else {
      if (
        spec.current !== undefined &&
        (typeof spec.current !== "number" ||
          !Number.isFinite(spec.current) ||
          spec.current < 0)
      ) {
        throw new Error("A meter requires finite current and max values.");
      }
      if (
        spec.max !== undefined &&
        (typeof spec.max !== "number" ||
          !Number.isFinite(spec.max) ||
          spec.max < 0)
      ) {
        throw new Error("A meter requires finite current and max values.");
      }
    }
    if (spec.unit !== undefined) validateUnit(spec.unit, "meter");
    if (spec.detail !== undefined && typeof spec.detail !== "string") {
      throw new Error("Meter detail must be a string.");
    }
    const normalized = { ...spec };
    if (
      typeof normalized.current === "number" &&
      typeof normalized.max === "number"
    ) {
      normalized.ratio =
        normalized.max > 0
          ? Math.max(0, Math.min(1, normalized.current / normalized.max))
          : 0;
    }
    return normalized;
  }
  function validateTableSpec(
    spec: Record<string, unknown>,
    isPartial: boolean,
  ): void {
    const numericKeys = new Set<string>();
    assertOwnKeys(
      spec,
      isPartial ? ["columns", "rows"] : ["id", "title", "columns", "rows"],
      "table",
    );
    if (!isPartial && !Array.isArray(spec.columns)) {
      throw new Error("A lens table requires columns.");
    }
    if (spec.columns !== undefined) {
      if (
        !Array.isArray(spec.columns) ||
        (!isPartial && spec.columns.length === 0)
      ) {
        throw new Error("A lens table requires at least one column.");
      }
      const keys = new Set<string>();
      for (const col of spec.columns) {
        if (!isPlainObject(col)) {
          throw new Error("A table column must be an object.");
        }
        assertOwnKeys(col, ["key", "label", "unit", "align"], "table column");
        if (
          typeof col.key !== "string" ||
          col.key.trim().length === 0 ||
          typeof col.label !== "string" ||
          col.label.trim().length === 0
        ) {
          throw new Error("Table columns require non-empty key and label.");
        }
        if (keys.has(col.key)) {
          throw new Error(
            "A lens table needs unique columns and a value for each column.",
          );
        }
        keys.add(col.key);
        if (col.unit !== undefined) {
          validateUnit(col.unit, "table column");
          numericKeys.add(col.key);
        }
        if (
          col.align !== undefined &&
          col.align !== "left" &&
          col.align !== "right"
        ) {
          throw new Error("Table column align must be 'left' or 'right'.");
        }
      }
    }
    if (!isPartial && !Array.isArray(spec.rows)) {
      throw new Error("A lens table requires rows.");
    }
    if (spec.rows !== undefined) {
      if (!Array.isArray(spec.rows)) {
        throw new Error("Table rows must be an array.");
      }
      for (const row of spec.rows) {
        if (!isPlainObject(row)) {
          throw new Error("Each table row must be an object.");
        }
        for (const [key, val] of Object.entries(row)) {
          const finiteNumber = typeof val === "number" && Number.isFinite(val);
          if (val === null || finiteNumber) continue;
          if (numericKeys.has(key)) {
            throw new Error(
              `Table cell "${key}" requires a finite number or null when the column declares a unit.`,
            );
          }
          if (typeof val !== "string" && typeof val !== "boolean") {
            throw new Error(
              `Table cell "${key}" must be a string, boolean, finite number or null.`,
            );
          }
        }
      }
    }
  }
  function validateSeriesSpec(
    spec: Record<string, unknown>,
    isPartial: boolean,
  ): Record<string, unknown> {
    assertOwnKeys(
      spec,
      isPartial
        ? [
            "unit",
            "windowSeconds",
            "bucketSeconds",
            "relation",
            "capacity",
            "lines",
          ]
        : [
            "id",
            "title",
            "unit",
            "windowSeconds",
            "bucketSeconds",
            "relation",
            "capacity",
            "lines",
          ],
      "series",
    );
    if (spec.unit !== undefined) validateUnit(spec.unit, "series");
    if (spec.windowSeconds !== undefined) {
      if (
        typeof spec.windowSeconds !== "number" ||
        !Number.isInteger(spec.windowSeconds) ||
        spec.windowSeconds <= 0 ||
        spec.windowSeconds > maxWindowSeconds
      ) {
        throw new Error(
          `Series windowSeconds must be a positive integer up to ${maxWindowSeconds}.`,
        );
      }
    }
    const effectiveWindow =
      typeof spec.windowSeconds === "number" ? spec.windowSeconds : 86_400;
    if (spec.bucketSeconds !== undefined) {
      if (
        typeof spec.bucketSeconds !== "number" ||
        !Number.isInteger(spec.bucketSeconds) ||
        spec.bucketSeconds <= 0 ||
        spec.bucketSeconds > effectiveWindow
      ) {
        throw new Error(
          "Series bucketSeconds must be a positive integer no greater than windowSeconds.",
        );
      }
    }
    if (
      spec.relation !== undefined &&
      spec.relation !== "independent" &&
      spec.relation !== "parts" &&
      spec.relation !== "bidirectional"
    ) {
      throw new Error(
        "Series relation must be 'independent', 'parts', or 'bidirectional'.",
      );
    }
    const isBidirectional = spec.relation === "bidirectional";
    if (isPlainObject(spec.capacity)) {
      assertOwnKeys(spec.capacity, ["value", "label"], "series capacity");
      if (
        typeof spec.capacity.value !== "number" ||
        !Number.isFinite(spec.capacity.value) ||
        spec.capacity.value < 0
      ) {
        throw new Error(
          "Series capacity value must be a finite non-negative number.",
        );
      }
      if (
        spec.capacity.label !== undefined &&
        (typeof spec.capacity.label !== "string" ||
          spec.capacity.label.trim().length === 0)
      ) {
        throw new Error("Series capacity label must be a non-empty string.");
      }
    } else if (
      spec.capacity !== undefined &&
      (typeof spec.capacity !== "number" ||
        !Number.isFinite(spec.capacity) ||
        spec.capacity < 0)
    ) {
      throw new Error("Series capacity must be a finite non-negative number.");
    }
    if (!isPartial && (!Array.isArray(spec.lines) || spec.lines.length === 0)) {
      throw new Error("A series requires line bindings.");
    }
    const normalized = { ...spec };
    if (spec.lines !== undefined) {
      if (!Array.isArray(spec.lines)) {
        throw new Error("Series lines must be an array.");
      }
      if (!isPartial && spec.lines.length === 0) {
        throw new Error("A series requires at least one line.");
      }
      const resolvedLines: Array<Record<string, unknown>> = [];
      for (const rawLine of spec.lines) {
        if (!isPlainObject(rawLine)) {
          throw new Error("Each series line must be an object.");
        }
        assertOwnKeys(
          rawLine,
          ["label", "node", "metricKey", "transform", "scale", "direction"],
          "series line",
        );
        if (
          typeof rawLine.label !== "string" ||
          rawLine.label.trim().length === 0 ||
          typeof rawLine.node !== "string" ||
          typeof rawLine.metricKey !== "string" ||
          rawLine.metricKey.trim().length === 0
        ) {
          throw new Error("Series lines require label, node, and metricKey.");
        }
        if (
          rawLine.transform !== undefined &&
          rawLine.transform !== "raw" &&
          rawLine.transform !== "rate" &&
          rawLine.transform !== "delta" &&
          rawLine.transform !== "cumulative_delta"
        ) {
          throw new Error(
            "Series line transform must be 'raw', 'rate', 'delta', or 'cumulative_delta'.",
          );
        }
        if (rawLine.scale !== undefined) {
          if (
            typeof rawLine.scale !== "number" ||
            !Number.isFinite(rawLine.scale) ||
            rawLine.scale <= 0
          ) {
            throw new Error(
              "Series line scale must be a finite positive number.",
            );
          }
        }
        if (isBidirectional) {
          if (rawLine.direction !== "in" && rawLine.direction !== "out") {
            throw new Error(
              "Bidirectional series lines require direction ('in' or 'out').",
            );
          }
        } else if (rawLine.direction !== undefined) {
          throw new Error(
            "Series line direction is only allowed when relation is 'bidirectional'.",
          );
        }
        if (!Object.hasOwn(refs, rawLine.node)) {
          throw new Error(
            `Unknown or ambiguous node reference: ${rawLine.node}.`,
          );
        }
        const { node, ...rest } = rawLine;
        const resolvedNodeId = refs[node];
        if (!isPartial || resolvedNodeId !== null) {
          resolvedLines.push({ ...rest, nodeId: resolvedNodeId });
        }
      }
      normalized.lines = resolvedLines;
    }
    return normalized;
  }
  function validateComparisonSpec(
    spec: Record<string, unknown>,
    isPartial: boolean,
  ): void {
    assertOwnKeys(
      spec,
      isPartial
        ? ["unit", "composition", "total", "fields", "items"]
        : ["id", "title", "unit", "composition", "total", "fields", "items"],
      "comparison",
    );
    if (spec.unit !== undefined) validateUnit(spec.unit, "comparison");
    if (
      spec.composition !== undefined &&
      spec.composition !== "independent" &&
      spec.composition !== "parts"
    ) {
      throw new Error(
        "Comparison composition must be 'independent' or 'parts'.",
      );
    }
    const isParts = spec.composition === "parts";
    if (spec.total !== undefined) {
      if (
        typeof spec.total !== "number" ||
        !Number.isFinite(spec.total) ||
        spec.total < 0
      ) {
        throw new Error(
          "Comparison total must be a finite non-negative number.",
        );
      }
    }
    let fieldKeys: Set<string> | undefined;
    if (spec.fields !== undefined) {
      if (!Array.isArray(spec.fields) || spec.fields.length === 0) {
        throw new Error("Comparison fields must be a non-empty array.");
      }
      fieldKeys = new Set<string>();
      for (const field of spec.fields) {
        if (!isPlainObject(field)) {
          throw new Error("Each comparison field must be an object.");
        }
        assertOwnKeys(field, ["key", "label", "direction"], "comparison field");
        if (
          typeof field.key !== "string" ||
          field.key.trim().length === 0 ||
          typeof field.label !== "string" ||
          field.label.trim().length === 0
        ) {
          throw new Error("Comparison fields require non-empty key and label.");
        }
        if (fieldKeys.has(field.key)) {
          throw new Error(`Duplicate comparison field key: ${field.key}.`);
        }
        fieldKeys.add(field.key);
        if (
          field.direction !== undefined &&
          field.direction !== "in" &&
          field.direction !== "out"
        ) {
          throw new Error("Comparison field direction must be 'in' or 'out'.");
        }
      }
    }
    if (!isPartial && !Array.isArray(spec.items)) {
      throw new Error("A comparison requires an items array.");
    }
    if (spec.items !== undefined) {
      if (!Array.isArray(spec.items)) {
        throw new Error("Comparison items must be an array.");
      }
      for (const item of spec.items) {
        if (!isPlainObject(item)) {
          throw new Error("Each comparison item must be an object.");
        }
        if (typeof item.label !== "string" || item.label.trim().length === 0) {
          throw new Error("Comparison items require a non-empty label.");
        }
        if (fieldKeys === undefined) {
          assertOwnKeys(item, ["label", "value"], "comparison item");
          if (!isPartial && typeof item.value !== "number") {
            throw new Error(
              "Single-metric comparison items require a numeric value.",
            );
          }
          if (item.value !== undefined) {
            if (
              typeof item.value !== "number" ||
              !Number.isFinite(item.value)
            ) {
              throw new Error("Comparison item value must be a finite number.");
            }
            if (isParts && item.value < 0) {
              throw new Error(
                "Parts comparison item values must be non-negative.",
              );
            }
          }
        } else {
          assertOwnKeys(item, ["label", "values", "total"], "comparison item");
          if (!isPlainObject(item.values)) {
            throw new Error(
              "Multi-metric comparison items require a values object.",
            );
          }
          const valueKeys = Object.keys(item.values);
          if (
            valueKeys.length !== fieldKeys.size ||
            [...fieldKeys].some(
              (key) => !Object.hasOwn(item.values as object, key),
            )
          ) {
            throw new Error(
              "Comparison item values keys must match declared fields.",
            );
          }
          for (const key of valueKeys) {
            const entry = item.values[key];
            if (isPartial && entry === null) continue;
            if (typeof entry !== "number" || !Number.isFinite(entry)) {
              throw new Error(
                `Comparison item value for "${key}" must be a finite number.`,
              );
            }
            if (isParts && entry < 0) {
              throw new Error(
                "Parts comparison item values must be non-negative.",
              );
            }
          }
          if (item.total !== undefined) {
            if (
              typeof item.total !== "number" ||
              !Number.isFinite(item.total) ||
              item.total < 0
            ) {
              throw new Error(
                "Comparison item total must be a finite non-negative number.",
              );
            }
          }
        }
      }
    }
  }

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
  // Computed values cannot carry provenance through user code. Mark the result
  // stale if any data used by the projection has passed its freshness window.
  let stale = false;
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
          if (typeof value === "number") {
            sum += value;
          } else available = false;
        }
        return available && Number.isFinite(sum) ? sum : undefined;
      },
      timestamp(key: string) {
        const value = attr(key);
        if (typeof value === "number")
          return Number.isFinite(value) ? value : undefined;
        if (typeof value !== "string") return undefined;
        const dateTime =
          /^(\d{4}|[+-]\d{6})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?$/u.exec(
            value,
          );
        if (dateTime === null) return undefined;
        const [, year, month, day, offset] = dateTime;
        const endOfMonth = new Date(0);
        endOfMonth.setUTCFullYear(Number(year), Number(month), 0);
        if (Number(day) > endOfMonth.getUTCDate()) return undefined;
        // Interpret an ISO local date-time as UTC to keep replay independent of the host timezone.
        const timestamp = Date.parse(
          offset === undefined ? `${value}Z` : value,
        );
        return Number.isFinite(timestamp) ? timestamp : undefined;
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
  const units = Object.freeze({
    ...Object.fromEntries(
      unitKinds.map((kind) => [kind, Object.freeze({ kind })]),
    ),
    custom(spec: unknown) {
      if (!isPlainObject(spec))
        throw new Error("A custom unit requires a specification object.");
      assertOwnKeys(spec, ["suffix", "base", "units", "steps"], "custom unit");
      const unit: Record<string, unknown> = { ...spec, kind: "custom" };
      validateUnit(unit, "custom unit");
      if (typeof unit.suffix === "string") unit.suffix = unit.suffix.trim();
      if (Array.isArray(unit.units))
        unit.units = Object.freeze([...unit.units]);
      if (Array.isArray(unit.steps)) {
        unit.steps = Object.freeze(
          unit.steps.map((step: unknown[]) => Object.freeze([...step])),
        );
      }
      return Object.freeze(unit);
    },
  });
  const ctx = Object.freeze({
    at: new Date(at).toISOString(),
    self: reader(self ?? emptySelf, true),
    units,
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
      if (!isPlainObject(partial))
        throw new Error("Lens insufficient partial value must be an object.");
      let normalized: Record<string, unknown> = { ...partial };
      if (headerKind === "stat") validateStatSpec(normalized, true);
      else if (headerKind === "meter")
        normalized = validateMeterSpec(normalized, true);
      else if (headerKind === "table") validateTableSpec(normalized, true);
      else if (headerKind === "series")
        normalized = validateSeriesSpec(normalized, true);
      else if (headerKind === "comparison")
        validateComparisonSpec(normalized, true);
      created.set(token, { status: "insufficient", partial: normalized });
      return token;
    },
    stat(spec: Record<string, unknown>) {
      if (!isPlainObject(spec))
        throw new Error("A stat specification must be an object.");
      validateStatSpec(spec, false);
      return make("stat", spec as { id?: string; title?: string });
    },
    meter(spec: Record<string, unknown>) {
      if (!isPlainObject(spec))
        throw new Error("A meter specification must be an object.");
      const normalized = validateMeterSpec(spec, false);
      return make("meter", spec as { id?: string; title?: string }, {
        ratio: normalized.ratio,
      });
    },
    table(spec: Record<string, unknown>) {
      if (!isPlainObject(spec))
        throw new Error("A table specification must be an object.");
      validateTableSpec(spec, false);
      return make("table", spec as { id?: string; title?: string });
    },
    series(spec: Record<string, unknown>) {
      if (!isPlainObject(spec))
        throw new Error("A series specification must be an object.");
      const normalized = validateSeriesSpec(spec, false);
      return make("series", spec as { id?: string; title?: string }, {
        lines: normalized.lines,
      });
    },
    comparison(spec: Record<string, unknown>) {
      if (!isPlainObject(spec))
        throw new Error("A comparison specification must be an object.");
      validateComparisonSpec(spec, false);
      return make("comparison", spec as { id?: string; title?: string });
    },
  });

  const returned = Reflect.apply(project, undefined, [ctx]);
  if (
    typeof returned !== "object" ||
    returned === null ||
    !created.has(returned)
  ) {
    throw new Error(
      "A lens must return a single result from ctx.stat, ctx.meter, ctx.table, ctx.series, ctx.comparison, ctx.insufficient, or ctx.notApplicable.",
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
    for (const line of partialLines) {
      scalar({
        nodeId: line.nodeId,
        kind: "metric",
        key: line.metricKey,
        relative: false,
      });
    }
    return {
      ...base,
      status: "insufficient",
      stale,
      ...(partial === undefined ? {} : { partial }),
      inputs: [...inputs.values()],
    };
  }

  const block = outcome.block;
  if (block.kind === "series") {
    const lines = block.lines as Array<{
      nodeId: string | null;
      metricKey: string;
    }>;
    const visible: Array<{ nodeId: string; metricKey: string }> = [];
    for (const line of lines) {
      const { nodeId, metricKey } = line;
      if (nodeId === null) continue;
      visible.push({ ...line, nodeId });
      scalar({ nodeId, kind: "metric", key: metricKey, relative: false });
    }
    if (lines.length > 0 && visible.length === 0)
      return { ...base, status: "not_applicable" };
    block.lines = visible;
  }
  block.stale = stale;
  return {
    ...base,
    status: "available",
    block,
    inputs: [...inputs.values()],
  };
}

/** Holds only the compiled script. Its module and projection are recreated for each invocation. */
export function createLensRunner(javascript: string) {
  const execute = createRuleScript(javascript, runLens);
  const header = (at: number): LensHeader =>
    lensHeaderSchema.parse(execute({ at }));
  return {
    header,
    project(
      at: number,
      context: LensContext,
      read: (request: LensRead) => LensWireResult,
    ): LensCardOutcome {
      const input: Invocation = { at, context, unitKinds: semanticUnitKinds };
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

import {
  lensBlockOutcomeSchema,
  lensHeaderSchema,
  semanticUnitKinds,
  type AlertKind,
  type AlertScope,
  type AlertSeverity,
  type AttributeValue,
  type LensBlockKind,
  type LensBlockOutcome,
  type LensHeader,
  type LensInputEvidence,
  type LensInputWindow,
  type MetricReading,
  type NodeIndicator,
  type ProgrammaticReading,
  type Provenance,
  type ScopedAddress,
  type SemanticUnitKind,
  type ViewBlock,
} from "@enoki/core";

import type { AlertProbeSnapshot } from "./alert-runner.ts";
import {
  createRuleScript,
  ruleStepBudget,
  type RuleExecution,
} from "./rule-vm.ts";

export type LensAlertSnapshot = {
  readonly alertKey: string;
  readonly alertId: string;
  readonly kind: AlertKind;
  readonly scope: AlertScope;
  readonly title: string;
  readonly severity: AlertSeverity;
  readonly subjectNodeId?: string;
  readonly reading?: ProgrammaticReading;
  readonly activeSince: number;
};

export type LensNode = {
  id: string;
  title: string;
  onlineState: "up" | "asleep" | "offline" | "unmanaged";
  nodeIndicator?: NodeIndicator;
  alerts?: readonly LensAlertSnapshot[];
  addresses?: readonly ScopedAddress[];
};
export type LensRead = (
  | {
      nodeId: string;
      kind: "attr" | "metric" | "counter";
      key: string;
      window?: { windowSeconds: number } | { monthlyResetDayAttr: string };
    }
  | { nodeId: string; kind: "list"; key: string }
) & { relative: boolean };

export type LensContext = {
  path: string;
  /** The validated header captured when this lens was activated. */
  header: LensHeader;
  self: LensNode | undefined;
  nodes: readonly LensNode[];
  /** A null binding is a known node outside this surface after retirement. */
  refs: Record<string, string | null>;
  probes?: readonly AlertProbeSnapshot[];
  alerts?: readonly LensAlertSnapshot[];
};
type Invocation = {
  at: number;
  context?: LensContext;
  unitKinds?: readonly SemanticUnitKind[];
};
export type LensReading = {
  value: AttributeValue;
  observedAt: number;
  stale: boolean;
  provenance?: Provenance;
  window?: LensInputWindow;
};
type LensMetric = MetricReading & { stale: boolean; provenance?: Provenance };
type LensWireResult = LensReading | LensMetric[] | undefined;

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
  const project: unknown = Object.getOwnPropertyDescriptor(
    definition,
    "project",
  )?.value;
  if (
    typeof project !== "function" ||
    Object.prototype.toString.call(project) !== "[object Function]"
  ) {
    throw new Error("A lens must have a synchronous project(ctx) method.");
  }
  if (context === undefined) {
    const header: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(definition)) {
      if (key === "project") continue;
      const descriptor = Object.getOwnPropertyDescriptor(definition, key);
      if (
        typeof key !== "string" ||
        !["scope", "kind", "id", "title", "description"].includes(key) ||
        descriptor === undefined ||
        !("value" in descriptor)
      ) {
        throw new Error(`Unexpected or non-static lens field: ${String(key)}.`);
      }
      header[key] = descriptor.value;
    }
    if (
      (header.scope !== "node" && header.scope !== "global") ||
      typeof header.kind !== "string" ||
      !["stat", "meter", "table", "series", "comparison"].includes(
        header.kind,
      ) ||
      (header.id !== undefined &&
        (typeof header.id !== "string" || header.id.trim().length === 0))
    ) {
      throw new Error("Invalid lens header values.");
    }
    for (const field of ["title", "description"]) {
      const value = header[field];
      if (field === "description" && value === undefined) continue;
      if (
        typeof value !== "string" ||
        /[\r\n]/u.test(value) ||
        value.trim().length === 0
      ) {
        throw new Error(`Lens ${field} must be a non-blank single line.`);
      }
    }
    return header;
  }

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
            `Meter field "${key}" is not supported; use "unit" for numeric readings.`,
          );
        }
        throw new Error(`Unexpected ${label} field: ${key}.`);
      }
    }
  }
  function validateUnit(unit: unknown, label: string): void {
    if (!isPlainObject(unit)) {
      throw new Error(`Invalid UnitFormat in ${label}.`);
    }
    const kind = Object.getOwnPropertyDescriptor(unit, "kind")?.value;
    if (unitKinds.some((preset) => preset === kind)) {
      assertOwnKeys(unit, ["kind"], `${label} unit`);
      return;
    }
    if (kind !== "custom") {
      throw new Error(`Invalid UnitFormat kind in ${label}.`);
    }
    if ("suffix" in unit) {
      assertOwnKeys(unit, ["kind", "suffix"], `${label} unit`);
      if (typeof unit.suffix !== "string" || unit.suffix.trim().length === 0) {
        throw new Error(
          `UnitFormat suffix in ${label} must be a non-blank string.`,
        );
      }
      return;
    }
    if ("base" in unit || "units" in unit) {
      assertOwnKeys(unit, ["kind", "base", "units"], `${label} unit`);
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
      assertOwnKeys(unit, ["kind", "steps"], `${label} unit`);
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
    assertOwnKeys(spec, ["value", "unit"], "stat");
    const { value, unit } = spec;
    if (typeof value === "number" && Number.isFinite(value)) {
      if (unit !== undefined) validateUnit(unit, "stat");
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
  }
  function validateMeterSpec(
    spec: Record<string, unknown>,
    isPartial: boolean,
  ): Record<string, unknown> {
    assertOwnKeys(spec, ["current", "max", "unit"], "meter");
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
    assertOwnKeys(spec, ["columns", "rows"], "table");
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
        assertOwnKeys(col, ["key", "label", "unit"], "table column");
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
      [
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
    if (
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
      ["unit", "composition", "total", "fields", "items"],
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

  const { header, self, nodes, refs, path } = context;
  const { scope, kind: headerKind, title: headerTitle } = header;
  const selfNodeId = self?.id;
  const lensId = path.replace(/^lenses\//u, "").replace(/\.ts$/u, "");
  const blockId = JSON.stringify([path, self?.id ?? null, header.id ?? lensId]);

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
  function freezeReading(
    reading: ProgrammaticReading | undefined,
  ): ProgrammaticReading | undefined {
    if (reading === undefined) return undefined;
    if ("unit" in reading && reading.unit !== undefined) {
      const unit = reading.unit;
      if (unit.kind === "custom") {
        if ("base" in unit) {
          return Object.freeze({
            value: reading.value,
            unit: Object.freeze({
              kind: "custom",
              base: unit.base,
              units: Object.freeze([...unit.units]),
            }),
          }) as ProgrammaticReading;
        }
        if ("steps" in unit) {
          return Object.freeze({
            value: reading.value,
            unit: Object.freeze({
              kind: "custom",
              steps: Object.freeze(
                unit.steps.map((step) => Object.freeze([...step])),
              ),
            }),
          }) as ProgrammaticReading;
        }
        return Object.freeze({
          value: reading.value,
          unit: Object.freeze({ ...unit }),
        }) as ProgrammaticReading;
      }
      return Object.freeze({
        value: reading.value,
        unit: Object.freeze({ kind: unit.kind }),
      }) as ProgrammaticReading;
    }
    return Object.freeze({ value: reading.value }) as ProgrammaticReading;
  }
  function freezeAlertSnapshot(alert: LensAlertSnapshot) {
    const reading = freezeReading(alert.reading);
    return Object.freeze({
      alertKey: alert.alertKey,
      alertId: alert.alertId,
      kind: alert.kind,
      scope: alert.scope,
      title: alert.title,
      severity: alert.severity,
      ...(alert.subjectNodeId === undefined
        ? {}
        : { subjectNodeId: alert.subjectNodeId }),
      ...(reading === undefined ? {} : { reading }),
      activeSince: alert.activeSince,
    });
  }
  function freezeScopedAddress(entry: ScopedAddress) {
    return Object.freeze({
      address: entry.address,
      scope: entry.scope,
      scopeKey: entry.scopeKey,
      addressRole: entry.addressRole,
      claimAuthority: entry.claimAuthority,
    });
  }
  function freezeProbeSnapshot(snapshot: AlertProbeSnapshot) {
    const reading = freezeReading(snapshot.reading);
    return Object.freeze({
      id: snapshot.id,
      name: snapshot.name,
      sourceId: snapshot.sourceId,
      ...(snapshot.targetId === undefined
        ? {}
        : { targetId: snapshot.targetId }),
      ownerNodeId: snapshot.ownerNodeId,
      status: snapshot.status,
      state: snapshot.state,
      ...(reading === undefined ? {} : { reading }),
      consecutiveFailures: snapshot.consecutiveFailures,
      availability: snapshot.availability,
    });
  }
  const preInjectedProbes = Object.freeze(
    (context.probes ?? []).map((snapshot) => freezeProbeSnapshot(snapshot)),
  );
  const probesById = new Map(
    preInjectedProbes.map((snapshot) => [snapshot.id, snapshot]),
  );
  const preInjectedAlerts = Object.freeze(
    (context.alerts ?? []).map((alert) => freezeAlertSnapshot(alert)),
  );
  function reader(node: LensNode, relative: boolean) {
    const {
      id: nodeId,
      title,
      onlineState,
      nodeIndicator = "unmanaged",
    } = node;
    const nodeAlerts =
      node.alerts !== undefined
        ? Object.freeze(node.alerts.map((alert) => freezeAlertSnapshot(alert)))
        : Object.freeze(
            preInjectedAlerts.filter((alert) => alert.subjectNodeId === nodeId),
          );
    const nodeAddresses = Object.freeze(
      (node.addresses ?? []).map((entry) => freezeScopedAddress(entry)),
    );
    const attr = (key: string) =>
      scalar({ nodeId, kind: "attr", key, relative })?.value;
    return Object.freeze({
      id: nodeId,
      title,
      onlineState,
      nodeIndicator,
      alerts: () => nodeAlerts,
      addresses: () => nodeAddresses,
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
        const date =
          /^(\d{4}|[+-]\d{6})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?:(T(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?|24:00(?::00(?:\.0+)?)?))(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/u.exec(
            value,
          );
        if (date === null) return undefined;
        const [, year, month, day, time, offset] = date;
        const endOfMonth = new Date(0);
        endOfMonth.setUTCFullYear(Number(year), Number(month), 0);
        if (Number(day) > endOfMonth.getUTCDate()) return undefined;
        // Complete the ISO form so dates and times without offsets resolve to UTC.
        const withTime = time === undefined ? `${value}T00:00:00` : value;
        const timestamp = Date.parse(
          offset === undefined ? `${withTime}Z` : withTime,
        );
        return Number.isFinite(timestamp) ? timestamp : undefined;
      },
    });
  }
  function make(kind: LensBlockKind, fields: Record<string, unknown>) {
    if (kind !== headerKind)
      throw new Error(`Lens kind is ${headerKind}, not ${kind}.`);
    const token = Object.freeze(Object.create(null) as object);
    created.set(token, {
      status: "available",
      block: {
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
    nodeIndicator: "unmanaged",
    alerts: [],
    addresses: [],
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
    alerts: () => preInjectedAlerts,
    probe(id: string) {
      if (typeof id !== "string") {
        throw new Error("A probe id must be a string.");
      }
      return probesById.get(id);
    },
    probes: () => preInjectedProbes,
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
      let normalized: Record<string, unknown> | undefined;
      switch (headerKind) {
        case "stat":
          validateStatSpec(partial, true);
          break;
        case "meter":
          normalized = validateMeterSpec(partial, true);
          break;
        case "table":
          validateTableSpec(partial, true);
          break;
        case "series":
          normalized = validateSeriesSpec(partial, true);
          break;
        case "comparison":
          validateComparisonSpec(partial, true);
          break;
      }
      created.set(token, {
        status: "insufficient",
        partial: normalized ?? { ...partial },
      });
      return token;
    },
    stat(spec: Record<string, unknown>) {
      if (!isPlainObject(spec))
        throw new Error("A stat specification must be an object.");
      validateStatSpec(spec, false);
      return make("stat", spec);
    },
    meter(spec: Record<string, unknown>) {
      if (!isPlainObject(spec))
        throw new Error("A meter specification must be an object.");
      const normalized = validateMeterSpec(spec, false);
      return make("meter", normalized);
    },
    table(spec: Record<string, unknown>) {
      if (!isPlainObject(spec))
        throw new Error("A table specification must be an object.");
      validateTableSpec(spec, false);
      return make("table", spec);
    },
    series(spec: Record<string, unknown>) {
      if (!isPlainObject(spec))
        throw new Error("A series specification must be an object.");
      const normalized = validateSeriesSpec(spec, false);
      return make("series", normalized);
    },
    comparison(spec: Record<string, unknown>) {
      if (!isPlainObject(spec))
        throw new Error("A comparison specification must be an object.");
      validateComparisonSpec(spec, false);
      return make("comparison", spec);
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
        relative: selfNodeId !== undefined && line.nodeId === selfNodeId,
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
      scalar({
        nodeId,
        kind: "metric",
        key: metricKey,
        relative: selfNodeId !== undefined && nodeId === selfNodeId,
      });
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
    lensHeaderSchema.parse(unwrapExecution(execute({ at })));
  return {
    header,
    project(
      at: number,
      context: LensContext,
      read: (request: LensRead) => LensWireResult,
      options: { readonly wallClockLimitMs?: number } = {},
    ): RuleExecution<LensBlockOutcome> {
      const input: Invocation = { at, context, unitKinds: semanticUnitKinds };
      const execution = execute(
        {
          ...input,
          stepBudget: ruleStepBudget(context.nodes.length),
          ...(options.wallClockLimitMs === undefined
            ? {}
            : { wallClockLimitMs: options.wallClockLimitMs }),
        },
        (message) =>
          JSON.stringify(read(JSON.parse(message) as LensRead) ?? null),
      );
      if (!execution.ok) return execution;
      const validated = lensBlockOutcomeSchema.safeParse(execution.value);
      if (!validated.success)
        return {
          ok: false,
          error: new Error(
            `Invalid lens block: ${validated.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; ")}`,
          ),
          errorCode: "rule_failed",
          measurement: execution.measurement,
        };
      const outcome = validated.data;
      if (outcome.status === "available" && outcome.block.kind === "table") {
        try {
          validateTableShape(outcome.block.columns, outcome.block.rows);
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error : new Error(String(error)),
            errorCode: "rule_failed",
            measurement: execution.measurement,
          };
        }
      } else if (
        outcome.status === "insufficient" &&
        outcome.partial?.columns !== undefined &&
        outcome.partial?.rows !== undefined
      ) {
        try {
          validateTableShape(outcome.partial.columns, outcome.partial.rows);
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error : new Error(String(error)),
            errorCode: "rule_failed",
            measurement: execution.measurement,
          };
        }
      }
      return { ok: true, value: outcome, measurement: execution.measurement };
    },
  };
}

function unwrapExecution(execution: RuleExecution<unknown>): unknown {
  if (!execution.ok) throw execution.error;
  return execution.value;
}

export type { ViewBlock };

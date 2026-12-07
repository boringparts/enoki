import {
  probeHeaderSchema,
  probeVerdictSchema,
  semanticUnitKinds,
  type AttributeValue,
  type ProbeHeader,
  type ProbeVerdict,
  type SemanticUnitKind,
} from "@enoki/core";

import {
  createRuleScript,
  ruleStepBudget,
  type RuleExecution,
} from "./rule-vm.ts";

export type ProbeNode = {
  id: string;
  title: string;
  onlineState: "up" | "asleep" | "offline" | "unmanaged";
};

export type ProbeRead = {
  nodeId: string;
  kind: "attr" | "metric" | "counter" | "fresh" | "health";
  key: string;
  window?: { windowSeconds: number } | { monthlyResetDayAttr: string };
  ttlSeconds?: number;
};

export type ProbeReading = {
  value: AttributeValue;
  observedAt: number;
  stale: boolean;
};

export type ProbeInvocation = {
  at: number;
  self: ProbeNode;
  target: ProbeNode | null;
  nodes: Record<string, ProbeNode>;
  allNodes: readonly ProbeNode[];
  ttlSeconds?: number;
};

export type ProbeEvaluationOptions = {
  /** Deterministic sandbox step ceiling. Defaults to `ruleStepBudget(allNodes.length)`. */
  readonly stepBudget?: number;
  /** Optional outer wall-clock safety limit override in milliseconds. */
  readonly wallClockLimitMs?: number;
};

type InternalInvocation = {
  at: number;
  context?: Omit<ProbeInvocation, "at">;
  unitKinds?: readonly SemanticUnitKind[];
};

function probeProgram(
  program: (exports: Record<string, unknown>) => void,
  { at, context, unitKinds = [] }: InternalInvocation,
  read: (request: string) => string,
): unknown {
  const exports = Object.create(null) as Record<string, unknown>;
  program(exports);
  const definition = exports.default;
  if (
    typeof definition !== "object" ||
    definition === null ||
    Object.getPrototypeOf(definition) !== Object.prototype
  ) {
    throw new Error("A probe must default-export a definition object.");
  }
  for (const key of Reflect.ownKeys(definition)) {
    if (
      typeof key !== "string" ||
      !["name", "source", "target", "ttlSeconds", "evaluate"].includes(key) ||
      !("value" in (Object.getOwnPropertyDescriptor(definition, key) ?? {}))
    ) {
      throw new Error(`Unexpected or non-static probe field: ${String(key)}.`);
    }
  }
  const { evaluate, ...header } = definition as Record<string, unknown>;
  if (
    typeof evaluate !== "function" ||
    Object.prototype.toString.call(evaluate) !== "[object Function]"
  ) {
    throw new Error("A probe must have a synchronous evaluate(ctx) method.");
  }
  if (header.target !== undefined) {
    const target = header.target;
    if (
      target === null ||
      typeof target !== "object" ||
      Object.getPrototypeOf(target) !== Object.prototype ||
      Reflect.ownKeys(target).some(
        (key) =>
          typeof key !== "string" ||
          !["address", "scope", "node"].includes(key) ||
          typeof Object.getOwnPropertyDescriptor(target, key)?.value !==
            "string",
      )
    ) {
      throw new Error(
        "A probe target must contain a node or a scoped address.",
      );
    }
  }
  if (
    ["name", "source"].some(
      (key) =>
        typeof header[key] !== "string" ||
        (header[key] as string).trim().length === 0,
    ) ||
    /[\r\n]/u.test(header.name as string) ||
    (header.ttlSeconds !== undefined &&
      (typeof header.ttlSeconds !== "number" ||
        !Number.isSafeInteger(header.ttlSeconds) ||
        header.ttlSeconds <= 0))
  ) {
    throw new Error("Invalid probe header values.");
  }
  if (context === undefined) return header;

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
  function normalizeReading(reading: unknown): Record<string, unknown> {
    if (!isPlainObject(reading)) {
      throw new Error("A probe reading must be an object.");
    }
    const value = Object.getOwnPropertyDescriptor(reading, "value")?.value;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new Error("A numeric probe reading must be finite.");
      }
      assertOwnKeys(reading, ["value", "unit"], "probe reading");
      const unit = Object.getOwnPropertyDescriptor(reading, "unit")?.value;
      if (unit !== undefined) {
        validateUnit(unit, "probe reading");
        return { value, unit };
      }
      return { value };
    }
    assertOwnKeys(reading, ["value"], "probe reading");
    if (typeof value === "boolean") {
      return { value };
    }
    if (
      typeof value === "string" &&
      !/[\r\n]/u.test(value) &&
      value.trim().length > 0
    ) {
      return { value: value.trim() };
    }
    throw new Error(
      "A probe reading requires a finite number, boolean, or non-blank single-line string.",
    );
  }

  const stop = Object.freeze({});
  let missing = false;
  function active(): void {
    if (missing) throw stop;
  }
  function requestReading(
    node: ProbeNode,
    kind: ProbeRead["kind"],
    key: string,
    window?: ProbeRead["window"],
    ttlSeconds?: number,
  ): ProbeReading | undefined {
    active();
    if (typeof key !== "string") {
      throw new Error("A data key must be a string.");
    }
    const result = JSON.parse(
      read(JSON.stringify({ nodeId: node.id, kind, key, window, ttlSeconds })),
    ) as { reading?: ProbeReading; error?: string };
    if (result.error !== undefined) throw new Error(result.error);
    return result.reading;
  }
  function readValue(
    node: ProbeNode,
    kind: ProbeRead["kind"],
    key: string,
    window?: ProbeRead["window"],
  ): ProbeReading {
    const reading = requestReading(node, kind, key, window);
    if (reading === undefined || reading.stale) {
      missing = true;
      throw stop;
    }
    return reading;
  }

  function reader(node: ProbeNode) {
    const attr = (key: string) => readValue(node, "attr", key).value;
    function timestamp(key: string): number | undefined {
      const value = attr(key);
      if (typeof value === "number") {
        return Number.isFinite(value) ? value : undefined;
      }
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
      const withTime = time === undefined ? `${value}T00:00:00` : value;
      const parsed = Date.parse(
        offset === undefined ? `${withTime}Z` : withTime,
      );
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    function requireDate(key: string): number {
      const parsed = timestamp(key);
      if (parsed === undefined) {
        throw new Error(`Attribute ${key} is not a valid date.`);
      }
      return parsed;
    }
    return Object.freeze({
      id: node.id,
      title: node.title,
      get onlineState() {
        return readValue(node, "health", "").value;
      },
      attr,
      metric: (key: string) => readValue(node, "metric", key).value,
      counterDelta(
        keys: string | string[],
        window: NonNullable<ProbeRead["window"]>,
      ) {
        active();
        if (window === null || typeof window !== "object") {
          throw new Error("A counter window is required.");
        }
        let specification: ProbeRead["window"];
        if (
          "monthlyResetDayAttr" in window &&
          typeof window.monthlyResetDayAttr === "string"
        ) {
          specification = { monthlyResetDayAttr: window.monthlyResetDayAttr };
        } else if (
          "windowSeconds" in window &&
          typeof window.windowSeconds === "number" &&
          Number.isFinite(window.windowSeconds)
        ) {
          specification = { windowSeconds: window.windowSeconds };
        } else {
          throw new Error("Invalid counter window.");
        }
        const list = typeof keys === "string" ? [keys] : keys;
        if (!Array.isArray(list) || list.length === 0) {
          throw new Error("At least one counter key is required.");
        }
        if ("monthlyResetDayAttr" in specification) {
          attr(specification.monthlyResetDayAttr);
        }
        let sum = 0;
        for (const key of new Set(list)) {
          sum += Number(readValue(node, "counter", key, specification).value);
        }
        if (!Number.isFinite(sum)) {
          throw new Error("Counter total is not finite.");
        }
        return sum;
      },
      timestamp,
      untilDays: (key: string) => (requireDate(key) - at) / 86_400_000,
      sinceSeconds: (key: string) => (at - requireDate(key)) / 1000,
      isFresh(key: string, customTtlSeconds?: number) {
        if (
          customTtlSeconds !== undefined &&
          (typeof customTtlSeconds !== "number" ||
            !Number.isFinite(customTtlSeconds) ||
            customTtlSeconds < 0)
        ) {
          throw new Error("Invalid custom TTL.");
        }
        const reading = requestReading(
          node,
          "fresh",
          key,
          undefined,
          customTtlSeconds,
        );
        return reading !== undefined && !reading.stale;
      },
    });
  }

  function makeVerdict(state: "up" | "down", reading?: unknown): ProbeVerdict {
    active();
    if (reading === undefined) return Object.freeze({ state });
    return Object.freeze({
      state,
      reading: normalizeReading(reading) as ProbeVerdict extends {
        reading?: infer R;
      }
        ? NonNullable<R>
        : never,
    });
  }

  const units = Object.freeze({
    ...Object.fromEntries(
      unitKinds.map((kind) => [kind, Object.freeze({ kind })]),
    ),
    custom(spec: unknown) {
      if (!isPlainObject(spec)) {
        throw new Error("A custom unit requires a specification object.");
      }
      assertOwnKeys(spec, ["suffix", "base", "units", "steps"], "custom unit");
      const unit: Record<string, unknown> = { ...spec, kind: "custom" };
      validateUnit(unit, "custom unit");
      if (typeof unit.suffix === "string") unit.suffix = unit.suffix.trim();
      if (Array.isArray(unit.units)) {
        unit.units = Object.freeze([...unit.units]);
      }
      if (Array.isArray(unit.steps)) {
        unit.steps = Object.freeze(
          unit.steps.map((step: unknown[]) => Object.freeze([...step])),
        );
      }
      return Object.freeze(unit);
    },
  });

  const sourceReader = reader(context.self);
  const ctx = Object.freeze({
    at: new Date(at).toISOString(),
    self: sourceReader,
    source: sourceReader,
    target: context.target === null ? null : reader(context.target),
    units,
    node(ref: string) {
      active();
      if (typeof ref !== "string" || !Object.hasOwn(context.nodes, ref)) {
        throw new Error(`Unknown or ambiguous node reference: ${String(ref)}.`);
      }
      return reader(context.nodes[ref]!);
    },
    nodes: () => {
      active();
      return context.allNodes.map((node) => reader(node));
    },
    up: (reading?: unknown) => makeVerdict("up", reading),
    down: (reading?: unknown) => makeVerdict("down", reading),
    unknown(unexpected?: unknown) {
      active();
      if (unexpected !== undefined) {
        throw new Error(
          "Probe unknown verdict does not accept a reading or detail.",
        );
      }
      return Object.freeze({ state: "unknown" as const });
    },
  });

  const result: unknown = Reflect.apply(evaluate, undefined, [ctx]);
  active();
  if (!isPlainObject(result)) {
    throw new Error(
      "Return a ProbeVerdict ({ state: 'up' | 'down' | 'unknown', reading? }) from evaluate(ctx).",
    );
  }
  const state = Object.getOwnPropertyDescriptor(result, "state")?.value;
  if (state === "unknown") {
    assertOwnKeys(result, ["state"], "probe verdict");
    return Object.freeze({ state: "unknown" as const });
  }
  if (state === "up" || state === "down") {
    assertOwnKeys(result, ["state", "reading"], "probe verdict");
    const reading = Object.getOwnPropertyDescriptor(result, "reading")?.value;
    return makeVerdict(state, reading);
  }
  throw new Error(
    `Invalid probe verdict state: ${String(state)}. Expected "up", "down", or "unknown".`,
  );
}

/**
 * Creates a deterministic probe runner for the JavaScript emitted by the
 * workspace compiler, reusing the shared pre-frozen V8 context and step budget.
 */
export function createProbeRunner(javascript: string) {
  const run = createRuleScript(javascript, probeProgram);
  return {
    header(at: number): ProbeHeader {
      const execution = run({ at });
      if (!execution.ok) throw execution.error;
      return probeHeaderSchema.parse(execution.value);
    },
    evaluate(
      { at, ...context }: ProbeInvocation,
      lookup: (request: ProbeRead) => ProbeReading | undefined,
      options: ProbeEvaluationOptions = {},
    ): RuleExecution<ProbeVerdict> {
      let unavailable = false;
      let lookupError: Error | undefined;
      const invocation: InternalInvocation = {
        at,
        context,
        unitKinds: semanticUnitKinds,
      };
      const execution = run(
        {
          ...invocation,
          stepBudget:
            options.stepBudget ?? ruleStepBudget(context.allNodes.length),
          ...(options.wallClockLimitMs === undefined
            ? {}
            : { wallClockLimitMs: options.wallClockLimitMs }),
        },
        (wire) => {
          const request = JSON.parse(wire) as ProbeRead;
          try {
            const reading = lookup(request);
            if (
              request.kind !== "fresh" &&
              (reading === undefined || reading.stale)
            ) {
              unavailable = true;
            }
            return JSON.stringify({ reading });
          } catch (error) {
            lookupError =
              error instanceof Error
                ? error
                : new Error("Could not read observed data.");
            return JSON.stringify({ error: lookupError.message });
          }
        },
      );
      if (lookupError !== undefined) {
        return {
          ok: false,
          error: lookupError,
          errorCode: "rule_failed",
          measurement: execution.measurement,
        };
      }
      if (!execution.ok) {
        if (unavailable) {
          return {
            ok: true,
            value: { state: "unknown" },
            measurement: execution.measurement,
          };
        }
        return execution;
      }
      const verdict = probeVerdictSchema.safeParse(execution.value);
      if (!verdict.success) {
        return {
          ok: false,
          error: new Error(
            `Invalid probe verdict: ${verdict.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; ")}`,
          ),
          errorCode: "rule_failed",
          measurement: execution.measurement,
        };
      }
      return {
        ok: true,
        value: verdict.data,
        measurement: execution.measurement,
      };
    },
  };
}

import {
  alertHeaderSchema,
  alertVerdictSchema,
  semanticUnitKinds,
  type AlertHeader,
  type AlertVerdict,
  type AttributeValue,
  type ProgrammaticReading,
  type SemanticUnitKind,
} from "@enoki/core";

import {
  createRuleScript,
  ruleStepBudget,
  ruleWallClockLimitMs,
  type RuleExecution,
} from "./rule-vm.ts";

export type AlertNode = {
  id: string;
  title: string;
  onlineState: "up" | "asleep" | "offline" | "unmanaged";
};

export type AlertProbeSnapshot = {
  readonly id: string;
  readonly name: string;
  readonly sourceId: string;
  readonly targetId?: string;
  readonly ownerNodeId: string;
  readonly status: "evaluated" | "failed" | "insufficient";
  readonly state: "up" | "down" | "unknown";
  readonly reading?: ProgrammaticReading;
  readonly consecutiveFailures: number;
  readonly availability: number | null;
};

export type AlertRead = {
  nodeId: string;
  kind: "attr" | "metric" | "counter" | "fresh" | "health";
  key: string;
  window?: { windowSeconds: number } | { monthlyResetDayAttr: string };
  ttlSeconds?: number;
};

export type AlertReading = {
  value: AttributeValue;
  observedAt: number;
  stale: boolean;
};

export type AlertInvocation = {
  at: number;
  self: AlertNode;
  nodes: Record<string, AlertNode>;
  allNodes: readonly AlertNode[];
  probes?: readonly AlertProbeSnapshot[];
  ttlSeconds?: number;
};

export type AlertEvaluationOptions = {
  /** Deterministic sandbox step ceiling. Defaults to `ruleStepBudget(allNodes.length)`. */
  readonly stepBudget?: number;
  /** Optional outer wall-clock safety limit override in milliseconds. */
  readonly wallClockLimitMs?: number;
  /** Loads one probe by ID, or all probes for a wildcard read, in the invocation's frame. */
  readonly readProbes?: (id?: string) => readonly AlertProbeSnapshot[];
  /** Optional callback recording which probe IDs or wildcard `probes()` were accessed during evaluation. */
  readonly onProbeReads?: (reads: {
    readonly probeIds: readonly string[];
    readonly allProbes: boolean;
  }) => void;
};

type InternalInvocation = {
  at: number;
  context?: Omit<AlertInvocation, "at">;
  unitKinds?: readonly SemanticUnitKind[];
};

function alertProgram(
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
    throw new Error("An alert must default-export a definition object.");
  }
  for (const key of Reflect.ownKeys(definition)) {
    if (
      typeof key !== "string" ||
      ![
        "scope",
        "title",
        "description",
        "debounce",
        "ttlSeconds",
        "subject",
        "evaluate",
      ].includes(key) ||
      !("value" in (Object.getOwnPropertyDescriptor(definition, key) ?? {}))
    ) {
      throw new Error(`Unexpected or non-static alert field: ${String(key)}.`);
    }
  }
  const { evaluate, ...header } = definition as Record<string, unknown>;
  if (
    typeof evaluate !== "function" ||
    Object.prototype.toString.call(evaluate) !== "[object Function]"
  ) {
    throw new Error("An alert must have a synchronous evaluate(ctx) method.");
  }
  if (header.scope !== "node" && header.scope !== "global") {
    throw new Error('Alert scope must be "node" or "global".');
  }
  if (
    typeof header.title !== "string" ||
    header.title.trim().length === 0 ||
    /[\r\n]/u.test(header.title)
  ) {
    throw new Error("Alert title must be a non-blank single line.");
  }
  if (
    header.description !== undefined &&
    (typeof header.description !== "string" ||
      header.description.trim().length === 0 ||
      /[\r\n]/u.test(header.description))
  ) {
    throw new Error("Alert description must be a non-blank single line.");
  }
  if (
    header.debounce !== undefined &&
    (typeof header.debounce !== "number" ||
      !Number.isSafeInteger(header.debounce) ||
      header.debounce <= 0)
  ) {
    throw new Error("Alert debounce must be a positive integer.");
  }
  if (
    header.ttlSeconds !== undefined &&
    (typeof header.ttlSeconds !== "number" ||
      !Number.isSafeInteger(header.ttlSeconds) ||
      header.ttlSeconds <= 0)
  ) {
    throw new Error("Alert ttlSeconds must be a positive integer.");
  }
  if (header.subject !== undefined) {
    if (header.scope === "node") {
      throw new Error('Node-scoped alerts cannot define a static "subject".');
    }
    if (typeof header.subject !== "string" || header.subject.trim() === "") {
      throw new Error("Alert subject must be a non-empty node reference.");
    }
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
      throw new Error("An alert reading must be an object.");
    }
    const value = Object.getOwnPropertyDescriptor(reading, "value")?.value;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new Error("A numeric alert reading must be finite.");
      }
      assertOwnKeys(reading, ["value", "unit"], "alert reading");
      const unit = Object.getOwnPropertyDescriptor(reading, "unit")?.value;
      if (unit !== undefined) {
        validateUnit(unit, "alert reading");
        return { value, unit };
      }
      return { value };
    }
    assertOwnKeys(reading, ["value"], "alert reading");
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
      "An alert reading requires a finite number, boolean, or non-blank single-line string.",
    );
  }

  const stop = Object.freeze({});
  let missing = false;
  function active(): void {
    if (missing) throw stop;
  }
  function requestReading(
    node: AlertNode,
    kind: AlertRead["kind"],
    key: string,
    window?: AlertRead["window"],
    ttlSeconds?: number,
  ): AlertReading | undefined {
    active();
    if (typeof key !== "string") {
      throw new Error("A data key must be a string.");
    }
    if (node.id === "") {
      missing = true;
      throw stop;
    }
    const result = JSON.parse(
      read(JSON.stringify({ nodeId: node.id, kind, key, window, ttlSeconds })),
    ) as { reading?: AlertReading; error?: string };
    if (result.error !== undefined) throw new Error(result.error);
    return result.reading;
  }
  function readValue(
    node: AlertNode,
    kind: AlertRead["kind"],
    key: string,
    window?: AlertRead["window"],
  ): AlertReading {
    const reading = requestReading(node, kind, key, window);
    if (reading === undefined || reading.stale) {
      missing = true;
      throw stop;
    }
    return reading;
  }

  function reader(node: AlertNode) {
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
        window: NonNullable<AlertRead["window"]>,
      ) {
        active();
        if (window === null || typeof window !== "object") {
          throw new Error("A counter window is required.");
        }
        let specification: AlertRead["window"];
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
        if (node.id === "") return false;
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

  function cloneFrozenReading(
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

  function freezeProbeSnapshot(snapshot: AlertProbeSnapshot) {
    const reading = cloneFrozenReading(snapshot.reading);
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

  const probesById = new Map<string, AlertProbeSnapshot | undefined>();
  let allProbes: readonly AlertProbeSnapshot[] | undefined;
  function loadProbes(id?: string) {
    const result = JSON.parse(read(JSON.stringify({ kind: "probes", id }))) as {
      probes?: readonly AlertProbeSnapshot[];
      error?: string;
      pending?: true;
    };
    if (result.error !== undefined) throw new Error(result.error);
    if (result.pending) {
      missing = true;
      throw stop;
    }
    return (result.probes ?? []).map((probe) => {
      let frozen = probesById.get(probe.id);
      if (frozen === undefined) {
        frozen = freezeProbeSnapshot(probe);
        probesById.set(probe.id, frozen);
      }
      return frozen;
    });
  }

  const readProbeIds = new Set<string>();
  let readAllProbes = false;

  function makeSeverityVerdict(
    state: "warning" | "critical",
    reading?: unknown,
  ): AlertVerdict {
    active();
    if (reading === undefined) return Object.freeze({ state });
    return Object.freeze({
      state,
      reading: normalizeReading(reading) as AlertVerdict extends {
        reading?: infer R;
      }
        ? NonNullable<R>
        : never,
    });
  }

  function makeSimpleVerdict(
    state: "ok" | "not_applicable" | "unknown",
    unexpected?: unknown,
  ): AlertVerdict {
    active();
    if (unexpected !== undefined) {
      throw new Error(
        `Alert "${state}" verdict does not accept a reading or extra argument.`,
      );
    }
    return Object.freeze({ state });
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

  const ctx = Object.freeze({
    at: new Date(at).toISOString(),
    self: reader(context.self),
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
    probe(id: string) {
      active();
      if (typeof id !== "string") {
        throw new Error("A probe id must be a string.");
      }
      readProbeIds.add(id);
      if (!probesById.has(id) && allProbes === undefined) {
        const [snapshot] = loadProbes(id);
        probesById.set(id, snapshot);
      }
      const snapshot = probesById.get(id);
      if (snapshot === undefined) {
        missing = true;
        throw stop;
      }
      return snapshot;
    },
    probes: () => {
      active();
      readAllProbes = true;
      return (allProbes ??= Object.freeze(loadProbes()));
    },
    ok: (unexpected?: unknown) => makeSimpleVerdict("ok", unexpected),
    notApplicable: (unexpected?: unknown) =>
      makeSimpleVerdict("not_applicable", unexpected),
    unknown: (unexpected?: unknown) => makeSimpleVerdict("unknown", unexpected),
    warning: (reading?: unknown) => makeSeverityVerdict("warning", reading),
    critical: (reading?: unknown) => makeSeverityVerdict("critical", reading),
  });

  const finish = (verdict: AlertVerdict) =>
    Object.freeze({
      verdict,
      probeIds: Object.freeze([...readProbeIds]),
      allProbes: readAllProbes,
    });

  let result: unknown;
  try {
    result = Reflect.apply(evaluate, undefined, [ctx]);
    active();
  } catch (error) {
    if (error === stop) {
      return finish(Object.freeze({ state: "unknown" as const }));
    }
    throw error;
  }
  if (!isPlainObject(result)) {
    throw new Error(
      "Return an AlertVerdict ({ state: 'not_applicable' | 'ok' | 'warning' | 'critical' | 'unknown', reading? }) from evaluate(ctx).",
    );
  }
  const state = Object.getOwnPropertyDescriptor(result, "state")?.value;
  if (state === "ok" || state === "not_applicable" || state === "unknown") {
    assertOwnKeys(result, ["state"], "alert verdict");
    return finish(Object.freeze({ state }));
  }
  if (state === "warning" || state === "critical") {
    assertOwnKeys(result, ["state", "reading"], "alert verdict");
    const reading = Object.getOwnPropertyDescriptor(result, "reading")?.value;
    return finish(makeSeverityVerdict(state, reading));
  }
  throw new Error(
    `Invalid alert verdict state: ${String(state)}. Expected "not_applicable", "ok", "warning", "critical", or "unknown".`,
  );
}

/**
 * Creates a deterministic alert runner for compiled `alerts/*.ts` scripts, reusing the shared
 * pre-frozen V8 context, linear step budget, and host-injected probe snapshots.
 */
export function createAlertRunner(javascript: string) {
  const run = createRuleScript(javascript, alertProgram);
  return {
    header(at: number): AlertHeader {
      const execution = run({ at });
      if (!execution.ok) throw execution.error;
      return alertHeaderSchema.parse(execution.value);
    },
    evaluate(
      { at, probes, ...context }: AlertInvocation,
      lookup: (request: AlertRead) => AlertReading | undefined,
      options: AlertEvaluationOptions = {},
    ): RuleExecution<AlertVerdict> {
      let lookupError: Error | undefined;
      const invocation: InternalInvocation = {
        at,
        context,
        unitKinds: semanticUnitKinds,
      };
      const stepBudget =
        options.stepBudget ?? ruleStepBudget(context.allNodes.length);
      const wallClockLimitMs = options.wallClockLimitMs ?? ruleWallClockLimitMs;
      const startedAt = performance.now();
      const replies = new Map<string, string>();
      const pending: {
        probe?: { wire: string; load: () => readonly AlertProbeSnapshot[] };
      } = {};
      const pendingProbeRead = () => pending.probe;
      let steps = 0;
      let remainingMs = wallClockLimitMs;
      let execution: RuleExecution<unknown>;
      const read = (wire: string) => {
        const cached = replies.get(wire);
        if (cached !== undefined) return cached;
        const request = JSON.parse(wire) as
          | AlertRead
          | { kind: "probes"; id?: string };
        try {
          const readProbes = options.readProbes;
          if (request.kind === "probes" && readProbes !== undefined) {
            pending.probe = { wire, load: () => readProbes(request.id) };
            return JSON.stringify({ pending: true });
          }
          const reply =
            request.kind === "probes"
              ? JSON.stringify({
                  probes: (probes ?? []).filter(
                    (probe) =>
                      request.id === undefined || request.id === probe.id,
                  ),
                })
              : JSON.stringify({ reading: lookup(request) });
          replies.set(wire, reply);
          return reply;
        } catch (error) {
          lookupError =
            error instanceof Error
              ? error
              : new Error("Could not read observed data.");
          return JSON.stringify({ error: lookupError.message });
        }
      };
      while (true) {
        delete pending.probe;
        execution = run(
          {
            ...invocation,
            stepBudget: stepBudget - steps,
            wallClockLimitMs: remainingMs,
          },
          read,
          (pureJsMs) => {
            remainingMs -= pureJsMs;
          },
        );
        steps += execution.measurement.steps;
        const probeRead = pendingProbeRead();
        if (
          !execution.ok ||
          lookupError !== undefined ||
          probeRead === undefined
        )
          break;
        if (steps >= stepBudget || remainingMs <= 0) {
          execution = {
            ok: false,
            error: new Error(
              "Alert exceeded its evaluation budget while resolving probes.",
            ),
            errorCode:
              steps >= stepBudget
                ? "step_budget_exceeded"
                : "wall_clock_exceeded",
            measurement: execution.measurement,
          };
          break;
        }
        // Resolve the probe after the alert sandbox has exited. Re-execution
        // uses the same frame and memoized replies for earlier reads.
        try {
          replies.set(
            probeRead.wire,
            JSON.stringify({ probes: probeRead.load() }),
          );
        } catch (error) {
          lookupError =
            error instanceof Error
              ? error
              : new Error("Could not read probe data.");
          break;
        }
      }
      const measurement = {
        steps,
        stepBudget,
        durationMs: performance.now() - startedAt,
      };
      if (lookupError !== undefined) {
        return {
          ok: false,
          error: lookupError,
          errorCode: "rule_failed",
          measurement,
        };
      }
      if (!execution.ok) {
        return { ...execution, measurement };
      }
      const outcome = execution.value as {
        verdict?: unknown;
        probeIds?: readonly string[];
        allProbes?: boolean;
      };
      options.onProbeReads?.({
        probeIds: Array.isArray(outcome?.probeIds) ? outcome.probeIds : [],
        allProbes: outcome?.allProbes === true,
      });
      const verdict = alertVerdictSchema.safeParse(outcome?.verdict);
      if (!verdict.success) {
        return {
          ok: false,
          error: new Error(
            `Invalid alert verdict: ${verdict.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; ")}`,
          ),
          errorCode: "rule_failed",
          measurement,
        };
      }
      return {
        ok: true,
        value: verdict.data,
        measurement,
      };
    },
  };
}

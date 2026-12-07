import {
  checkHeaderSchema,
  checkVerdictSchema,
  type AttributeValue,
  type CheckHeader,
  type CheckVerdict,
} from "@enoki/core";

import { createRuleScript, type RuleExecution } from "./rule-vm.ts";

export type CheckNode = {
  id: string;
  onlineState: "up" | "asleep" | "offline" | "unmanaged";
};

export type CheckRead = {
  nodeId: string;
  kind: "attr" | "metric" | "counter" | "fresh" | "health";
  key: string;
  window?: { windowSeconds: number } | { monthlyResetDayAttr: string };
};

export type CheckReading = {
  value: AttributeValue;
  observedAt: number;
};

type Invocation = {
  at: number;
  context?: {
    self: CheckNode;
    target: CheckNode | null;
    nodes: Record<string, CheckNode>;
    ttlSeconds: number;
  };
};

function checkProgram(
  program: (exports: Record<string, unknown>) => void,
  { at, context }: Invocation,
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
    throw new Error("A check must default-export a definition object.");
  }
  for (const key of Reflect.ownKeys(definition)) {
    if (
      typeof key !== "string" ||
      ![
        "name",
        "source",
        "target",
        "ttlSeconds",
        "debounce",
        "evaluate",
      ].includes(key) ||
      !("value" in (Object.getOwnPropertyDescriptor(definition, key) ?? {}))
    ) {
      throw new Error(`Unexpected or non-static check field: ${String(key)}.`);
    }
  }
  const { evaluate, ...header } = definition as Record<string, unknown>;
  if (
    typeof evaluate !== "function" ||
    Object.prototype.toString.call(evaluate) !== "[object Function]"
  ) {
    throw new Error("A check must have a synchronous evaluate(ctx) method.");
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
        "A check target must contain a node or a scoped address.",
      );
    }
  }
  if (
    ["name", "source"].some((key) => typeof header[key] !== "string") ||
    typeof header.ttlSeconds !== "number" ||
    !Number.isFinite(header.ttlSeconds) ||
    (header.debounce !== undefined && !Number.isSafeInteger(header.debounce))
  ) {
    throw new Error("Invalid check header values.");
  }
  if (context === undefined) return header;
  const { ttlSeconds } = context;

  const constructors = new WeakSet<object>();
  const stop = Object.freeze({});
  let missing = false;
  function active(): void {
    if (missing) throw stop;
  }
  function readValue(
    node: CheckNode,
    kind: CheckRead["kind"],
    key: string,
    window?: CheckRead["window"],
  ): CheckReading {
    active();
    if (typeof key !== "string")
      throw new Error("A data key must be a string.");
    const result = JSON.parse(
      read(JSON.stringify({ nodeId: node.id, kind, key, window })),
    ) as { reading?: CheckReading; error?: string };
    if (result.error !== undefined) throw new Error(result.error);
    const reading = result.reading;
    if (reading === undefined || at - reading.observedAt > ttlSeconds * 1000) {
      missing = true;
      throw stop;
    }
    return reading;
  }

  function reader(node: CheckNode) {
    const attr = (key: string) => readValue(node, "attr", key).value;
    function date(key: string): number {
      const value = attr(key);
      const parsed = typeof value === "string" ? Date.parse(value) : NaN;
      if (!Number.isFinite(parsed))
        throw new Error(`Attribute ${key} is not a valid date.`);
      return parsed;
    }
    return Object.freeze({
      id: node.id,
      get onlineState() {
        return readValue(node, "health", "").value;
      },
      attr,
      metric: (key: string) => readValue(node, "metric", key).value,
      counterDelta(
        keys: string | string[],
        window: NonNullable<CheckRead["window"]>,
      ) {
        active();
        if (window === null || typeof window !== "object")
          throw new Error("A counter window is required.");
        let specification: CheckRead["window"];
        if (
          "monthlyResetDayAttr" in window &&
          typeof window.monthlyResetDayAttr === "string"
        )
          specification = { monthlyResetDayAttr: window.monthlyResetDayAttr };
        else if (
          "windowSeconds" in window &&
          typeof window.windowSeconds === "number" &&
          Number.isFinite(window.windowSeconds)
        )
          specification = { windowSeconds: window.windowSeconds };
        else throw new Error("Invalid counter window.");
        const list = typeof keys === "string" ? [keys] : keys;
        if (!Array.isArray(list) || list.length === 0)
          throw new Error("At least one counter key is required.");
        if ("monthlyResetDayAttr" in specification)
          attr(specification.monthlyResetDayAttr);
        let sum = 0;
        for (const key of new Set(list))
          sum += Number(readValue(node, "counter", key, specification).value);
        if (!Number.isFinite(sum))
          throw new Error("Counter total is not finite.");
        return sum;
      },
      untilDays: (key: string) => (date(key) - at) / 86_400_000,
      sinceSeconds: (key: string) => (at - date(key)) / 1000,
      isFresh(key: string, customTtlSeconds = ttlSeconds) {
        if (
          typeof customTtlSeconds !== "number" ||
          !Number.isFinite(customTtlSeconds) ||
          customTtlSeconds < 0
        )
          throw new Error("Invalid custom TTL.");
        return (
          at - readValue(node, "fresh", key).observedAt <=
          customTtlSeconds * 1000
        );
      },
    });
  }

  function verdict(state: CheckVerdict["state"], detail: string): CheckVerdict {
    active();
    if (typeof detail !== "string")
      throw new Error("Check detail must be a string.");
    const result = Object.freeze({ state, detail });
    constructors.add(result);
    return result;
  }
  const ctx = Object.freeze({
    at: new Date(at).toISOString(),
    self: reader(context.self),
    target: context.target === null ? null : reader(context.target),
    node(ref: string) {
      active();
      if (typeof ref !== "string" || !Object.hasOwn(context.nodes, ref)) {
        throw new Error(`Unknown or ambiguous node reference: ${String(ref)}.`);
      }
      return reader(context.nodes[ref]!);
    },
    up: (detail = "") => verdict("up", detail),
    degraded: (detail: string) => verdict("degraded", detail),
    down: (detail: string) => verdict("down", detail),
    unknown: (detail: string) => verdict("unknown", detail),
  });
  const result: unknown = Reflect.apply(evaluate, undefined, [ctx]);
  active();
  if (
    typeof result !== "object" ||
    result === null ||
    !constructors.has(result)
  )
    throw new Error(
      "Return a verdict from ctx.up, ctx.degraded, ctx.down, or ctx.unknown.",
    );
  return result;
}

export type CheckInvocation = NonNullable<Invocation["context"]> & {
  at: number;
};

export type CheckEvaluationOptions = {
  /** Deterministic sandbox step ceiling. Defaults to the empty-topology budget. */
  readonly stepBudget?: number;
  /** Optional outer wall-clock safety limit override in milliseconds. */
  readonly wallClockLimitMs?: number;
};

/**
 * Creates a deterministic check runner for the same JavaScript released by the
 * compiler. The returned execution carries measured sandbox steps and duration.
 */
export function createCheckRunner(javascript: string) {
  const run = createRuleScript(javascript, checkProgram);
  return {
    header(at: number): CheckHeader {
      const execution = run({ at });
      if (!execution.ok) throw execution.error;
      return checkHeaderSchema.parse(execution.value);
    },
    evaluate(
      { at, ...context }: CheckInvocation,
      lookup: (request: CheckRead) => CheckReading | undefined,
      options: CheckEvaluationOptions = {},
    ): RuleExecution<CheckVerdict> {
      let unavailable: string | undefined;
      let lookupError: Error | undefined;
      const invocation: Invocation = { at, context };
      const execution = run(
        {
          ...invocation,
          ...(options.stepBudget === undefined
            ? {}
            : { stepBudget: options.stepBudget }),
          ...(options.wallClockLimitMs === undefined
            ? {}
            : { wallClockLimitMs: options.wallClockLimitMs }),
        },
        (wire) => {
          const request = JSON.parse(wire) as CheckRead;
          try {
            const reading = lookup(request);
            if (
              reading === undefined ||
              at - reading.observedAt > context.ttlSeconds * 1000
            )
              unavailable ??= `${request.key || "node health"} is missing or older than ${context.ttlSeconds}s.`;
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
      if (lookupError !== undefined)
        return {
          ok: false,
          error: lookupError,
          errorCode: "rule_failed",
          measurement: execution.measurement,
        };
      if (!execution.ok) {
        if (unavailable !== undefined)
          return {
            ok: true,
            value: { state: "unknown", detail: unavailable },
            measurement: execution.measurement,
          };
        return execution;
      }
      const verdict = checkVerdictSchema.safeParse(execution.value);
      if (!verdict.success)
        return {
          ok: false,
          error: new Error(
            `Invalid check verdict: ${verdict.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; ")}`,
          ),
          errorCode: "rule_failed",
          measurement: execution.measurement,
        };
      return {
        ok: true,
        value: verdict.data,
        measurement: execution.measurement,
      };
    },
  };
}

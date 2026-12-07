import { createHash } from "node:crypto";
import {
  createContext,
  Script,
  type Context,
  type CreateContextOptions,
} from "node:vm";

import { instrumentRuleJavaScript } from "./rule-instrument.ts";

type WireRead = (request: string) => string;

/** Deterministic step ceiling shared by every rule invocation in one evaluation. */
export const ruleStepBudgetBase = 100_000;
export const ruleStepBudgetPerNode = 2_000;
/** Catastrophic native-hang net. Step budgets normally stop rules long before this. */
export const ruleWallClockLimitMs = 5_000;
const artifactCacheLimit = 128;

/**
 * A generous ceiling proportional to the evaluated topology. The base alone
 * stops infinite loops on an empty network; the per-node allowance leaves
 * orders of magnitude of headroom for legitimate linear traversals.
 */
export function ruleStepBudget(nodeCount: number): number {
  return (
    ruleStepBudgetBase +
    ruleStepBudgetPerNode * Math.max(0, Math.trunc(nodeCount))
  );
}

export type RuleMeasurement = {
  /** Instrumented loop and function-entry charges consumed in the sandbox. */
  readonly steps: number;
  /** Sandbox wall-clock duration, including host callbacks crossed by the rule. */
  readonly durationMs: number;
  /** Deterministic ceiling applied to this invocation. */
  readonly stepBudget: number;
};

export type RuleExecutionErrorCode =
  | "rule_failed"
  | "step_budget_exceeded"
  | "wall_clock_exceeded";

/** Runtime outcome including the measured work, so failed evaluations stay ranked in telemetry. */
export type RuleExecution<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly measurement: RuleMeasurement;
    }
  | {
      readonly ok: false;
      readonly error: Error;
      readonly errorCode: RuleExecutionErrorCode;
      readonly measurement: RuleMeasurement;
    };

type Artifact = {
  readonly cacheKey: string;
  readonly context: Context;
  readonly sandbox: Record<string, unknown>;
  readonly globalKeys: ReadonlySet<string | symbol>;
  readonly call: Script;
  readonly clock: { at: number };
};

const artifacts = new Map<string, Artifact>();
// A rule host callback must never start another sandbox. The guard is process
// wide because nested evaluations would also corrupt the shared step budget.
let sandboxRunning = false;

// These functions run inside the new realm. They must close over no host
// values except the supplied simulated-clock reader.
function freezeRealm(readNow: () => number): void {
  const globals = globalThis as Record<string, unknown>;
  const nativeDate = Date;
  function observationDate(this: unknown, ...args: unknown[]) {
    if (new.target === undefined)
      return new nativeDate(readNow()).toISOString();
    return Reflect.construct(
      nativeDate,
      args.length === 0 ? [readNow()] : args,
    );
  }
  observationDate.prototype = nativeDate.prototype;
  Object.defineProperty(nativeDate.prototype, "constructor", {
    value: observationDate,
  });
  Object.assign(observationDate, {
    now: () => readNow(),
    parse: nativeDate.parse,
    UTC: nativeDate.UTC,
  });
  globals.Date = observationDate;
  Reflect.deleteProperty(Math, "random");
  for (const key of [
    "Atomics",
    "SharedArrayBuffer",
    "WeakRef",
    "FinalizationRegistry",
    "Intl",
    "Temporal",
    "WebAssembly",
    "console",
    "Promise",
  ]) {
    Reflect.deleteProperty(globals, key);
  }

  const seen = new Set<unknown>([globalThis]);
  function freeze(value: unknown): void {
    if (
      value === null ||
      (typeof value !== "object" && typeof value !== "function") ||
      seen.has(value)
    )
      return;
    seen.add(value);
    for (const key of Reflect.ownKeys(value))
      freezeDescriptor(Object.getOwnPropertyDescriptor(value, key));
    freeze(Object.getPrototypeOf(value));
    Object.freeze(value);
  }
  function freezeDescriptor(
    entry: { value?: unknown; get?: unknown; set?: unknown } | undefined,
  ): void {
    freeze(entry?.value);
    freeze(entry?.get);
    freeze(entry?.set);
  }
  for (const key of Reflect.ownKeys(globalThis)) {
    const entry = Object.getOwnPropertyDescriptor(globalThis, key);
    freezeDescriptor(entry);
    if (key !== "globalThis" && entry?.configurable && "value" in entry)
      Object.defineProperty(globalThis, key, {
        value: entry.value,
        writable: false,
        configurable: false,
      });
  }
}

// Freeze every built-in once per reused context, then lock the global property
// values so a rule cannot replace them between invocations. Node's context
// global proxy rejects preventExtensions, so extra globals are purged after
// each call and a context that cannot be purged is discarded.
const freezeScript = new Script(`
  ((freeze, readNow) => {
    delete globalThis.__enokiHostNow;
    freeze(readNow);
    Object.defineProperties(globalThis, {
      __enokiInput: { value: "", writable: true, configurable: false },
      __enokiRead: { value: undefined, writable: true, configurable: false },
      __enokiBudget: { value: 0, writable: true, configurable: false },
    });
  })((${freezeRealm.toString()}), __enokiHostNow);
`);

const contextOptions: CreateContextOptions = {
  codeGeneration: { strings: false, wasm: false },
  microtaskMode: "afterEvaluate",
};

function artifactFor(
  javascript: string,
  runner: (...args: never[]) => unknown,
): Artifact {
  const key = createHash("sha256")
    .update(runner.name || "runner")
    .update("\0")
    .update(javascript)
    .digest("hex");
  const cached = artifacts.get(key);
  if (cached !== undefined) {
    artifacts.delete(key);
    artifacts.set(key, cached);
    return cached;
  }

  const clock = { at: 0 };
  const sandbox: Record<string, unknown> = {
    __enokiHostNow: () => clock.at,
  };
  const context = createContext(sandbox, contextOptions);
  freezeScript.runInContext(context);
  const call = new Script(`
    ((program, run) => (input, read, budget) => {
      const encode = JSON.stringify;
      let remaining = budget;
      const stepError = new Error("Rule exceeded its step budget.");
      function charge(cost = 1) {
        if (remaining < cost) throw stepError;
        remaining -= cost;
      }
      try {
        const params = JSON.parse(input);
        return encode({
          value: run(program, params, read, charge),
          steps: budget - remaining,
        });
      } catch (error) {
        return encode({
          error:
            error === stepError
              ? "Rule exceeded its deterministic step budget of " + budget + " steps."
              : error instanceof Error
                ? String(error.message)
                : "Rule execution interrupted.",
          errorCode:
            error === stepError ? "step_budget_exceeded" : "rule_failed",
          steps: budget - remaining,
        });
      }
    })(function(exports, __enokiCharge) { "use strict";\n${instrumentRuleJavaScript(javascript)}\n }, (${runner.toString()}))(__enokiInput, __enokiRead, __enokiBudget);
  `);
  const artifact = {
    cacheKey: key,
    context,
    sandbox,
    globalKeys: new Set(Reflect.ownKeys(sandbox)),
    call,
    clock,
  };
  artifacts.set(key, artifact);
  if (artifacts.size > artifactCacheLimit)
    artifacts.delete(artifacts.keys().next().value!);
  return artifact;
}

/**
 * Runs module initialization, rule execution and serialization in one reused,
 * pre-frozen VM context.
 *
 * Each call re-enters with fresh module scope, a regenerated wrapper and the
 * simulated observation clock set to `at`. Built-in prototypes are frozen once
 * per context and the global object shape is closed, so no rule state survives
 * across calls.
 */
export function createRuleScript(
  javascript: string,
  runner: (...args: never[]) => unknown,
) {
  return (
    input: { at: number; stepBudget?: number } & Record<string, unknown>,
    read?: WireRead,
  ): RuleExecution<unknown> => {
    if (sandboxRunning)
      throw new Error("Nested rule sandbox execution is not permitted.");
    const { stepBudget, ...payload } = input;
    const budget = Math.max(1, Math.trunc(stepBudget ?? ruleStepBudget(0)));
    const artifact = artifactFor(javascript, runner);
    artifact.clock.at = input.at;
    artifact.sandbox.__enokiInput = JSON.stringify(payload);
    artifact.sandbox.__enokiRead = read;
    artifact.sandbox.__enokiBudget = budget;
    const startedAt = performance.now();
    sandboxRunning = true;
    try {
      const output = artifact.call.runInContext(artifact.context, {
        timeout: ruleWallClockLimitMs,
      });
      const durationMs = performance.now() - startedAt;
      if (typeof output !== "string")
        return {
          ok: false,
          error: new Error("Rule returned an invalid result."),
          errorCode: "rule_failed",
          measurement: { steps: 0, durationMs, stepBudget: budget },
        };
      const parsed = JSON.parse(output) as {
        error?: unknown;
        errorCode?: unknown;
        steps?: unknown;
        value?: unknown;
      };
      const measurement = {
        steps:
          typeof parsed.steps === "number" && Number.isFinite(parsed.steps)
            ? parsed.steps
            : 0,
        durationMs,
        stepBudget: budget,
      };
      if (typeof parsed.error === "string")
        return {
          ok: false,
          error: new Error(parsed.error),
          errorCode:
            parsed.errorCode === "step_budget_exceeded"
              ? "step_budget_exceeded"
              : "rule_failed",
          measurement,
        };
      return { ok: true, value: parsed.value, measurement };
    } catch (error) {
      const durationMs = performance.now() - startedAt;
      const timedOut =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
      // A terminated script may leave its context unusable; rebuild it next time.
      if (timedOut) artifacts.delete(artifact.cacheKey);
      return {
        ok: false,
        error: new Error(
          timedOut
            ? `Rule did not complete within the ${ruleWallClockLimitMs}ms safety limit.`
            : "Rule execution failed.",
        ),
        errorCode: timedOut ? "wall_clock_exceeded" : "rule_failed",
        measurement: { steps: budget, durationMs, stepBudget: budget },
      };
    } finally {
      sandboxRunning = false;
      artifact.clock.at = 0;
      artifact.sandbox.__enokiInput = "";
      artifact.sandbox.__enokiRead = undefined;
      artifact.sandbox.__enokiBudget = 0;
      // A rule can still create new global properties. Remove them so module
      // scope is the only place state can exist per invocation. If a rule
      // defines an undeletable global, discard the context to keep calls
      // isolated and pay the setup cost again on the next evaluation.
      let clean = true;
      for (const key of Reflect.ownKeys(artifact.sandbox)) {
        if (artifact.globalKeys.has(key)) continue;
        try {
          if (!Reflect.deleteProperty(artifact.sandbox, key)) clean = false;
        } catch {
          clean = false;
        }
      }
      if (!clean) artifacts.delete(artifact.cacheKey);
    }
  };
}

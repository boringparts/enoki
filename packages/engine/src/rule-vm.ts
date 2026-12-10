import { createHash, randomBytes } from "node:crypto";
import {
  createContext,
  Script,
  type Context,
  type CreateContextOptions,
} from "node:vm";

import { instrumentRuleJavaScript } from "./rule-instrument.ts";

type WireRead = (request: string) => string;

type HostReply =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly message: string };

type PendingInvocation = {
  readonly input: string;
  readonly read?: (request: string) => HostReply;
  readonly budget: number;
};

/** Deterministic step ceiling shared by every rule invocation in one evaluation. */
export const ruleStepBudgetBase = 100_000;
export const ruleStepBudgetPerNode = 2_000;
/** Catastrophic native-hang net. Step budgets normally stop rules long before this. */
export const ruleWallClockLimitMs = 5_000;
const maxWallClockReplays = 64;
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
  readonly setPending: (invocation: PendingInvocation | undefined) => void;
};

const artifacts = new Map<string, Artifact>();
// A rule host callback must never start another sandbox. The guard is process
// wide because nested evaluations would also corrupt the shared step budget.
let sandboxRunning = false;

// Runs once inside a newly created VM context. The supplied clock reader must
// already have a null prototype so freezing never walks host prototypes.
function freezeRealm(readNow: () => number): void {
  "use strict";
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

  // Delete legacy stateful RegExp statics before freezing RegExp so captures
  // never leak across calls sharing a context.
  for (const key of [
    "input",
    "$_",
    "lastMatch",
    "$&",
    "lastParen",
    "$+",
    "leftContext",
    "$`",
    "rightContext",
    "$'",
    "$1",
    "$2",
    "$3",
    "$4",
    "$5",
    "$6",
    "$7",
    "$8",
    "$9",
  ]) {
    Reflect.deleteProperty(RegExp, key);
  }

  // Collect syntax-reachable hidden intrinsic prototypes before freezing or
  // removing constructors from globalThis.
  const iteratorGlobal = globals.Iterator as
    | {
        prototype?: {
          map?: (fn: (value: unknown) => unknown) => unknown;
        };
        from?: (iterable: unknown) => unknown;
      }
    | undefined;
  const intrinsics: unknown[] = [
    Object.getPrototypeOf(globalThis),
    Object.getPrototypeOf([][Symbol.iterator]()),
    Object.getPrototypeOf(""[Symbol.iterator]()),
    Object.getPrototypeOf(new Map()[Symbol.iterator]()),
    Object.getPrototypeOf(new Set()[Symbol.iterator]()),
    Object.getPrototypeOf("".matchAll(/a/g)),
    Object.getPrototypeOf(function* () {}),
    Object.getPrototypeOf((function* () {})()),
    Object.getPrototypeOf(async function () {}),
    Object.getPrototypeOf(async function* () {}),
    Object.getPrototypeOf((async function* () {})()),
    Object.getPrototypeOf(Int8Array),
    typeof Promise === "function" ? Promise.prototype : undefined,
    iteratorGlobal,
    iteratorGlobal?.prototype,
    typeof iteratorGlobal?.prototype?.map === "function"
      ? Object.getPrototypeOf(
          Reflect.apply(iteratorGlobal.prototype.map, [].values(), [
            (value: unknown) => value,
          ]),
        )
      : undefined,
    typeof iteratorGlobal?.from === "function"
      ? Object.getPrototypeOf(
          iteratorGlobal.from({
            next: () => ({ done: true, value: undefined }),
          }),
        )
      : undefined,
  ];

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
    "AsyncDisposableStack",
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
  freeze(readNow);
  for (const intrinsic of intrinsics) freeze(intrinsic);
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

// Compiled once per process; returns a one-shot installer for the context's
// simulated clock reader so no __enoki* property ever touches globalThis.
const freezeScript = new Script(`
  "use strict";
  ((freeze) => (readNow) => {
    freeze(readNow);
  })((${freezeRealm.toString()}))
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
  const sandbox: Record<string, unknown> = {};
  const context = createContext(sandbox, contextOptions);
  const installRealm = freezeScript.runInContext(context) as (
    readNow: () => number,
  ) => void;
  const readNow = Object.freeze(Object.setPrototypeOf(() => clock.at, null));
  installRealm(readNow);

  let pending: PendingInvocation | undefined;
  const setPending = (invocation: PendingInvocation | undefined): void => {
    pending = invocation;
  };
  const takeInvocation = Object.freeze(
    Object.setPrototypeOf(() => {
      const current = pending;
      pending = undefined;
      return current;
    }, null),
  );

  // Use an unguessable lexical binding outside globalThis so call.runInContext
  // enters the pre-compiled runner closure directly with VM timeout enforcement.
  const entryPoint = `__invoke_${randomBytes(16).toString("hex")}`;
  const instrumented = instrumentRuleJavaScript(javascript);
  const factoryScript = new Script(`
    "use strict";
    let ${entryPoint};
    ((makeProgram, run) => (takeInvocation) => {
      const encode = JSON.stringify;
      const stepError = new Error("Rule exceeded its step budget.");
      ${entryPoint} = () => {
        const invocation = takeInvocation();
        if (invocation === undefined) {
          throw new Error("Rule invocation is not active.");
        }
        const { input, read: hostRead, budget } = invocation;
        const sandboxRead = hostRead === undefined
          ? undefined
          : (request) => {
              const reply = hostRead(String(request));
              if (!reply.ok) throw new Error(reply.message);
              return reply.value;
            };
        let remaining = budget;
        function charge(cost = 1) {
          const stepCost =
            typeof cost === "number" && Number.isFinite(cost) && cost > 0
              ? cost
              : 1;
          if (remaining < stepCost) throw stepError;
          remaining -= stepCost;
        }
        try {
          const params = JSON.parse(input);
          return encode({
            value: run(makeProgram(charge), params, sandboxRead),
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
      };
    })(
      (__enokiCharge) => function(exports) { "use strict";\n${instrumented}\n },
      (${runner.toString()})
    )
  `);
  const installRunner = factoryScript.runInContext(context) as (
    take: typeof takeInvocation,
  ) => void;
  installRunner(takeInvocation);

  const call = new Script(`${entryPoint}();`);
  const artifact: Artifact = {
    cacheKey: key,
    context,
    sandbox,
    globalKeys: new Set(Reflect.ownKeys(sandbox)),
    call,
    clock,
    setPending,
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
 * Each call re-enters with fresh module scope, a private host-callback bridge,
 * and the simulated observation clock set to `at`. Built-in and hidden
 * intrinsic prototypes are frozen once per context, legacy RegExp statics are
 * removed, and the global object shape is closed. A caller resuming a rule
 * can carry the reported sandbox time across calls without charging host reads.
 */
export function createRuleScript(
  javascript: string,
  runner: (...args: never[]) => unknown,
) {
  return (
    input: {
      at: number;
      stepBudget?: number;
      wallClockLimitMs?: number;
    } & Record<string, unknown>,
    read?: WireRead,
    onPureJsTime?: (durationMs: number) => void,
  ): RuleExecution<unknown> => {
    if (sandboxRunning)
      throw new Error("Nested rule sandbox execution is not permitted.");
    const { stepBudget, wallClockLimitMs, ...payload } = input;
    const budget = Math.max(1, Math.trunc(stepBudget ?? ruleStepBudget(0)));
    const limitMs = Math.max(
      1,
      Math.trunc(wallClockLimitMs ?? ruleWallClockLimitMs),
    );
    const encodedInput = JSON.stringify(payload);
    const readCache = new Map<string, HostReply>();
    const totalStartedAt = performance.now();
    let totalPureJsMs = 0;
    let replays = 0;

    sandboxRunning = true;
    try {
      while (true) {
        let artifact: Artifact;
        try {
          artifact = artifactFor(javascript, runner);
        } catch (error) {
          return {
            ok: false,
            error:
              error instanceof Error
                ? error
                : new Error("Rule instrumentation failed."),
            errorCode: "rule_failed",
            measurement: {
              steps: 0,
              durationMs: performance.now() - totalStartedAt,
              stepBudget: budget,
            },
          };
        }

        let attemptHostMs = 0;
        let newReads = 0;
        let inHostCallback = false;
        let activeHostStart = 0;
        let activeWire: string | undefined;

        function invokeAndCacheHostRead(wire: string): HostReply {
          const cached = readCache.get(wire);
          if (cached !== undefined) return cached;
          inHostCallback = true;
          activeHostStart = performance.now();
          activeWire = wire;
          let reply: HostReply;
          try {
            const result = read!(wire);
            reply = Object.freeze(
              Object.assign(Object.create(null), {
                ok: true as const,
                value: String(result),
              }),
            );
          } catch (error) {
            reply = Object.freeze(
              Object.assign(Object.create(null), {
                ok: false as const,
                message: error instanceof Error ? error.message : String(error),
              }),
            );
          } finally {
            if (inHostCallback) {
              attemptHostMs += performance.now() - activeHostStart;
              inHostCallback = false;
              activeWire = undefined;
            }
          }
          readCache.set(wire, reply);
          newReads++;
          return reply;
        }

        const safeRead =
          read === undefined
            ? undefined
            : Object.freeze(
                Object.setPrototypeOf(invokeAndCacheHostRead, null),
              );

        artifact.clock.at = input.at;
        artifact.setPending(
          Object.freeze(
            Object.assign(Object.create(null), {
              input: encodedInput,
              read: safeRead,
              budget,
            }),
          ) as PendingInvocation,
        );

        const remainingJsMs = Math.max(1, Math.ceil(limitMs - totalPureJsMs));
        const attemptStartedAt = performance.now();
        let timedOut = false;
        let vmReturned = false;
        try {
          const output = artifact.call.runInContext(artifact.context, {
            timeout: remainingJsMs,
          });
          const finishedAt = performance.now();
          vmReturned = true;
          totalPureJsMs += Math.max(
            0,
            finishedAt - attemptStartedAt - attemptHostMs,
          );
          const durationMs = finishedAt - totalStartedAt;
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
          const attemptElapsed = performance.now() - attemptStartedAt;
          let interruptedWire: string | undefined;
          if (inHostCallback) {
            attemptHostMs += performance.now() - activeHostStart;
            interruptedWire = activeWire;
            inHostCallback = false;
            activeWire = undefined;
          }
          timedOut =
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            (error as { code?: unknown }).code ===
              "ERR_SCRIPT_EXECUTION_TIMEOUT";
          // A terminated script may leave its context unusable; discard it and
          // replay pure computation from the memoized read cache when host I/O
          // consumed the wall clock rather than JS execution.
          if (!vmReturned) {
            totalPureJsMs += Math.max(0, attemptElapsed - attemptHostMs);
          }
          if (timedOut) {
            artifacts.delete(artifact.cacheKey);
            if (totalPureJsMs < limitMs && replays < maxWallClockReplays) {
              if (interruptedWire !== undefined && read !== undefined) {
                invokeAndCacheHostRead(interruptedWire);
              }
              if (newReads > 0) {
                replays++;
                continue;
              }
            }
          }
          const durationMs = performance.now() - totalStartedAt;
          return {
            ok: false,
            error: new Error(
              timedOut
                ? `Rule did not complete within the ${limitMs}ms safety limit.`
                : "Rule execution failed.",
            ),
            errorCode: timedOut ? "wall_clock_exceeded" : "rule_failed",
            measurement: { steps: budget, durationMs, stepBudget: budget },
          };
        } finally {
          artifact.setPending(undefined);
          artifact.clock.at = 0;
          // A rule can still create new global properties. Remove them so module
          // scope is the only place state can exist per invocation. If a rule
          // defines an undeletable global, discard the context to keep calls
          // isolated and pay the setup cost again on the next evaluation.
          if (!timedOut) {
            let clean = true;
            for (const key of Reflect.ownKeys(artifact.sandbox)) {
              if (artifact.globalKeys.has(key)) continue;
              try {
                if (!Reflect.deleteProperty(artifact.sandbox, key))
                  clean = false;
              } catch {
                clean = false;
              }
            }
            if (!clean) artifacts.delete(artifact.cacheKey);
          }
        }
      }
    } finally {
      sandboxRunning = false;
      onPureJsTime?.(totalPureJsMs);
    }
  };
}

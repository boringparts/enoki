import { createContext, Script } from "node:vm";

type WireRead = (request: string) => string;

// These functions run inside the new realm. They must close over no host values.
function freezeRealm(at: number): void {
  const globals = globalThis as Record<string, unknown>;
  const nativeDate = Date;
  function observationDate(this: unknown, ...args: unknown[]) {
    if (new.target === undefined) return new nativeDate(at).toISOString();
    return Reflect.construct(nativeDate, args.length === 0 ? [at] : args);
  }
  observationDate.prototype = nativeDate.prototype;
  Object.defineProperty(nativeDate.prototype, "constructor", {
    value: observationDate,
  });
  Object.assign(observationDate, {
    now: () => at,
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

const freezeScript = new Script(`
  ((freeze, at) => {
    delete globalThis.__enokiAt;
    freeze(at);
  })((${freezeRealm.toString()}), __enokiAt);
`);

/** Runs module initialization, rule execution and serialization under a single VM toplevel timeout. */
export function createRuleScript(
  javascript: string,
  runner: (...args: never[]) => unknown,
) {
  const script = new Script(`
    ((program, run, input, read) => {
      delete globalThis.__enokiInput;
      delete globalThis.__enokiRead;
      const encode = JSON.stringify;
      const params = JSON.parse(input);
      try {
        return encode({ value: run(program, params, read) });
      } catch (error) {
        return encode({ error: error instanceof Error ? String(error.message) : "Rule execution interrupted." });
      }
    })(function(exports) { "use strict";\n${javascript}\n }, (${runner.toString()}), __enokiInput, __enokiRead);
  `);
  return (input: { at: number }, read?: WireRead): unknown => {
    // The bridge is private to the runner, and only serialized primitives cross it.
    if (read !== undefined) Object.setPrototypeOf(read, null);
    const sandbox: Record<string, unknown> = { __enokiAt: input.at };
    const context = createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
      microtaskMode: "afterEvaluate",
    });
    // Freeze built-ins before starting the 50ms rule budget so VM setup cannot starve rules.
    freezeScript.runInContext(context);
    sandbox.__enokiInput = JSON.stringify(input);
    sandbox.__enokiRead = read;
    let output: unknown;
    try {
      output = script.runInContext(context, { timeout: 50 });
    } catch {
      // Never dereference an exception object supplied by the rule outside the VM timeout.
      throw new Error("Rule did not complete within the 50ms limit.");
    }
    if (typeof output !== "string")
      throw new Error("Rule returned an invalid result.");
    const parsed = JSON.parse(output) as { error?: string; value?: unknown };
    if (parsed.error !== undefined) throw new Error(parsed.error);
    return parsed.value;
  };
}

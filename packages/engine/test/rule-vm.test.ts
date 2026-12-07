import assert from "node:assert/strict";
import { it } from "node:test";

import type { ProbeVerdict } from "@enoki/core";
import {
  createLensRunner,
  createProbeRunner,
  createRuleScript,
  ruleStepBudget,
  type LensContext,
  type LensNode,
  type ProbeInvocation,
} from "@enoki/engine";

const invocation: ProbeInvocation = {
  at: 120_000,
  self: { id: "router", title: "Router", onlineState: "up" },
  target: null,
  nodes: {},
  allNodes: [],
  ttlSeconds: 30,
};

function probe(exportsBody: string) {
  return createProbeRunner(`exports.default = {
    name: "Budget", source: "router", ttlSeconds: 30,
    evaluate(ctx) { ${exportsBody} }
  };`);
}

function readingText(verdict: ProbeVerdict): string {
  return verdict.state === "unknown"
    ? ""
    : String(verdict.reading?.value ?? "");
}

void it("scales the deterministic step ceiling linearly with the node count", () => {
  const empty = ruleStepBudget(0);
  const many = ruleStepBudget(1_000);
  assert.ok(empty > 0);
  assert.equal(ruleStepBudget(10) - empty, 10 * (ruleStepBudget(1) - empty));
  assert.ok(many >= empty * 10);
});

void it("lets a large linear node traversal finish without a wall-clock failure", () => {
  const nodes: LensNode[] = Array.from({ length: 5_000 }, (_, index) => ({
    id: `n${String(index).padStart(8, "0")}`,
    title: `node-${index}`,
    onlineState: index % 2 === 0 ? "up" : "unmanaged",
    nodeIndicator: index % 2 === 0 ? "healthy" : "unmanaged",
  }));
  const context: LensContext = {
    path: "lenses/count-up.ts",
    header: {
      scope: "global",
      kind: "stat",
      title: "Up nodes",
    },
    self: undefined,
    nodes,
    refs: {},
  };
  const runner = createLensRunner(`exports.default = {
    scope: "global", kind: "stat", title: "Up nodes",
    project(ctx) {
      let up = 0;
      for (const node of ctx.nodes()) if (node.onlineState === "up") up += 1;
      return ctx.stat({ value: up });
    }
  };`);
  const execution = runner.project(1_000, context, () => undefined);
  assert.equal(execution.ok, true);
  if (execution.ok) {
    assert.equal(execution.value.status, "available");
    assert.ok(execution.measurement.steps > 5_000);
    assert.ok(execution.measurement.steps < execution.measurement.stepBudget);
    assert.equal(execution.measurement.stepBudget, ruleStepBudget(5_000));
  }
});

void it("aborts while, for, and recursive infinite loops deterministically", () => {
  const bodies = [
    ["while", "while (true) {}"],
    ["for", "for (;;) {}"],
    ["recursion", "function spin(n) { return spin(n + 1); } return spin(0);"],
  ] as const;
  for (const [label, body] of bodies) {
    const execution = probe(body).evaluate(invocation, () => undefined);
    assert.equal(execution.ok, false, label);
    if (!execution.ok) {
      assert.equal(execution.errorCode, "step_budget_exceeded", label);
      assert.ok(execution.measurement.steps > 0, label);
      assert.ok(execution.measurement.steps <= ruleStepBudget(0), label);
    }
  }
});

void it("reuses a frozen context while keeping the simulated clock and module state isolated", () => {
  const runner = probe(`
    globalThis.__probeState = (globalThis.__probeState ?? 0) + 1;
    return ctx.up({ value: [
      String(Date.now()),
      new Date().toISOString(),
      ctx.at,
      String(globalThis.__probeState),
      String(typeof Math.random),
    ].join("|") });
  `);
  for (const at of [120_000, 240_000]) {
    const execution = runner.evaluate({ ...invocation, at }, () => undefined);
    assert.equal(execution.ok, true);
    if (!execution.ok) continue;
    const [now, date, contextAt, state, random] = readingText(
      execution.value,
    ).split("|");
    assert.equal(now, String(at));
    assert.equal(date, new Date(at).toISOString());
    assert.equal(contextAt, new Date(at).toISOString());
    assert.equal(state, "1");
    assert.equal(random, "undefined");
  }
});

void it("discards a context that a rule polluted with an undeletable global", () => {
  const runner = probe(`
    if (typeof globalThis.__stuck === "undefined")
      Object.defineProperty(globalThis, "__stuck", { value: "first", configurable: false });
    return ctx.up({ value: String(globalThis.__stuck) });
  `);
  const first = runner.evaluate(invocation, () => undefined);
  assert.equal(first.ok, true);
  if (first.ok) assert.equal(readingText(first.value), "first");
  const second = runner.evaluate(
    { ...invocation, at: 240_000 },
    () => undefined,
  );
  assert.equal(second.ok, true);
  if (second.ok) assert.equal(readingText(second.value), "first");
});

void it("rejects nested sandbox execution from a running rule host callback", () => {
  const inner = probe("return ctx.up();");
  const outer = probe(
    `return ctx.up({ value: String(ctx.self.attr("sys.load")) });`,
  );
  let nestedError = "";
  // The read callback runs inside the outer sandbox; starting another sandbox
  // must be rejected instead of sharing the outer step budget.
  const execution = outer.evaluate(invocation, () => {
    try {
      inner.evaluate(invocation, () => undefined);
    } catch (error) {
      nestedError = error instanceof Error ? error.message : String(error);
    }
    return { value: nestedError, observedAt: invocation.at, stale: false };
  });
  assert.match(nestedError, /Nested rule sandbox execution/u);
  assert.equal(execution.ok, true);
  if (execution.ok)
    assert.match(
      readingText(execution.value),
      /Nested rule sandbox execution/u,
    );
});

void it("resists marker bypass, __enokiCharge shadowing, negative argument charges, and braceless loop arrow syntax collisions", () => {
  const markerLoop = probe(`
    const marker = "/*@enoki:instrumented*/";
    if (marker.length > 0) while (true) {}
    return ctx.up();
  `).evaluate(invocation, () => undefined);
  assert.equal(markerLoop.ok, false);
  if (!markerLoop.ok) {
    assert.equal(markerLoop.errorCode, "step_budget_exceeded");
  }

  for (const [label, body] of [
    [
      "top-level var",
      "var __enokiCharge = Number; while (true) {} return ctx.up();",
    ],
    [
      "block const",
      "{ const __enokiCharge = Number; while (true) {} } return ctx.up();",
    ],
  ] as const) {
    const runner = probe(body);
    const blocked = runner.evaluate(invocation, () => undefined);
    assert.equal(blocked.ok, false, `Expected failure for ${label}`);
    if (!blocked.ok) {
      assert.equal(blocked.errorCode, "rule_failed", label);
      assert.match(blocked.error.message, /__enoki/u, label);
    }
  }

  const argChargeBypass = probe(`
    if (typeof arguments[1] === "function") arguments[1](-1000000);
    while (true) {}
    return ctx.up();
  `).evaluate(invocation, () => undefined, { stepBudget: 500 });
  assert.equal(argChargeBypass.ok, false);
  if (!argChargeBypass.ok) {
    assert.equal(argChargeBypass.errorCode, "step_budget_exceeded");
  }

  for (const [label, body, expectedDetail] of [
    [
      "braceless while false arrow",
      "let f; while (false) f = () => 1\nreturn ctx.up({ value: 'ok' });",
      "ok",
    ],
    [
      "nested braceless while false arrows",
      "let f; while (false) while (false) f = () => () => 1\nreturn ctx.up({ value: 'ok' });",
      "ok",
    ],
    [
      "braceless while executed arrow",
      "let i = 0, f; while (i++ < 1) f = () => 42\nreturn ctx.up({ value: String(f()) });",
      "42",
    ],
    [
      "braceless do-while arrow without semicolon",
      "let f; do f = () => 7\nwhile (false)\nreturn ctx.up({ value: String(f()) });",
      "7",
    ],
  ] as const) {
    const res = probe(body).evaluate(invocation, () => undefined);
    assert.equal(res.ok, true, `${label}: ${res.ok ? "" : res.error.message}`);
    if (res.ok) assert.equal(readingText(res.value), expectedDetail, label);
  }
});

void it("eliminates globalThis.__enoki* bridges, strips host callback prototypes, and wraps host errors in the sandbox realm", () => {
  const exploit = probe(`
    const leakedGlobals = Reflect.ownKeys(globalThis).filter(
      (key) => typeof key === "string" && key.startsWith("__enoki"),
    );
    let escaped = "";
    try {
      escaped = String(globalThis["__enokiRead"]?.constructor("return process.version")() ?? "");
    } catch (error) {
      escaped = "blocked:" + (error instanceof Error ? error.name : typeof error);
    }
    return ctx.up({ value: JSON.stringify({
      hasRead: "__enokiRead" in globalThis,
      hasInput: "__enokiInput" in globalThis,
      hasBudget: "__enokiBudget" in globalThis,
      leakedGlobals,
      escaped,
    }) });
  `).evaluate(invocation, () => ({
    value: "unused",
    observedAt: invocation.at,
    stale: false,
  }));
  assert.equal(exploit.ok, true);
  if (exploit.ok) {
    assert.deepEqual(JSON.parse(readingText(exploit.value)), {
      hasRead: false,
      hasInput: false,
      hasBudget: false,
      leakedGlobals: [],
      escaped: "",
    });
  }

  // Verify at the runner/read boundary that host callbacks cannot leak host
  // Function or host Error constructors even when inspected directly.
  function customRunner(
    program: (exports: Record<string, unknown>) => void,
    _params: unknown,
    read: (request: string) => string,
  ) {
    let hostFnEscaped = false;
    try {
      const ctor = (read as unknown as { constructor?: Function }).constructor;
      if (typeof ctor === "function") {
        ctor("return process.version")();
        hostFnEscaped = true;
      }
    } catch {
      // Expected: EvalError from codeGeneration: { strings: false } or missing constructor.
    }
    let hostErrorEscaped = false;
    let sameRealmError = false;
    try {
      read("throw-host-error");
    } catch (err) {
      sameRealmError = err instanceof Error;
      try {
        const errCtor = (err as { constructor?: { constructor?: Function } })
          .constructor?.constructor;
        if (typeof errCtor === "function") {
          errCtor("return process.version")();
          hostErrorEscaped = true;
        }
      } catch {
        // Expected: EvalError inside sandbox realm.
      }
    }
    const exports = Object.create(null) as Record<string, unknown>;
    program(exports);
    return { hostFnEscaped, hostErrorEscaped, sameRealmError };
  }
  const runCustom = createRuleScript("exports.default = 1;", customRunner);
  const direct = runCustom({ at: invocation.at }, () => {
    throw new Error("host-boom");
  });
  assert.equal(direct.ok, true);
  if (direct.ok) {
    assert.deepEqual(direct.value, {
      hostFnEscaped: false,
      hostErrorEscaped: false,
      sameRealmError: true,
    });
  }
});

void it("freezes hidden intrinsic prototypes and clears legacy RegExp statics across calls", () => {
  const runner = probe(`
    const hidden = [
      Object.getPrototypeOf(globalThis),
      Object.getPrototypeOf([][Symbol.iterator]()),
      Object.getPrototypeOf(""[Symbol.iterator]()),
      Object.getPrototypeOf(new Map()[Symbol.iterator]()),
      Object.getPrototypeOf(new Set()[Symbol.iterator]()),
      Object.getPrototypeOf("".matchAll(/a/g)),
      Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())),
      (function*(){}).constructor,
      Object.getPrototypeOf(function*(){}),
      Object.getPrototypeOf(Object.getPrototypeOf((function*(){})())),
      Object.getPrototypeOf(Int8Array),
      Object.getPrototypeOf(Int8Array.prototype),
    ];
    const unfrozen = hidden.filter((proto) => !Object.isFrozen(proto)).length;
    const mutated = hidden.some((proto) => Reflect.set(proto, "__leak", 1));
    const leaked = hidden.some((proto) => "__leak" in proto);
    let globalProtoFrozen = Object.isFrozen(Object.getPrototypeOf(globalThis));
    let globalProtoThrow = false;
    try {
      Object.getPrototypeOf(globalThis).__leaked = 1;
    } catch {
      globalProtoThrow = true;
    }
    const globalProtoLeaked = "__leaked" in Object.getPrototypeOf(globalThis);
    const prevCapture = [
      RegExp.$1,
      RegExp.lastMatch,
      RegExp.$_,
      RegExp["$&"],
      RegExp.input,
      RegExp.leftContext,
      RegExp.rightContext,
    ]
      .map((value) => String(value ?? ""))
      .join("|");
    /secret-([a-z]+)/.exec("secret-token");
    return ctx.up({
      value: JSON.stringify({
        unfrozen,
        mutated,
        leaked,
        globalProtoFrozen,
        globalProtoThrow,
        globalProtoLeaked,
        prevCapture,
      }),
    });
  `);
  const first = runner.evaluate(invocation, () => undefined);
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.deepEqual(JSON.parse(readingText(first.value)), {
      unfrozen: 0,
      mutated: false,
      leaked: false,
      globalProtoFrozen: true,
      globalProtoThrow: true,
      globalProtoLeaked: false,
      prevCapture: "||||||",
    });
  }
  const second = runner.evaluate(
    { ...invocation, at: 240_000 },
    () => undefined,
  );
  assert.equal(second.ok, true);
  if (second.ok) {
    assert.deepEqual(JSON.parse(readingText(second.value)), {
      unfrozen: 0,
      mutated: false,
      leaked: false,
      globalProtoFrozen: true,
      globalProtoThrow: true,
      globalProtoLeaked: false,
      prevCapture: "||||||",
    });
  }
});

void it("excludes host callback I/O time from the outer wall-clock safety net while aborting pure JS hangs", () => {
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  const callsByKey = new Map<string, number>();
  const slowIoRunner = probe(`
    const a = ctx.self.attr("sys.a");
    const b = ctx.self.attr("sys.b");
    const aAgain = ctx.self.attr("sys.a");
    return ctx.up({ value: String(a) + ":" + String(b) + ":" + String(aAgain) });
  `);
  const nativeSucceeded = slowIoRunner.evaluate(
    invocation,
    ({ key }) => {
      callsByKey.set(key, (callsByKey.get(key) ?? 0) + 1);
      // Wait 20ms per read so multiple slow reads exceed wallClockLimitMs: 30,
      // while checking that already-cached keys are never re-fetched on replay.
      Atomics.wait(sleepBuf, 0, 0, 20);
      return {
        value: key === "sys.a" ? "A" : "B",
        observedAt: invocation.at,
        stale: false,
      };
    },
    { wallClockLimitMs: 30 },
  );
  assert.equal(
    nativeSucceeded.ok,
    true,
    nativeSucceeded.ok
      ? ""
      : `${nativeSucceeded.errorCode}: ${nativeSucceeded.error.message}`,
  );
  if (nativeSucceeded.ok) {
    assert.equal(readingText(nativeSucceeded.value), "A:B:A");
  }
  assert.equal(callsByKey.get("sys.a"), 1);

  // Also verify a single slow JS host callback exceeding wallClockLimitMs succeeds.
  const jsSucceeded = slowIoRunner.evaluate(
    invocation,
    ({ key }) => {
      const until = performance.now() + 45;
      while (performance.now() < until) {
        // Busy-wait inside host JS callback.
      }
      return {
        value: key === "sys.a" ? "A" : "B",
        observedAt: invocation.at,
        stale: false,
      };
    },
    { wallClockLimitMs: 30 },
  );
  assert.equal(
    jsSucceeded.ok,
    true,
    jsSucceeded.ok
      ? ""
      : `${jsSucceeded.errorCode}: ${jsSucceeded.error.message}`,
  );
  if (jsSucceeded.ok) {
    assert.equal(readingText(jsSucceeded.value), "A:B:A");
  }

  const catastrophic = probe(`
    /(a+)+$/.test("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!");
    return ctx.up();
  `).evaluate(invocation, () => undefined, { wallClockLimitMs: 30 });
  assert.equal(catastrophic.ok, false);
  if (!catastrophic.ok) {
    assert.equal(catastrophic.errorCode, "wall_clock_exceeded");
  }

  const ioThenCatastrophic = probe(`
    const a = ctx.self.attr("sys.a");
    /(a+)+$/.test("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!");
    return ctx.up({ value: String(a) });
  `).evaluate(
    invocation,
    () => {
      Atomics.wait(sleepBuf, 0, 0, 45);
      return { value: "A", observedAt: invocation.at, stale: false };
    },
    { wallClockLimitMs: 30 },
  );
  assert.equal(ioThenCatastrophic.ok, false);
  if (!ioThenCatastrophic.ok) {
    assert.equal(ioThenCatastrophic.errorCode, "wall_clock_exceeded");
  }
});

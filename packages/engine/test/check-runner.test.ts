import assert from "node:assert/strict";
import { it } from "node:test";

import {
  createCheckRunner,
  type CheckInvocation,
  type RuleExecution,
} from "@enoki/engine";

const invocation: CheckInvocation = {
  at: 120_000,
  self: { id: "router", onlineState: "up" },
  target: null,
  nodes: {},
  ttlSeconds: 30,
};

function check(body: string) {
  return createCheckRunner(`exports.default = {
    name: "Router health", source: "router", ttlSeconds: 30,
    evaluate(ctx) { ${body} }
  };`);
}

function verdict(execution: RuleExecution<{ state: string }>) {
  if (!execution.ok) assert.fail(execution.error.message);
  return execution.value;
}

void it("stops an infinite evaluation deterministically at the step budget", () => {
  const runner = check("while (true) {}");
  const execution = runner.evaluate(invocation, () => undefined, {
    stepBudget: 5_000,
  });
  assert.equal(execution.ok, false);
  if (!execution.ok) {
    assert.equal(execution.errorCode, "step_budget_exceeded");
    assert.match(execution.error.message, /step budget of 5000 steps/u);
    assert.ok(execution.measurement.steps <= 5_000);
  }
});

void it("freezes built-in objects and their prototypes before evaluating a check", () => {
  const runner = check(`
    for (const builtin of [
      Math,
      Array,
      Array.prototype,
      Object.prototype,
      Date.prototype,
      Map.prototype,
      Set.prototype,
      RegExp.prototype,
      Function.prototype,
      Error.prototype,
    ]) {
      if (!Object.isFrozen(builtin) || Reflect.set(builtin, "checkMarker", 1))
        return ctx.down("Built-in allows writes");
    }
    return ctx.up();
  `);
  assert.equal(
    verdict(runner.evaluate(invocation, () => undefined)).state,
    "up",
  );
});

void it("short-circuits missing and expired readings while accepting the exact TTL boundary", () => {
  const runner = check(`
    ctx.self.metric("sys.load");
    ctx.self.attr("sys.role");
    return ctx.up();
  `);
  for (const [reading, expectedState, expectedKeys] of [
    [undefined, "unknown", ["sys.load"]],
    [{ observedAt: 89_999, value: 2 }, "unknown", ["sys.load"]],
    [{ observedAt: 90_000, value: 2 }, "up", ["sys.load", "sys.role"]],
  ] as const) {
    const keys: string[] = [];
    const result = verdict(
      runner.evaluate(invocation, ({ key }) => {
        keys.push(key);
        return reading;
      }),
    );
    assert.equal(result.state, expectedState);
    assert.deepEqual(keys, expectedKeys);
  }
});

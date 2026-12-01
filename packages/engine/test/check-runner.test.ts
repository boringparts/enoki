import assert from "node:assert/strict";
import { it } from "node:test";

import { createCheckRunner, type CheckInvocation } from "@enoki/engine";

const invocation: CheckInvocation = {
  at: 120_000,
  self: { id: "router", healthState: "up" },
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

void it("interrupts an infinite evaluation at the 50ms sandbox limit", () => {
  const runner = check("while (true) {}");
  assert.throws(
    () => runner.evaluate(invocation, () => undefined),
    /50ms limit/,
  );
});

void it("freezes built-in objects and their prototypes before evaluating a check", () => {
  const runner = check(`
    for (const builtin of [Math, Array, Array.prototype, Object.prototype]) {
      if (!Object.isFrozen(builtin) || Reflect.set(builtin, "checkMarker", 1))
        return ctx.down("Built-in allows writes");
    }
    return ctx.up();
  `);
  assert.equal(runner.evaluate(invocation, () => undefined).state, "up");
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
    const verdict = runner.evaluate(invocation, ({ key }) => {
      keys.push(key);
      return reading;
    });
    assert.equal(verdict.state, expectedState);
    assert.deepEqual(keys, expectedKeys);
  }
});

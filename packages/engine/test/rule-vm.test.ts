import assert from "node:assert/strict";
import { it } from "node:test";

import {
  createCheckRunner,
  createLensRunner,
  ruleStepBudget,
  type CheckInvocation,
  type LensContext,
  type LensNode,
} from "@enoki/engine";

const invocation: CheckInvocation = {
  at: 120_000,
  self: { id: "router", onlineState: "up" },
  target: null,
  nodes: {},
  ttlSeconds: 30,
};

function check(exportsBody: string) {
  return createCheckRunner(`exports.default = {
    name: "Budget", source: "router", ttlSeconds: 30,
    evaluate(ctx) { ${exportsBody} }
  };`);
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
    nodeCheckState: "unchecked",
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
    const execution = check(body).evaluate(invocation, () => undefined);
    assert.equal(execution.ok, false, label);
    if (!execution.ok) {
      assert.equal(execution.errorCode, "step_budget_exceeded", label);
      assert.ok(execution.measurement.steps > 0, label);
      assert.ok(execution.measurement.steps <= ruleStepBudget(0), label);
    }
  }
});

void it("reuses a frozen context while keeping the simulated clock and module state isolated", () => {
  const runner = check(`
    globalThis.__probeState = (globalThis.__probeState ?? 0) + 1;
    return ctx.up([
      String(Date.now()),
      new Date().toISOString(),
      ctx.at,
      String(globalThis.__probeState),
      String(typeof Math.random),
    ].join("|"));
  `);
  for (const at of [120_000, 240_000]) {
    const execution = runner.evaluate({ ...invocation, at }, () => undefined);
    assert.equal(execution.ok, true);
    if (!execution.ok) continue;
    const [now, date, contextAt, state, random] =
      execution.value.detail.split("|");
    assert.equal(now, String(at));
    assert.equal(date, new Date(at).toISOString());
    assert.equal(contextAt, new Date(at).toISOString());
    assert.equal(state, "1");
    assert.equal(random, "undefined");
  }
});

void it("discards a context that a rule polluted with an undeletable global", () => {
  const runner = check(`
    if (typeof globalThis.__stuck === "undefined")
      Object.defineProperty(globalThis, "__stuck", { value: "first", configurable: false });
    return ctx.up(String(globalThis.__stuck));
  `);
  const first = runner.evaluate(invocation, () => undefined);
  assert.equal(first.ok, true);
  if (first.ok) assert.equal(first.value.detail, "first");
  const second = runner.evaluate(
    { ...invocation, at: 240_000 },
    () => undefined,
  );
  assert.equal(second.ok, true);
  if (second.ok) assert.equal(second.value.detail, "first");
});

void it("rejects nested sandbox execution from a running rule host callback", () => {
  const inner = check("return ctx.up();");
  const outer = check(`return ctx.up(String(ctx.self.attr("sys.load")));`);
  let nestedError = "";
  // The read callback runs inside the outer sandbox; starting another sandbox
  // must be rejected instead of sharing the outer step budget.
  const execution = outer.evaluate(invocation, () => {
    try {
      inner.evaluate(invocation, () => undefined);
    } catch (error) {
      nestedError = error instanceof Error ? error.message : String(error);
    }
    return { value: nestedError, observedAt: invocation.at };
  });
  assert.match(nestedError, /Nested rule sandbox execution/u);
  assert.equal(execution.ok, true);
  if (execution.ok)
    assert.match(execution.value.detail, /Nested rule sandbox execution/u);
});

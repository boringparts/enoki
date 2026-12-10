import assert from "node:assert/strict";
import { it } from "node:test";

import {
  compileRuleWorkspace,
  createAlertRunner,
  createRuleSdk,
  ruleStepBudget,
  type AlertInvocation,
} from "@enoki/engine";

const sdk = createRuleSdk({
  nodeRefs: ["router", "nas"],
  attributes: new Map([
    ["billing.expires_at", new Set(["string"])],
    ["sys.hostname", new Set(["string"])],
  ]),
  metricKeys: ["sys.load_1m", "sys.cpu_temp"],
  probeIds: ["lan-dns-vip"],
});

void it("compiles node and global AlertDefinition rules with probe reads and rejects invalid headers/readings", () => {
  const compiled = compileRuleWorkspace(
    sdk,
    new Map([
      [
        "alerts/high-load.ts",
        `import type { AlertDefinition } from "@enoki/sdk";

export default {
  scope: "node",
  title: "负载过高",
  description: "过去一分钟负载超过阈值",
  debounce: 2,
  ttlSeconds: 300,
  evaluate(ctx) {
    const load = ctx.self.metric("sys.load_1m");
    if (load >= 8) return ctx.critical({ value: load, unit: ctx.units.custom({ suffix: " load" }) });
    if (load >= 4) return { state: "warning", reading: { value: load } };
    return ctx.ok();
  },
} satisfies AlertDefinition;`,
      ],
      [
        "alerts/dns-vip.ts",
        `import type { AlertDefinition } from "@enoki/sdk";

export default {
  scope: "global",
  subject: "router",
  title: "DNS VIP 异常",
  evaluate(ctx) {
    const p = ctx.probe("lan-dns-vip");
    if (p.state === "down") {
      return ctx.critical({ value: p.consecutiveFailures, unit: ctx.units.custom({ suffix: " 次故障" }) });
    }
    if (p.state === "unknown") return ctx.unknown();
    return ctx.ok();
  },
} satisfies AlertDefinition;`,
      ],
    ]),
  );

  assert.equal(compiled.ok, true);
  if (!compiled.ok) return;
  assert.equal(compiled.dependencies.get("alerts/dns-vip.ts")?.probes, true);
  assert.equal(compiled.dependencies.get("alerts/high-load.ts")?.probes, false);

  for (const [label, source] of [
    [
      "subject on node scope",
      `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Invalid",
  subject: "router",
  evaluate: (ctx) => ctx.ok(),
} satisfies AlertDefinition;`,
    ],
    [
      "non-integer debounce",
      `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Invalid",
  debounce: 1.5,
  evaluate: (ctx) => ctx.ok(),
} satisfies AlertDefinition;`,
    ],
    [
      "multiline title",
      `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "Line1\\nLine2",
  evaluate: (ctx) => ctx.ok(),
} satisfies AlertDefinition;`,
    ],
    [
      "blank reading value",
      `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Blank",
  evaluate: (ctx) => ctx.warning({ value: "   " }),
} satisfies AlertDefinition;`,
    ],
    [
      "nonexistent property on lens self",
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  title: "Bad lens field",
  project: (ctx) => ctx.stat({ value: (ctx.self as { bogus: string }).bogus }),
} satisfies LensDefinition;`,
    ],
  ] as const) {
    const path = label.includes("lens") ? "lenses/bad.ts" : "alerts/bad.ts";
    const bad = compileRuleWorkspace(sdk, new Map([[path, source]]));
    assert.equal(bad.ok, false, label);
  }
});

void it("executes compiled alerts with stop-on-missing, pre-injected probes, units, and propagates script faults/budgets", () => {
  const compiled = compileRuleWorkspace(
    sdk,
    new Map([
      [
        "alerts/node-rule.ts",
        `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Node alert",
  debounce: 2,
  ttlSeconds: 120,
  evaluate(ctx) {
    if (!ctx.self.isFresh("sys.load_1m")) {
      return ctx.notApplicable();
    }
    const load = ctx.self.metric("sys.load_1m");
    if (load > 5) return ctx.critical({ value: load });
    return ctx.ok();
  },
} satisfies AlertDefinition;`,
      ],
      [
        "alerts/probe-consumer.ts",
        `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "Probe alert",
  subject: "router",
  evaluate(ctx) {
    const p = ctx.probe("lan-dns-vip");
    if (p.state === "down") {
      return ctx.warning({ value: p.consecutiveFailures, unit: ctx.units.custom({ suffix: " failures" }) });
    }
    return ctx.ok();
  },
} satisfies AlertDefinition;`,
      ],
      [
        "alerts/missing-input.ts",
        `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Missing input",
  evaluate(ctx) {
    const temp = ctx.self.metric("sys.cpu_temp");
    return temp > 90 ? ctx.critical({ value: temp }) : ctx.ok();
  },
} satisfies AlertDefinition;`,
      ],
      [
        "alerts/boom.ts",
        `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Throws",
  evaluate() {
    throw new Error("boom in alert script");
  },
} satisfies AlertDefinition;`,
      ],
      [
        "alerts/infinite.ts",
        `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "Spin",
  evaluate() {
    while (true) {}
  },
} satisfies AlertDefinition;`,
      ],
    ]),
  );
  assert.equal(
    compiled.ok,
    true,
    compiled.ok ? undefined : JSON.stringify(compiled.diagnostics),
  );
  if (!compiled.ok) return;

  const baseInv: Omit<AlertInvocation, "at"> = {
    self: { id: "n1", title: "router", onlineState: "up" },
    nodes: {
      router: { id: "n1", title: "router", onlineState: "up" },
      n1: { id: "n1", title: "router", onlineState: "up" },
    },
    allNodes: [{ id: "n1", title: "router", onlineState: "up" }],
  };

  // Fresh missing -> not_applicable via isFresh guard.
  const nodeRunner = createAlertRunner(
    compiled.javascript.get("alerts/node-rule.ts")!,
  );
  assert.equal(nodeRunner.header(1_000).debounce, 2);
  const notApp = nodeRunner.evaluate(
    { ...baseInv, at: 1_000 },
    () => undefined,
  );
  assert.equal(notApp.ok, true);
  if (notApp.ok) assert.deepEqual(notApp.value, { state: "not_applicable" });

  // Stale reading inside direct metric access -> stop sentinel -> { state: "unknown" }.
  const missingRunner = createAlertRunner(
    compiled.javascript.get("alerts/missing-input.ts")!,
  );
  const staleRes = missingRunner.evaluate({ ...baseInv, at: 1_000 }, () => ({
    value: 95,
    observedAt: 100,
    stale: true,
  }));
  assert.equal(staleRes.ok, true);
  if (staleRes.ok) assert.deepEqual(staleRes.value, { state: "unknown" });

  // Pre-injected probe down -> warning with custom suffix unit.
  const probeRunner = createAlertRunner(
    compiled.javascript.get("alerts/probe-consumer.ts")!,
  );
  const probeRes = probeRunner.evaluate(
    {
      ...baseInv,
      at: 1_000,
      probes: [
        {
          id: "lan-dns-vip",
          name: "DNS VIP",
          sourceId: "n1",
          ownerNodeId: "n1",
          status: "evaluated",
          state: "down",
          consecutiveFailures: 3,
          availability: 0.9,
        },
      ],
    },
    () => undefined,
  );
  assert.equal(probeRes.ok, true);
  if (probeRes.ok) {
    assert.deepEqual(probeRes.value, {
      state: "warning",
      reading: {
        value: 3,
        unit: { kind: "custom", suffix: "failures" },
      },
    });
  }

  // Runtime throw and infinite loop are NOT swallowed as unknown.
  const boomRes = createAlertRunner(
    compiled.javascript.get("alerts/boom.ts")!,
  ).evaluate({ ...baseInv, at: 1_000 }, () => undefined);
  assert.equal(boomRes.ok, false);
  if (!boomRes.ok) assert.equal(boomRes.errorCode, "rule_failed");

  const spinRes = createAlertRunner(
    compiled.javascript.get("alerts/infinite.ts")!,
  ).evaluate({ ...baseInv, at: 1_000 }, () => undefined, {
    stepBudget: ruleStepBudget(1),
  });
  assert.equal(spinRes.ok, false);
  if (!spinRes.ok) assert.equal(spinRes.errorCode, "step_budget_exceeded");
});

void it("excludes slow observed-data reads from the wall-clock budget when loading a dynamic probe", () => {
  const runner = createAlertRunner(`
exports.default = {
  scope: "node",
  title: "Dynamic probe",
  evaluate(ctx) {
    const id = ctx.self.attr("sys.selector");
    return ctx.probe(id).state === "up" ? ctx.ok() : ctx.critical();
  },
};`);
  const self = { id: "n1", title: "Node", onlineState: "up" } as const;
  const invocation = { at: 1_000, self, allNodes: [self], nodes: { n1: self } };
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  const loads: Array<string | undefined> = [];
  const execution = runner.evaluate(
    invocation,
    () => {
      Atomics.wait(buffer, 0, 0, 95);
      return { value: "right", observedAt: invocation.at, stale: false };
    },
    {
      wallClockLimitMs: 50,
      readProbes(id) {
        loads.push(id);
        return [
          {
            id: "right",
            name: "Right",
            sourceId: self.id,
            ownerNodeId: self.id,
            state: "up",
            status: "evaluated",
            availability: 1,
            consecutiveFailures: 0,
          },
        ];
      },
    },
  );
  assert.equal(execution.ok, true, execution.ok ? "" : execution.error.message);
  assert.deepEqual(execution.value, { state: "ok" });
  assert.deepEqual(loads, ["right"]);
  assert.ok(execution.measurement.durationMs >= 90);
});

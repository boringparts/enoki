import assert from "node:assert/strict";
import { it } from "node:test";

import { lensUnits } from "@enoki/core";
import {
  compileRuleWorkspace,
  createProbeRunner,
  createRuleSdk,
  ruleStepBudget,
  type ProbeInvocation,
  type ProbeRead,
} from "@enoki/engine";

const sdk = createRuleSdk({
  nodeRefs: ["forest", "nas", "band-1"],
  attributes: new Map([
    ["egress.ai.ip", new Set(["string"])],
    ["proxy.xui_active", new Set(["boolean"])],
    ["tls.expires_at", new Set(["string"])],
  ]),
  metricKeys: ["egress.ai.rtt_ms", "net.rx_bytes"],
  probeIds: ["egress-ai", "nas-local"],
});

function probeInvocation(
  overrides: Partial<ProbeInvocation> = {},
): ProbeInvocation {
  return {
    at: Date.UTC(2025, 0, 1, 12),
    self: { id: "n00000001", title: "forest", onlineState: "up" },
    target: { id: "n00000002", title: "band-1", onlineState: "up" },
    nodes: {
      forest: { id: "n00000001", title: "forest", onlineState: "up" },
      "band-1": { id: "n00000002", title: "band-1", onlineState: "up" },
    },
    allNodes: [
      { id: "n00000001", title: "forest", onlineState: "up" },
      { id: "n00000002", title: "band-1", onlineState: "up" },
    ],
    ttlSeconds: 600,
    ...overrides,
  };
}

void it("compiles valid local and cross-end probes and validates ProbeRef in SDK", () => {
  assert.match(sdk, /export type ProbeRef = "egress-ai" \| "nas-local";/u);

  const valid = new Map([
    [
      "probes/local.ts",
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Local proxy",
  source: "forest",
  evaluate(ctx) {
    const active = ctx.source.attr("proxy.xui_active");
    if (!active) return ctx.down({ value: "443/tcp" });
    return { state: "up", reading: { value: 12, unit: ctx.units.duration } };
  },
} satisfies ProbeDefinition;`,
    ],
    [
      "probes/cross-node.ts",
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "AI egress",
  source: "forest",
  target: { node: "band-1" },
  ttlSeconds: 600,
  evaluate(ctx) {
    const ip = ctx.self.attr("egress.ai.ip");
    const rtt = ctx.self.metric("egress.ai.rtt_ms");
    if (ctx.target === null) return ctx.unknown();
    if (ip !== "174.137.58.162") return ctx.down({ value: ip });
    return ctx.up({ value: rtt, unit: ctx.units.duration });
  },
} satisfies ProbeDefinition;`,
    ],
    [
      "probes/blackbox.ts",
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "External VIP",
  source: "forest",
  target: { address: "203.0.113.10", scope: "global" },
  evaluate(ctx) {
    return ctx.node("forest").isFresh("egress.ai.ip", 30) ? ctx.up() : ctx.unknown();
  },
} satisfies ProbeDefinition;`,
    ],
  ]);

  const compiled = compileRuleWorkspace(sdk, valid);
  assert.ok(
    compiled.ok,
    compiled.ok ? "" : JSON.stringify(compiled.diagnostics),
  );
  for (const path of valid.keys()) {
    assert.ok(compiled.javascript.get(path), `missing js for ${path}`);
  }
});

void it("rejects invalid probe headers, blank/invalid UnitFormat readings, debounce, async syntax, and __enoki identifiers", () => {
  const cases: Array<[string, string, RegExp?]> = [
    [
      "probes/multiline-name.ts",
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Line 1\\nLine 2",
  source: "forest",
  evaluate(ctx) { return ctx.up(); },
} satisfies ProbeDefinition;`,
      /single line/u,
    ],
    [
      "probes/blank-name.ts",
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "   ",
  source: "forest",
  evaluate(ctx) { return ctx.up(); },
} satisfies ProbeDefinition;`,
      /single line/u,
    ],
    [
      "probes/float-ttl.ts",
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Bad ttl",
  source: "forest",
  ttlSeconds: 1.5,
  evaluate(ctx) { return ctx.up(); },
} satisfies ProbeDefinition;`,
      /integer/u,
    ],
    [
      "probes/debounce.ts",
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "No debounce",
  source: "forest",
  debounce: 2,
  evaluate(ctx) { return ctx.up(); },
} satisfies ProbeDefinition;`,
    ],
    [
      "probes/bad-suffix.ts",
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Bad suffix",
  source: "forest",
  evaluate(ctx) {
    return ctx.up({ value: 1, unit: ctx.units.custom({ suffix: "   " }) });
  },
} satisfies ProbeDefinition;`,
      /non-blank/u,
    ],
    [
      "probes/bad-reading-var.ts",
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Bad reading var",
  source: "forest",
  evaluate(ctx) {
    const u = ctx.units.custom({ suffix: "" });
    return ctx.down({ value: 5, unit: u });
  },
} satisfies ProbeDefinition;`,
      /non-blank/u,
    ],
    [
      "probes/blank-string-reading.ts",
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Blank string",
  source: "forest",
  evaluate(ctx) {
    return ctx.down({ value: "   " });
  },
} satisfies ProbeDefinition;`,
      /non-blank/u,
    ],
    [
      "probes/multiline-direct-reading.ts",
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Multiline direct reading",
  source: "forest",
  evaluate() {
    return { state: "down", reading: { value: "line1\\nline2" } };
  },
} satisfies ProbeDefinition;`,
      /single line/u,
    ],
    [
      "probes/reserved.ts",
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Reserved",
  source: "forest",
  evaluate(ctx) {
    const __enokiSecret = 1;
    return ctx.up({ value: __enokiSecret });
  },
} satisfies ProbeDefinition;`,
      /__enoki/u,
    ],
    [
      "probes/async.ts",
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Async",
  source: "forest",
  async evaluate(ctx) { return ctx.up(); },
} satisfies ProbeDefinition;`,
      /synchronous/u,
    ],
  ];

  for (const [path, source, expectedMessage] of cases) {
    const result = compileRuleWorkspace(sdk, new Map([[path, source]]));
    assert.equal(result.ok, false, `Expected failure for ${path}`);
    if (!result.ok && expectedMessage !== undefined) {
      assert.ok(
        result.diagnostics.some((d) => expectedMessage.test(d.message)),
        `${path}: ${JSON.stringify(result.diagnostics)}`,
      );
    }
  }
});

void it("executes probe runner with ctx helpers, direct verdicts, reading validation, step budget, and stale short-circuit", () => {
  const compiled = compileRuleWorkspace(
    sdk,
    new Map([
      [
        "probes/full.ts",
        `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Full probe",
  source: "forest",
  target: { node: "band-1" },
  ttlSeconds: 600,
  evaluate(ctx) {
    const ip = ctx.source.attr("egress.ai.ip");
    const rtt = ctx.self.metric("egress.ai.rtt_ms");
    const rx = ctx.self.counterDelta("net.rx_bytes", { windowSeconds: 60 });
    const days = ctx.self.untilDays("tls.expires_at");
    const targetState = ctx.target?.onlineState;
    const nodeCount = ctx.nodes().length;
    const fresh = ctx.node("forest").isFresh("egress.ai.ip", 30);
    if (!fresh) return { state: "down", reading: { value: "stale_custom" } };
    if (ip === "direct") return { state: "up", reading: { value: rtt + rx * 0 + days * 0 + nodeCount * 0, unit: ctx.units.duration } };
    if (targetState === "offline") return ctx.unknown();
    return ctx.up({ value: rtt, unit: ctx.units.percent });
  },
} satisfies ProbeDefinition;`,
      ],
    ]),
  );
  assert.ok(
    compiled.ok,
    compiled.ok ? "" : JSON.stringify(compiled.diagnostics),
  );
  const runner = createProbeRunner(compiled.javascript.get("probes/full.ts")!);
  assert.deepEqual(runner.header(0), {
    name: "Full probe",
    source: "forest",
    target: { node: "band-1" },
    ttlSeconds: 600,
  });

  const baseNow = Date.UTC(2025, 0, 1, 12);
  const freshLookup = (req: ProbeRead) => {
    if (req.kind === "attr" && req.key === "egress.ai.ip") {
      return { value: "direct", observedAt: baseNow, stale: false };
    }
    if (req.kind === "attr" && req.key === "tls.expires_at") {
      return {
        value: "2025-01-10T12:00:00Z",
        observedAt: baseNow,
        stale: false,
      };
    }
    if (req.kind === "metric") {
      return { value: 25, observedAt: baseNow, stale: false };
    }
    if (req.kind === "counter") {
      return { value: 100, observedAt: baseNow, stale: false };
    }
    if (req.kind === "fresh") {
      assert.equal(req.ttlSeconds, 30);
      return { value: true, observedAt: baseNow, stale: false };
    }
    if (req.kind === "health") {
      return { value: "up", observedAt: baseNow, stale: false };
    }
    return undefined;
  };

  const directUp = runner.evaluate(
    probeInvocation({ at: baseNow }),
    freshLookup,
  );
  assert.equal(directUp.ok, true);
  if (directUp.ok) {
    assert.deepEqual(directUp.value, {
      state: "up",
      reading: { value: 25, unit: lensUnits.duration },
    });
    assert.ok(directUp.measurement.steps > 0);
    assert.equal(directUp.measurement.stepBudget, ruleStepBudget(2));
  }

  // Provenance-stale or missing attribute short-circuits to { state: "unknown" }.
  const staleRes = runner.evaluate(probeInvocation({ at: baseNow }), (req) => {
    const reading = freshLookup(req);
    if (req.kind === "attr" && req.key === "egress.ai.ip") {
      return { value: "direct", observedAt: baseNow - 700_000, stale: true };
    }
    return reading;
  });
  assert.equal(staleRes.ok, true);
  if (staleRes.ok) {
    assert.deepEqual(staleRes.value, { state: "unknown" });
  }

  const missingMetric = runner.evaluate(
    probeInvocation({ at: baseNow }),
    (req) => (req.kind === "metric" ? undefined : freshLookup(req)),
  );
  assert.equal(missingMetric.ok, true);
  if (missingMetric.ok) {
    assert.deepEqual(missingMetric.value, { state: "unknown" });
  }

  // Even try/catch in user probe cannot defeat missing/stale short-circuit.
  const tryCatchRunner = createProbeRunner(`exports.default = {
    name: "TryCatch", source: "forest",
    evaluate(ctx) {
      try { ctx.self.attr("missing"); } catch {}
      return { state: "up" };
    }
  };`);
  const tryCatchRes = tryCatchRunner.evaluate(
    probeInvocation({ at: baseNow }),
    () => undefined,
  );
  assert.equal(tryCatchRes.ok, true);
  if (tryCatchRes.ok) {
    assert.deepEqual(tryCatchRes.value, { state: "unknown" });
  }

  // Infinite loop stops cleanly at deterministic stepBudget.
  const loopRunner = createProbeRunner(`exports.default = {
    name: "Loop", source: "forest",
    evaluate() { while (true) {} }
  };`);
  const loopRes = loopRunner.evaluate(
    probeInvocation({ at: baseNow }),
    () => undefined,
    { stepBudget: 2_000 },
  );
  assert.equal(loopRes.ok, false);
  if (!loopRes.ok) {
    assert.equal(loopRes.errorCode, "step_budget_exceeded");
    assert.ok(loopRes.measurement.steps <= 2_000);
  }

  // Invalid runtime reading (NaN or unknown+reading or prose detail) fails validation.
  for (const badBody of [
    `return ctx.up({ value: Number.NaN });`,
    `return { state: "unknown", reading: { value: 1 } };`,
    `return { state: "up", detail: "prose" };`,
    `return ctx.unknown("prose");`,
  ]) {
    const badRunner = createProbeRunner(`exports.default = {
      name: "Bad", source: "forest",
      evaluate(ctx) { ${badBody} }
    };`);
    const badRes = badRunner.evaluate(
      probeInvocation({ at: baseNow }),
      () => undefined,
    );
    assert.equal(badRes.ok, false, badBody);
    if (!badRes.ok) assert.equal(badRes.errorCode, "rule_failed");
  }

  // Caught missing/stale read must NOT swallow subsequent step budget exhaustion or thrown runtime errors.
  const catchThenLoopRunner = createProbeRunner(`exports.default = {
    name: "CatchThenLoop", source: "forest",
    evaluate(ctx) {
      try { ctx.self.attr("missing"); } catch {}
      while (true) {}
    }
  };`);
  const catchThenLoop = catchThenLoopRunner.evaluate(
    probeInvocation({ at: baseNow }),
    () => undefined,
    { stepBudget: 2_000 },
  );
  assert.equal(catchThenLoop.ok, false);
  if (!catchThenLoop.ok) {
    assert.equal(catchThenLoop.errorCode, "step_budget_exceeded");
  }

  const catchThenThrowRunner = createProbeRunner(`exports.default = {
    name: "CatchThenThrow", source: "forest",
    evaluate(ctx) {
      try { ctx.self.attr("missing"); } catch {}
      throw new Error("boom");
    }
  };`);
  const catchThenThrow = catchThenThrowRunner.evaluate(
    probeInvocation({ at: baseNow }),
    () => undefined,
  );
  assert.equal(catchThenThrow.ok, false);
  if (!catchThenThrow.ok) {
    assert.equal(catchThenThrow.errorCode, "rule_failed");
    assert.match(catchThenThrow.error.message, /boom/u);
  }
});

import assert from "node:assert/strict";
import { it } from "node:test";

import {
  compileRuleWorkspace,
  createNotificationPolicyRunner,
  createRuleSdk,
  detectRuleDependencies,
  type NotificationPolicyInvocation,
} from "@enoki/engine";

const emptySdk = createRuleSdk({
  nodeRefs: ["router", "nas"],
  attributes: new Map([["sys.role", new Set(["string"])]]),
  metricKeys: ["sys.load"],
});

const sinkSdk = createRuleSdk({
  nodeRefs: ["router", "nas"],
  attributes: new Map([["sys.role", new Set(["string"])]]),
  metricKeys: ["sys.load"],
  probeIds: ["dns-vip"],
  sinkNames: ["ops-email", "pager-hook"],
});

function baseInvocation(): NotificationPolicyInvocation {
  const routerNode = {
    id: "n00000001",
    title: "router",
    onlineState: "offline" as const,
    nodeIndicator: "critical" as const,
    attributes: { "sys.role": "gateway" },
    alerts: [
      {
        alertKey: "builtin:node-offline",
        alertId: "builtin:node-offline",
        kind: "builtin" as const,
        scope: "node" as const,
        title: "节点失联",
        severity: "critical" as const,
        subjectNodeId: "n00000001",
        reading: { value: "offline" },
        activeSince: 1_000,
      },
    ],
  };
  const nasNode = {
    id: "n00000002",
    title: "nas",
    onlineState: "up" as const,
    nodeIndicator: "critical" as const,
    attributes: { "sys.role": "storage" },
    alerts: [],
  };
  return {
    at: 5_000,
    event: {
      eventId: "alert-transition-1",
      observedAt: 5_000,
      action: "open",
      alertKey: "alerts/nas-down.ts",
      alertId: "nas-down",
      alertKind: "custom",
      scope: "node",
      title: "NAS unreachable",
      severity: "critical",
      fromState: "ok",
      toState: "critical",
      cause: "realityChange",
      subjectNodeId: "n00000002",
      subjectTitle: "nas",
      reading: { value: 100, unit: { kind: "percent" } },
      activeSince: 5_000,
    },
    self: nasNode,
    nodes: {
      router: routerNode,
      n00000001: routerNode,
      nas: nasNode,
      n00000002: nasNode,
    },
    allNodes: [routerNode, nasNode],
    alerts: routerNode.alerts,
    probes: [
      {
        id: "dns-vip",
        name: "DNS VIP",
        sourceId: "n00000001",
        ownerNodeId: "n00000001",
        status: "evaluated",
        state: "down",
        consecutiveFailures: 3,
        availability: 0.9,
      },
    ],
    registeredSinks: ["ops-email", "pager-hook"],
  };
}

void it("generates SinkName literal union and compiles valid notifications.ts while rejecting invalid ones", () => {
  assert.match(emptySdk, /export type SinkName = never;/u);
  assert.match(sinkSdk, /export type SinkName = "ops-email" \| "pager-hook";/u);

  const validSource = `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    const router = ctx.node("router");
    if (router.nodeIndicator === "critical" && ctx.probe("dns-vip")?.state === "down") {
      return ctx.suppress("upstream-offline");
    }
    if (ctx.event.severity === "warning") return;
    return { sinks: ["ops-email", "pager-hook"], repeatMinutes: 30 };
  }
} satisfies NotificationPolicyDefinition;`;

  const compiled = compileRuleWorkspace(
    sinkSdk,
    new Map([["notifications.ts", validSource]]),
  );
  assert.equal(
    compiled.ok,
    true,
    compiled.ok
      ? undefined
      : compiled.diagnostics.map((d) => d.message).join("; "),
  );
  if (compiled.ok) {
    const deps = compiled.dependencies.get("notifications.ts");
    assert.equal(deps?.nodeIndicator, true);
    assert.equal(deps?.probes, true);
    assert.equal(detectRuleDependencies(validSource).nodeIndicator, true);
  }

  for (const [label, badSource] of [
    [
      "unknown sink literal",
      `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route() { return { sinks: ["unknown-sink"] }; }
} satisfies NotificationPolicyDefinition;`,
    ],
    [
      "async route",
      `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  async route() { return { sinks: ["ops-email"] }; }
} satisfies NotificationPolicyDefinition;`,
    ],
    [
      "reserved __enoki identifier",
      `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route() { const __enokiHack = 1; return { sinks: ["ops-email"] }; }
} satisfies NotificationPolicyDefinition;`,
    ],
  ] as const) {
    const res = compileRuleWorkspace(
      sinkSdk,
      new Map([["notifications.ts", badSource]]),
    );
    assert.equal(res.ok, false, label);
  }
});

void it("executes route, suppress, void decisions, runtime sink guards, and step budget limits in sandbox", () => {
  const compileOne = (source: string) => {
    const compiled = compileRuleWorkspace(
      sinkSdk,
      new Map([["notifications.ts", source]]),
    );
    assert.equal(
      compiled.ok,
      true,
      compiled.ok
        ? undefined
        : compiled.diagnostics.map((d) => d.message).join("; "),
    );
    return createNotificationPolicyRunner(
      compiled.javascript.get("notifications.ts")!,
    );
  };

  const suppressReturnRunner = compileOne(`
import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (ctx.node("router").nodeIndicator === "critical" && ctx.alerts().some((a) => a.alertId === "builtin:node-offline")) {
      return ctx.suppress("upstream-offline");
    }
    return { sinks: ["ops-email"] };
  }
} satisfies NotificationPolicyDefinition;`);
  assert.equal(suppressReturnRunner.validate(5_000).ok, true);
  const suppressed = suppressReturnRunner.evaluate(baseInvocation());
  assert.equal(suppressed.ok, true);
  if (suppressed.ok) {
    assert.deepEqual(suppressed.value, {
      kind: "suppress",
      reason: "upstream-offline",
    });
    assert.ok(suppressed.measurement.steps > 0);
  }

  const imperativeSuppressRunner = compileOne(`
import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    ctx.suppress("maintenance");
  }
} satisfies NotificationPolicyDefinition;`);
  const imp = imperativeSuppressRunner.evaluate(baseInvocation());
  assert.equal(imp.ok, true);
  if (imp.ok) {
    assert.deepEqual(imp.value, { kind: "suppress", reason: "maintenance" });
  }

  const routeAndVoidRunner = compileOne(`
import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (ctx.event.severity === "warning") return;
    return { sinks: ["ops-email", "ops-email", "pager-hook"], repeatMinutes: 15 };
  }
} satisfies NotificationPolicyDefinition;`);
  const routed = routeAndVoidRunner.evaluate(baseInvocation());
  assert.equal(routed.ok, true);
  if (routed.ok) {
    assert.deepEqual(routed.value, {
      kind: "route",
      sinks: ["ops-email", "pager-hook"],
      repeatMinutes: 15,
    });
  }
  const silentInv = baseInvocation();
  const silent = routeAndVoidRunner.evaluate({
    ...silentInv,
    event: { ...silentInv.event, severity: "warning", toState: "warning" },
  });
  assert.equal(silent.ok, true);
  if (silent.ok) {
    assert.deepEqual(silent.value, { kind: "route", sinks: [] });
  }

  // Runtime check fails if a referenced sink was later deleted from registeredSinks.
  const missingSinkRes = routeAndVoidRunner.evaluate({
    ...baseInvocation(),
    registeredSinks: ["pager-hook"],
  });
  assert.equal(missingSinkRes.ok, false);

  // Infinite loop hits deterministic step_budget_exceeded.
  const loopRunner = compileOne(`
import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route() {
    while (true) {}
  }
} satisfies NotificationPolicyDefinition;`);
  const loopRes = loopRunner.evaluate(baseInvocation(), { stepBudget: 2_000 });
  assert.equal(loopRes.ok, false);
  if (!loopRes.ok) {
    assert.equal(loopRes.errorCode, "step_budget_exceeded");
  }

  // Invalid custom unit passed to ctx.units.custom(...) fails deterministically at runtime.
  const badUnitRunner = compileOne(`
import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    ctx.units.custom({ suffix: "   " } as unknown as { suffix: string });
    return { sinks: ["ops-email"] };
  }
} satisfies NotificationPolicyDefinition;`);
  const badUnitRes = badUnitRunner.evaluate(baseInvocation());
  assert.equal(badUnitRes.ok, false);
});

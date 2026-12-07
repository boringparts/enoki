import assert from "node:assert/strict";
import { it } from "node:test";

import {
  compileRuleWorkspace,
  createProbeRunner,
  createRuleSdk,
  detectRuleDependencies,
} from "@enoki/engine";

void it("type-checks rules against the supplied catalog and locates errors in the author's source", () => {
  const sdk = createRuleSdk({
    nodeRefs: ["router"],
    attributes: new Map([["sys.cores", new Set(["number"])]]),
    metricKeys: [],
  });
  const path = "probes/cores.ts";
  const valid = `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Cores", source: "router", ttlSeconds: 30,
  evaluate(ctx) {
    return ctx.up({ value: ctx.self.attr("sys.cores").toFixed(0) });
  },
} satisfies ProbeDefinition;`;
  const compiled = compileRuleWorkspace(sdk, new Map([[path, valid]]));
  assert.ok(compiled.ok);
  assert.ok(compiled.javascript.get(path));

  const invalid = valid.replace("toFixed(0)", "toUpperCase()");
  const rejected = compileRuleWorkspace(sdk, new Map([[path, invalid]]));
  assert.ok(!rejected.ok);
  assert.equal(rejected.diagnostics.length, 1);
  const [diagnostic] = rejected.diagnostics;
  assert.equal(diagnostic?.path, path);
  assert.equal(diagnostic.line, 5);
  assert.match(diagnostic.message, /toUpperCase.*number/);
});

void it("rejects multi-card array lenses and missing static headers at compile time", () => {
  const sdk = createRuleSdk({
    nodeRefs: ["router"],
    attributes: new Map(),
    metricKeys: ["sys.load_1m"],
  });
  const path = "lenses/load.ts";
  const single = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  title: "Load",
  project(ctx) {
    const load = ctx.self.metric("sys.load_1m");
    return load === undefined ? ctx.insufficient() : ctx.stat({ value: load.toFixed(2) });
  },
} satisfies LensDefinition;`;
  const ok = compileRuleWorkspace(sdk, new Map([[path, single]]));
  assert.ok(ok.ok, ok.ok ? "" : JSON.stringify(ok.diagnostics));

  const multiCard = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  title: "Load",
  project(ctx) {
    return [ctx.stat({ value: "1" })];
  },
} satisfies LensDefinition;`;
  const rejectedArray = compileRuleWorkspace(sdk, new Map([[path, multiCard]]));
  assert.ok(!rejectedArray.ok);
  assert.equal(rejectedArray.diagnostics[0]?.path, path);

  const missingHeader = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  project(ctx) {
    return ctx.stat({ value: 1 });
  },
};`;
  const rejectedHeader = compileRuleWorkspace(
    sdk,
    new Map([[path, missingHeader]]),
  );
  assert.ok(!rejectedHeader.ok);
  assert.equal(rejectedHeader.diagnostics[0]?.path, path);
});

void it("records static cross-layer dependencies for host-prepared snapshots", () => {
  const sdk = createRuleSdk({
    nodeRefs: ["router"],
    attributes: new Map(),
    metricKeys: [],
  });
  const selfOnly = compileRuleWorkspace(
    sdk,
    new Map([
      [
        "lenses/self-state.ts",
        `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node", kind: "stat", title: "State",
  project(ctx) { return ctx.stat({ value: ctx.self.nodeIndicator }); },
} satisfies LensDefinition;`,
      ],
    ]),
  );
  assert.ok(selfOnly.ok);
  if (selfOnly.ok) {
    assert.deepEqual(selfOnly.dependencies.get("lenses/self-state.ts"), {
      probes: false,
      alerts: false,
      nodeIndicator: true,
    });
  }

  const allNodes = compileRuleWorkspace(
    sdk,
    new Map([
      [
        "lenses/all-states.ts",
        `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global", kind: "stat", title: "States",
  project(ctx) {
    const down = ctx.nodes().filter((node) => node.nodeIndicator === "critical" || node.alerts().length > 0).length;
    return ctx.stat({ value: down });
  },
} satisfies LensDefinition;`,
      ],
    ]),
  );
  assert.ok(allNodes.ok);
  if (allNodes.ok) {
    assert.deepEqual(allNodes.dependencies.get("lenses/all-states.ts"), {
      probes: false,
      alerts: true,
      nodeIndicator: true,
    });
  }

  const unrelated = compileRuleWorkspace(
    sdk,
    new Map([
      [
        "lenses/load.ts",
        `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node", kind: "stat", title: "Load",
  project(ctx) { return ctx.stat({ value: 1 }); },
} satisfies LensDefinition;`,
      ],
    ]),
  );
  assert.ok(unrelated.ok);
  if (unrelated.ok)
    assert.deepEqual(unrelated.dependencies.get("lenses/load.ts"), {
      probes: false,
      alerts: false,
      nodeIndicator: false,
    });

  const destructured = detectRuleDependencies(`
export default {
  scope: "node", kind: "stat", title: "Destructured",
  project(ctx: any) {
    const { probes, alerts, nodeIndicator } = ctx;
    return ctx.stat({ value: String([probes, alerts, nodeIndicator].length) });
  },
};`);
  assert.deepEqual(destructured, {
    probes: true,
    alerts: true,
    nodeIndicator: true,
  });

  const destructuredProbes = detectRuleDependencies(`
export default {
  scope: "node", kind: "stat", title: "Destructured probes",
  project(ctx: any) {
    const { ["probes"]: currentProbes } = ctx;
    return ctx.stat({ value: currentProbes.length });
  },
};`);
  assert.deepEqual(destructuredProbes, {
    probes: true,
    alerts: false,
    nodeIndicator: false,
  });

  const dynamicSelfAccess = detectRuleDependencies(`
export default {
  scope: "node", kind: "stat", title: "Dynamic self",
  project(ctx: any) {
    const k = "nodeIndicator";
    return ctx.stat({ value: String(ctx.self[k]) });
  },
};`);
  assert.deepEqual(dynamicSelfAccess, {
    probes: true,
    alerts: true,
    nodeIndicator: true,
  });

  const dynamicCtxAccess = detectRuleDependencies(`
export default {
  scope: "node", kind: "stat", title: "Dynamic ctx",
  project(ctx: any) {
    const k = "probes";
    return ctx.stat({ value: String(ctx[k]) });
  },
};`);
  assert.deepEqual(dynamicCtxAccess, {
    probes: true,
    alerts: true,
    nodeIndicator: true,
  });

  const helperSelfParam = compileRuleWorkspace(
    sdk,
    new Map([
      [
        "lenses/peer-helper.ts",
        `import type { LensDefinition } from "@enoki/sdk";
function isCritical(self: { nodeIndicator: string }) {
  return self.nodeIndicator === "critical";
}
export default {
  scope: "node", kind: "stat", title: "Peer helper",
  project(ctx) {
    return ctx.stat({ value: ctx.nodes().filter(isCritical).length });
  },
} satisfies LensDefinition;`,
      ],
    ]),
  );
  assert.ok(helperSelfParam.ok);
  if (helperSelfParam.ok) {
    assert.deepEqual(
      helperSelfParam.dependencies.get("lenses/peer-helper.ts"),
      {
        probes: false,
        alerts: false,
        nodeIndicator: true,
      },
    );
  }

  const regexIndex = compileRuleWorkspace(
    sdk,
    new Map([
      [
        "lenses/regex-index.ts",
        `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node", kind: "stat", title: "Regex index",
  project(ctx) {
    const { self } = ctx;
    const match = /^(.+)$/u.exec(self.id)?.[1] ?? "none";
    return ctx.stat({ value: match });
  },
} satisfies LensDefinition;`,
      ],
    ]),
  );
  assert.ok(regexIndex.ok);
  if (regexIndex.ok) {
    assert.deepEqual(regexIndex.dependencies.get("lenses/regex-index.ts"), {
      probes: false,
      alerts: false,
      nodeIndicator: false,
    });
  }
});

void it("compiles pure-data unit presets, bucketed bidirectional series, table units, and comparison blocks while rejecting mode and invalid directions", () => {
  const sdk = createRuleSdk({
    nodeRefs: ["router", "nas"],
    attributes: new Map(),
    metricKeys: ["net.eth0.rx_bytes", "net.eth0.tx_bytes", "sys.mem_used"],
  });

  const validFiles = new Map([
    [
      "lenses/network.ts",
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "series",
  id: "net",
  title: "Network",
  project(ctx) {
    return ctx.series({
      unit: ctx.units.bitsPerSec,
      windowSeconds: 7 * 86_400,
      bucketSeconds: 3600,
      relation: "bidirectional",
      capacity: 1_000_000_000,
      lines: [
        { label: "RX", node: ctx.self.id, metricKey: "net.eth0.rx_bytes", transform: "rate", scale: 8, direction: "in" },
        { label: "TX", node: ctx.self.id, metricKey: "net.eth0.tx_bytes", transform: "delta", scale: 8, direction: "out" },
      ],
    });
  },
} satisfies LensDefinition;`,
    ],
    [
      "lenses/disk.ts",
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "meter",
  id: "disk",
  title: "Disk",
  project(ctx) {
    return ctx.meter({ current: 100, max: 200, unit: ctx.units.bytes });
  },
} satisfies LensDefinition;`,
    ],
    [
      "lenses/rates-table.ts",
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "table",
  id: "rates-table",
  title: "Rates",
  project(ctx) {
    return ctx.table({
      columns: [
        { key: "node", label: "Node" },
        { key: "rx", label: "RX", unit: ctx.units.bytesPerSec },
      ],
      rows: [{ node: "router", rx: 1024 }],
    });
  },
} satisfies LensDefinition;`,
    ],
    [
      "lenses/mem-compare.ts",
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "comparison",
  id: "mem-compare",
  title: "Memory",
  project(ctx) {
    return ctx.comparison({
      unit: ctx.units.custom({ base: 1024, units: ["B", "KiB", "MiB"] }),
      composition: "parts",
      total: 4096,
      items: [{ label: "router", value: 1024 }],
    });
  },
} satisfies LensDefinition;`,
    ],
    [
      "lenses/nic-compare.ts",
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "comparison",
  id: "nic-compare",
  title: "NICs",
  project(ctx) {
    return ctx.comparison({
      unit: ctx.units.duration,
      fields: [
        { key: "rx", label: "RX", direction: "in" },
        { key: "tx", label: "TX", direction: "out" },
      ],
      items: [{ label: "eth0", values: { rx: 10, tx: 20 }, total: 30 }],
    });
  },
} satisfies LensDefinition;`,
    ],
  ]);

  const compiled = compileRuleWorkspace(sdk, validFiles);
  assert.ok(
    compiled.ok,
    compiled.ok ? "" : JSON.stringify(compiled.diagnostics),
  );

  for (const [label, source] of [
    [
      "series.mode",
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "series",
  title: "Bad",
  project(ctx) {
    return ctx.series({
      mode: "area",
      lines: [{ label: "RX", node: ctx.self.id, metricKey: "net.eth0.rx_bytes" }],
    });
  },
} satisfies LensDefinition;`,
    ],
    [
      "meter.displayCurrent",
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "meter",
  title: "Bad meter",
  project(ctx) {
    return ctx.meter({ current: 1, max: 2, displayCurrent: "1" });
  },
} satisfies LensDefinition;`,
    ],
    [
      "bidirectional missing direction",
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "series",
  title: "Bad bi",
  project(ctx) {
    return ctx.series({
      unit: ctx.units.bitsPerSec,
      relation: "bidirectional",
      lines: [{ label: "RX", node: ctx.self.id, metricKey: "net.eth0.rx_bytes" }],
    });
  },
} satisfies LensDefinition;`,
    ],
    [
      "non-bidirectional with direction",
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "series",
  title: "Bad indep",
  project(ctx) {
    return ctx.series({
      unit: ctx.units.bitsPerSec,
      relation: "parts",
      lines: [{ label: "RX", node: ctx.self.id, metricKey: "net.eth0.rx_bytes", direction: "in" }],
    });
  },
} satisfies LensDefinition;`,
    ],
    [
      "comparison mismatched field keys",
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "comparison",
  title: "Bad comp",
  project(ctx) {
    return ctx.comparison({
      fields: [{ key: "rx", label: "RX" }],
      items: [{ label: "eth0", values: { tx: 1 } }],
    });
  },
} satisfies LensDefinition;`,
    ],
  ] as const) {
    const rejected = compileRuleWorkspace(
      sdk,
      new Map([["lenses/bad.ts", source]]),
    );
    assert.equal(rejected.ok, false, `Expected compile rejection for ${label}`);
  }

  const badProbeUnit = compileRuleWorkspace(
    sdk,
    new Map([
      [
        "probes/bad-unit.ts",
        `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Bad unit",
  source: "router",
  evaluate(ctx) {
    const spec = { suffix: "ms", extra: 1 };
    return ctx.up({ value: 1, unit: ctx.units.custom(spec) });
  }
} satisfies ProbeDefinition;`,
      ],
    ]),
  );
  assert.equal(badProbeUnit.ok, false);
  if (!badProbeUnit.ok) {
    assert.match(
      badProbeUnit.diagnostics[0]?.message ?? "",
      /^Unexpected unit format property/u,
    );
  }
});

void it("rejects reserved __enoki identifiers and keeps marker strings and braceless arrow loops instrumented", () => {
  const sdk = createRuleSdk({
    nodeRefs: ["router"],
    attributes: new Map(),
    metricKeys: [],
  });

  for (const [label, snippet] of [
    ["var declaration", "var __enokiCharge: unknown = Number;"],
    ["const block shadowing", "{ const __enokiCharge = Number; }"],
    [
      "parameter",
      "function f(__enokiCharge: unknown) { return __enokiCharge; }",
    ],
    [
      "destructuring binding",
      "const { __enokiCharge } = { __enokiCharge: 1 };",
    ],
    [
      "property access",
      "const x = (ctx as unknown as { __enokiRead: unknown }).__enokiRead;",
    ],
  ] as const) {
    const rejected = compileRuleWorkspace(
      sdk,
      new Map([
        [
          "probes/shadow.ts",
          `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Shadow", source: "router", ttlSeconds: 30,
  evaluate(ctx) {
    ${snippet}
    return ctx.up();
  },
} satisfies ProbeDefinition;`,
        ],
      ]),
    );
    assert.equal(rejected.ok, false, `Expected rejection for ${label}`);
    if (!rejected.ok) {
      assert.equal(rejected.diagnostics[0]?.path, "probes/shadow.ts");
      assert.match(rejected.diagnostics[0]?.message ?? "", /__enoki/u);
    }
  }

  const markerCompiled = compileRuleWorkspace(
    sdk,
    new Map([
      [
        "probes/marker.ts",
        `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Marker", source: "router", ttlSeconds: 30,
  evaluate() {
    const marker = "/*@enoki:instrumented*/";
    if (marker.length > 0) while (true) {}
    return { state: "up" };
  },
} satisfies ProbeDefinition;`,
      ],
    ]),
  );
  assert.ok(markerCompiled.ok);
  if (markerCompiled.ok) {
    const runner = createProbeRunner(
      markerCompiled.javascript.get("probes/marker.ts")!,
    );
    const execution = runner.evaluate(
      {
        at: 120_000,
        self: { id: "router", title: "Router", onlineState: "up" },
        target: null,
        nodes: {},
        allNodes: [],
        ttlSeconds: 30,
      },
      () => undefined,
    );
    assert.equal(execution.ok, false);
    if (!execution.ok) {
      assert.equal(execution.errorCode, "step_budget_exceeded");
    }
  }

  const bracelessCompiled = compileRuleWorkspace(
    sdk,
    new Map([
      [
        "probes/braceless.ts",
        `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Braceless", source: "router", ttlSeconds: 30,
  evaluate(ctx) {
    let f: (() => number) | undefined;
    while (false) f = () => 1;
    let i = 0;
    while (i++ < 1) f = () => 9;
    return ctx.up({ value: String(f?.()) });
  },
} satisfies ProbeDefinition;`,
      ],
    ]),
  );
  assert.ok(bracelessCompiled.ok);
  if (bracelessCompiled.ok) {
    const runner = createProbeRunner(
      bracelessCompiled.javascript.get("probes/braceless.ts")!,
    );
    const execution = runner.evaluate(
      {
        at: 120_000,
        self: { id: "router", title: "Router", onlineState: "up" },
        target: null,
        nodes: {},
        allNodes: [],
        ttlSeconds: 30,
      },
      () => undefined,
    );
    assert.equal(execution.ok, true);
    if (execution.ok && execution.value.state === "up") {
      assert.equal(execution.value.reading?.value, "9");
    }
  }
});

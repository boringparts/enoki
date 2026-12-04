import assert from "node:assert/strict";
import { it } from "node:test";

import { compileRuleWorkspace, createRuleSdk } from "@enoki/engine";

void it("type-checks rules against the supplied catalog and locates errors in the author's source", () => {
  const sdk = createRuleSdk({
    nodeRefs: ["router"],
    attributes: new Map([["sys.cores", new Set(["number"])]]),
    metricKeys: [],
  });
  const path = "checks/cores.ts";
  const valid = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Cores", source: "router", ttlSeconds: 30,
  evaluate(ctx) {
    return ctx.up(ctx.self.attr("sys.cores").toFixed(0));
  },
} satisfies CheckDefinition;`;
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
    return ctx.stat({ id: "load", title: "Load", value: "1" });
  },
};`;
  const rejectedHeader = compileRuleWorkspace(
    sdk,
    new Map([[path, missingHeader]]),
  );
  assert.ok(!rejectedHeader.ok);
  assert.equal(rejectedHeader.diagnostics[0]?.path, path);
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
      capacity: { value: 1_000_000_000, label: "1G" },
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
    return ctx.meter({ current: 100, max: 200, unit: ctx.units.bytes, detail: "50% free" });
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
        { key: "rx", label: "RX", unit: ctx.units.bytesPerSec, align: "right" },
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
      unit: { base: 1024, units: ["B", "KiB", "MiB"] },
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
      unit: "count",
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
      unit: "count",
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
});

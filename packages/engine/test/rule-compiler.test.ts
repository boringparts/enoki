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

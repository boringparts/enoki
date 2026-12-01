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

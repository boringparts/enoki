import assert from "node:assert/strict";
import { it } from "node:test";

import { compileRuleWorkspace, createRuleSdk } from "@enoki/engine";
import ts from "typescript";

const sdk = createRuleSdk({
  nodeRefs: ["router"],
  attributes: new Map([
    ["sys.hostname", new Set(["string"])],
    ["sys.cores", new Set(["number"])],
  ]),
  metricKeys: ["sys.uptime_seconds", "sys.load_1m"],
});

function completionsAt(source: string, marker: string): string[] {
  const files = new Map([
    ["/workspace/.enoki/sdk.d.ts", sdk],
    ["/workspace/probes/probe.ts", source],
  ]);
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => [...files.keys()],
    getScriptVersion: () => "1",
    getScriptSnapshot: (fileName) => {
      const text = files.get(fileName);
      return text === undefined
        ? undefined
        : ts.ScriptSnapshot.fromString(text);
    },
    getCurrentDirectory: () => "/workspace",
    getCompilationSettings: () => ({
      target: ts.ScriptTarget.ES2024,
      module: ts.ModuleKind.Node16,
      moduleResolution: ts.ModuleResolutionKind.Node16,
      lib: ["lib.es2024.d.ts"],
      types: [],
      strict: true,
    }),
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    fileExists: (fileName) => files.has(fileName),
    readFile: (fileName) => files.get(fileName),
  };
  const service = ts.createLanguageService(host);
  const position = source.indexOf(marker);
  assert.notEqual(position, -1, `Missing marker ${marker}`);
  return (
    service
      .getCompletionsAtPosition("/workspace/probes/probe.ts", position, {})
      ?.entries.map(({ name }) => name) ?? []
  );
}

void it("suggests observed attribute and metric keys on probe and lens readers", () => {
  const probe = `import type { ProbeNodeReader } from "@enoki/sdk";
declare const ctx: { self: ProbeNodeReader };
ctx.self.attr("ATTR");
ctx.self.metric("METRIC");
ctx.self.counterDelta("COUNTER", { windowSeconds: 60 });
ctx.self.isFresh("FRESH");
`;
  assert.deepEqual(completionsAt(probe, "ATTR").toSorted(), [
    "sys.cores",
    "sys.hostname",
  ]);
  assert.deepEqual(completionsAt(probe, "METRIC").toSorted(), [
    "sys.load_1m",
    "sys.uptime_seconds",
  ]);
  assert.deepEqual(completionsAt(probe, "COUNTER").toSorted(), [
    "sys.load_1m",
    "sys.uptime_seconds",
  ]);
  assert.deepEqual(completionsAt(probe, "FRESH").toSorted(), [
    "sys.cores",
    "sys.hostname",
    "sys.load_1m",
    "sys.uptime_seconds",
  ]);

  const lens = `import type { LensNodeReader } from "@enoki/sdk";
declare const ctx: { self: LensNodeReader };
ctx.self.attr("ATTR");
ctx.self.counterDelta("COUNTER", { windowSeconds: 60 });
`;
  assert.deepEqual(completionsAt(lens, "ATTR").toSorted(), [
    "sys.cores",
    "sys.hostname",
  ]);
  assert.deepEqual(completionsAt(lens, "COUNTER").toSorted(), [
    "sys.load_1m",
    "sys.uptime_seconds",
  ]);
});

void it("narrows observed keys and still accepts unknown keys on probe and lens readers", () => {
  const source = `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Reader surface", source: "router", ttlSeconds: 30,
  evaluate(ctx) {
    const hostname: string = ctx.self.attr("sys.hostname");
    const cores: number = ctx.self.attr("sys.cores");
    const unknownAttr: unknown = ctx.self.attr("sys.unobserved_attribute");
    const metric: number = ctx.self.metric("sys.uptime_seconds");
    const single: number = ctx.self.counterDelta("sys.load_1m", { windowSeconds: 60 });
    const list: number = ctx.self.counterDelta(
      ["sys.load_1m", "sys.unobserved_counter"],
      { windowSeconds: 60 },
    );
    const reset: number = ctx.self.counterDelta("sys.load_1m", {
      monthlyResetDayAttr: "sys.unobserved_reset_day",
    });
    const freshAttr: boolean = ctx.self.isFresh("sys.hostname");
    const freshMetric: boolean = ctx.self.isFresh("sys.load_1m");
    const freshUnknown: boolean = ctx.self.isFresh("sys.unobserved_fresh");
    return ctx.up({ value: [hostname, cores, unknownAttr, metric, single, list, reset, freshAttr, freshMetric, freshUnknown].length });
  },
} satisfies ProbeDefinition;`;
  const compiled = compileRuleWorkspace(
    sdk,
    new Map([["probes/reader.ts", source]]),
  );
  assert.ok(
    compiled.ok,
    compiled.ok ? "" : JSON.stringify(compiled.diagnostics),
  );

  const lens = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  title: "Reader surface",
  project(ctx) {
    const hostname: string | undefined = ctx.self.attr("sys.hostname");
    const unknownAttr: unknown = ctx.self.attr("sys.unobserved_attribute");
    const metric: number | undefined = ctx.self.metric("sys.uptime_seconds");
    const single: number | undefined = ctx.self.counterDelta("sys.load_1m", { windowSeconds: 60 });
    const list: number | undefined = ctx.self.counterDelta(
      ["sys.load_1m", "sys.unobserved_counter"],
      { windowSeconds: 60 },
    );
    const stamp: number | undefined = ctx.self.timestamp("sys.unobserved_timestamp");
    return ctx.stat({ value: [hostname, unknownAttr, metric, single, list, stamp].length });
  },
} satisfies LensDefinition;`;
  const lensCompiled = compileRuleWorkspace(
    sdk,
    new Map([["lenses/reader.ts", lens]]),
  );
  assert.ok(
    lensCompiled.ok,
    lensCompiled.ok ? "" : JSON.stringify(lensCompiled.diagnostics),
  );

  const widened = source.replace(
    'const cores: number = ctx.self.attr("sys.cores");',
    'const cores: string = ctx.self.attr("sys.cores");',
  );
  const rejected = compileRuleWorkspace(
    sdk,
    new Map([["probes/reader.ts", widened]]),
  );
  assert.equal(rejected.ok, false);
  assert.match(rejected.ok ? "" : rejected.diagnostics[0]!.message, /string/u);
});

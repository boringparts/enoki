import assert from "node:assert/strict";
import { it } from "node:test";

import { createLensRunner, type LensContext } from "@enoki/engine";

const nodeContext: LensContext = {
  path: "lenses/router-load.ts",
  self: {
    id: "n00000001",
    title: "router",
    onlineState: "up",
    nodeCheckState: "up",
  },
  nodes: [
    {
      id: "n00000001",
      title: "router",
      onlineState: "up",
      nodeCheckState: "up",
    },
  ],
  refs: { router: "n00000001", n00000001: "n00000001" },
};

const globalContext: LensContext = {
  path: "lenses/proxy-regions.ts",
  self: undefined,
  nodes: [
    {
      id: "n00000001",
      title: "router",
      onlineState: "up",
      nodeCheckState: "up",
    },
    {
      id: "n00000002",
      title: "proxy-2",
      onlineState: "up",
      nodeCheckState: "up",
    },
  ],
  refs: {
    router: "n00000001",
    n00000001: "n00000001",
    "proxy-2": "n00000002",
    n00000002: "n00000002",
  },
};

function lens(definition: string) {
  return createLensRunner(`exports.default = ${definition};`);
}

void it("reads the static header and projects a single block with stable blockId", () => {
  const runner = lens(`{
    scope: "node",
    kind: "stat",
    id: "load",
    title: "Router load",
    project(ctx) {
      const value = ctx.self.metric("sys.load_1m");
      if (value === undefined) return ctx.insufficient();
      return ctx.stat({ value: value.toFixed(2) });
    }
  }`);
  assert.deepEqual(runner.header(0), {
    scope: "node",
    kind: "stat",
    id: "load",
    title: "Router load",
  });
  const available = runner.project(1000, nodeContext, () => ({
    value: 1.5,
    observedAt: 1000,
    stale: false,
  }));
  assert.equal(available.status, "available");
  assert.equal(available.lensId, "router-load");
  assert.equal(
    available.blockId,
    '["lenses/router-load.ts","n00000001","load"]',
  );
  assert.equal(available.title, "Router load");
  assert.deepEqual(available.block, {
    lensId: "router-load",
    blockId: '["lenses/router-load.ts","n00000001","load"]',
    kind: "stat",
    title: "Router load",
    value: "1.50",
    stale: false,
  });

  const insufficient = runner.project(1000, nodeContext, () => undefined);
  assert.equal(insufficient.status, "insufficient");
  assert.equal(insufficient.blockId, available.blockId);
  assert.equal(insufficient.kind, "stat");
  assert.equal(insufficient.title, "Router load");
});

void it("supports multi-row tables and multi-line series inside a single card", () => {
  const tableRunner = lens(`{
    scope: "global",
    kind: "table",
    id: "proxy-regions",
    title: "Proxy regions",
    project(ctx) {
      return ctx.table({
        columns: [
          { key: "proxy", label: "Proxy" },
          { key: "v4", label: "IPv4" },
        ],
        rows: [
          { proxy: "proxy-1", v4: "JP" },
          { proxy: "proxy-2", v4: "SG" },
        ],
      });
    }
  }`);
  const tableResult = tableRunner.project(1000, globalContext, () => undefined);
  assert.equal(tableResult.status, "available");
  assert.equal(tableResult.block.kind, "table");
  assert.equal(tableResult.block.rows.length, 2);

  const seriesRunner = lens(`{
    scope: "global",
    kind: "series",
    title: "Proxy traffic",
    project(ctx) {
      return ctx.series({
        unit: "bytes",
        lines: [
          { label: "RX", node: "proxy-2", metricKey: "net.lan0.rx_bytes", transform: "cumulative_delta" },
          { label: "TX", node: "proxy-2", metricKey: "net.lan0.tx_bytes", transform: "cumulative_delta" },
        ],
      });
    }
  }`);
  const seriesResult = seriesRunner.project(
    1000,
    { ...globalContext, path: "lenses/proxy-traffic.ts" },
    () => ({ value: 10, observedAt: 1000, stale: false }),
  );
  assert.equal(seriesResult.status, "available");
  assert.equal(seriesResult.block.kind, "series");
  assert.equal(seriesResult.block.lines.length, 2);
  assert.equal(
    seriesResult.blockId,
    '["lenses/proxy-traffic.ts",null,"proxy-traffic"]',
  );
  assert.deepEqual(seriesResult.presentedMetrics, [
    { nodeId: "n00000002", key: "net.lan0.rx_bytes" },
    { nodeId: "n00000002", key: "net.lan0.tx_bytes" },
  ]);

  const retiredSeriesRunner = lens(`{
    scope: "global",
    kind: "series",
    title: "Retired series",
    project(ctx) {
      return ctx.series({
        unit: "s",
        lines: [{ label: "Old", node: "retired", metricKey: "sys.uptime_seconds" }],
      });
    }
  }`);
  const retiredResult = retiredSeriesRunner.project(
    1000,
    {
      ...globalContext,
      path: "lenses/retired-series.ts",
      refs: { ...globalContext.refs, retired: null },
    },
    () => undefined,
  );
  assert.equal(retiredResult.status, "not_applicable");
  assert.equal(
    retiredResult.blockId,
    '["lenses/retired-series.ts",null,"retired-series"]',
  );
});

void it("rejects dynamic multi-card arrays, forged returns, and header mismatches in the sandbox", () => {
  const multiCard = lens(`{
    scope: "node",
    kind: "stat",
    title: "Multi",
    project(ctx) {
      return [ctx.stat({ value: "1" }), ctx.stat({ value: "2" })];
    }
  }`);
  assert.throws(
    () => multiCard.project(1000, nodeContext, () => undefined),
    /single result/u,
  );

  const forged = lens(`{
    scope: "node",
    kind: "stat",
    title: "Forged",
    project() {
      return { kind: "stat", blockId: "x", title: "Forged", value: "1", stale: false };
    }
  }`);
  assert.throws(
    () => forged.project(1000, nodeContext, () => undefined),
    /single result/u,
  );

  const wrongKind = lens(`{
    scope: "node",
    kind: "stat",
    title: "Mismatch",
    project(ctx) {
      return ctx.meter({ current: 1, max: 2 });
    }
  }`);
  assert.throws(
    () => wrongKind.project(1000, nodeContext, () => undefined),
    /Lens kind is stat, not meter/u,
  );

  const wrongTitle = lens(`{
    scope: "node",
    kind: "stat",
    title: "Expected",
    project(ctx) {
      return ctx.stat({ title: "Different", value: "1" });
    }
  }`);
  assert.throws(
    () => wrongTitle.project(1000, nodeContext, () => undefined),
    /title must match/u,
  );
});

void it("interrupts a runaway lens projection at the 50ms sandbox limit", () => {
  const runaway = lens(`{
    scope: "global",
    kind: "stat",
    title: "Runaway",
    project() {
      while (true) {}
    }
  }`);
  assert.throws(
    () => runaway.project(1000, globalContext, () => undefined),
    /50ms limit/u,
  );
});

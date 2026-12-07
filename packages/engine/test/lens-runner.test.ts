import assert from "node:assert/strict";
import { it } from "node:test";

import {
  createLensRunner,
  type LensContext,
  type LensRead,
} from "@enoki/engine";

type LensObservations = Omit<LensContext, "header">;

const nodeContext: LensObservations = {
  path: "lenses/router-load.ts",
  self: {
    id: "n00000001",
    title: "router",
    onlineState: "up",
    nodeIndicator: "healthy",
  },
  nodes: [
    {
      id: "n00000001",
      title: "router",
      onlineState: "up",
      nodeIndicator: "healthy",
    },
  ],
  refs: { router: "n00000001", n00000001: "n00000001" },
};

const globalContext: LensObservations = {
  path: "lenses/proxy-regions.ts",
  self: undefined,
  nodes: [
    {
      id: "n00000001",
      title: "router",
      onlineState: "up",
      nodeIndicator: "healthy",
    },
    {
      id: "n00000002",
      title: "proxy-2",
      onlineState: "up",
      nodeIndicator: "healthy",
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
  const runner = createLensRunner(`exports.default = ${definition};`);
  return {
    header: runner.header,
    project(
      at: number,
      context: LensObservations,
      read: Parameters<typeof runner.project>[2],
    ) {
      const execution = runner.project(
        at,
        { ...context, header: runner.header(0) },
        read,
      );
      if (!execution.ok) throw execution.error;
      return execution.value;
    },
  };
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
        unit: ctx.units.bytes,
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

  const retiredSeriesRunner = lens(`{
    scope: "global",
    kind: "series",
    title: "Retired series",
    project(ctx) {
      return ctx.series({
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

void it("rejects dynamic multi-card arrays, forged returns, and a mismatched block kind in the sandbox", () => {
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
});

void it("interrupts a runaway lens projection at the deterministic step budget", () => {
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
    /step budget/u,
  );
});

void it("tracks per-read provenance and windows across metric, counter, and list readers", () => {
  const provenance = {
    observerId: "router",
    collectorId: "builtin:network",
    collectorVersion: "1.2.3",
    observedAt: 1000,
  };
  const diskRunner = lens(`{
    scope: "node",
    kind: "meter",
    id: "disk",
    title: "Disk",
    project(ctx) {
      const total = ctx.self.metric("sys.disk_total_bytes");
      const used = ctx.self.metric("sys.disk_used_bytes");
      if (total === undefined || used === undefined) return ctx.insufficient();
      return ctx.meter({ current: used, max: total, unit: ctx.units.bytes });
    }
  }`);
  const missingPartner = diskRunner.project(1000, nodeContext, (req) =>
    req.kind === "metric" && req.key === "sys.disk_total_bytes"
      ? { value: 1000, observedAt: 1000, stale: false, provenance }
      : undefined,
  );
  assert.equal(missingPartner.status, "insufficient");
  if (missingPartner.status === "insufficient") {
    assert.deepEqual(missingPartner.inputs, [
      {
        nodeId: "n00000001",
        kind: "metric",
        key: "sys.disk_total_bytes",
        stale: false,
        provenance,
      },
    ]);
  }

  const partialDisk = diskRunner.project(1000, nodeContext, (req) => {
    if (req.kind === "metric" && req.key === "sys.disk_total_bytes")
      return { value: 1000, observedAt: 1000, stale: false, provenance };
    return undefined;
  });
  assert.equal(partialDisk.status, "insufficient");

  const partialMeterRunner = lens(`{
    scope: "node",
    kind: "meter",
    id: "disk-partial",
    title: "Disk partial",
    project(ctx) {
      const total = ctx.self.metric("sys.disk_total_bytes");
      const used = ctx.self.metric("sys.disk_used_bytes");
      if (total !== undefined && used === undefined) {
        return ctx.insufficient({ max: total, unit: ctx.units.bytes });
      }
      if (total === undefined || used === undefined) return ctx.insufficient();
      return ctx.meter({ current: used, max: total, unit: ctx.units.bytes });
    }
  }`);
  const partialWithMax = partialMeterRunner.project(1000, nodeContext, (req) =>
    req.kind === "metric" && req.key === "sys.disk_total_bytes"
      ? { value: 1000, observedAt: 1000, stale: false, provenance }
      : undefined,
  );
  assert.equal(partialWithMax.status, "insufficient");

  const counterRunner = lens(`{
    scope: "node",
    kind: "stat",
    id: "traffic",
    title: "Traffic",
    project(ctx) {
      const sum = ctx.self.counterDelta(["net.rx", "net.tx"], { windowSeconds: 60 });
      if (sum === undefined) return ctx.stat({ value: "0" });
      return ctx.stat({ value: String(sum) });
    }
  }`);
  const partnerMissingCounter = counterRunner.project(
    1000,
    nodeContext,
    (req) =>
      req.kind === "counter" && req.key === "net.rx"
        ? {
            value: 50,
            observedAt: 1000,
            stale: false,
            provenance,
            window: { from: -59_000, to: 1000 },
          }
        : undefined,
  );
  assert.equal(partnerMissingCounter.status, "available");
  if (partnerMissingCounter.status === "available") {
    assert.deepEqual(partnerMissingCounter.inputs, [
      {
        nodeId: "n00000001",
        kind: "counter",
        key: "net.rx",
        stale: false,
        provenance,
        window: { from: -59_000, to: 1000 },
      },
    ]);
  }

  const listRunner = lens(`{
    scope: "node",
    kind: "stat",
    id: "list-read",
    title: "List",
    project(ctx) {
      const items = ctx.self.listMetrics("sys.");
      return ctx.stat({ value: String(items[0]?.value ?? 0) });
    }
  }`);
  const listResult = listRunner.project(1000, nodeContext, (req) =>
    req.kind === "list"
      ? [
          {
            key: "sys.load_1m",
            kind: "gauge",
            unit: "count",
            value: 2,
            observedAt: 1000,
            observerId: "router",
            collectorId: "builtin:system",
            granularity: "raw",
            stale: false,
            provenance,
          },
        ]
      : undefined,
  );
  assert.equal(listResult.status, "available");
  if (listResult.status === "available") {
    assert.deepEqual(listResult.inputs, [
      {
        nodeId: "n00000001",
        kind: "metric",
        key: "sys.load_1m",
        stale: false,
        provenance,
      },
    ]);
  }
});

void it("reads pre-injected nodeIndicator, active alerts, and probe snapshots with zero nested callbacks", () => {
  const preInjectedContext: LensObservations = {
    path: "lenses/pre-injected-layers.ts",
    self: {
      id: "n00000001",
      title: "router",
      onlineState: "up",
      nodeIndicator: "warning",
      alerts: [
        {
          alertKey: "builtin:collector-error",
          alertId: "builtin:collector-error",
          kind: "builtin",
          scope: "node",
          title: "采集器报错",
          severity: "warning",
          subjectNodeId: "n00000001",
          activeSince: 500,
        },
      ],
    },
    nodes: [
      {
        id: "n00000001",
        title: "router",
        onlineState: "up",
        nodeIndicator: "warning",
      },
      {
        id: "n00000002",
        title: "nas",
        onlineState: "offline",
        nodeIndicator: "critical",
      },
    ],
    refs: { router: "n00000001", nas: "n00000002" },
    probes: [
      {
        id: "lan-dns",
        name: "LAN DNS",
        sourceId: "n00000001",
        ownerNodeId: "n00000001",
        status: "evaluated",
        state: "up",
        consecutiveFailures: 0,
        availability: 1,
      },
    ],
    alerts: [
      {
        alertKey: "builtin:collector-error",
        alertId: "builtin:collector-error",
        kind: "builtin",
        scope: "node",
        title: "采集器报错",
        severity: "warning",
        subjectNodeId: "n00000001",
        activeSince: 500,
      },
      {
        alertKey: "builtin:node-offline",
        alertId: "builtin:node-offline",
        kind: "builtin",
        scope: "node",
        title: "节点失联",
        severity: "critical",
        subjectNodeId: "n00000002",
        activeSince: 400,
      },
    ],
  };
  const requested: string[] = [];
  const layerReader = lens(`{
    scope: "node",
    kind: "stat",
    id: "layer-reader",
    title: "Layer reader",
    project(ctx) {
      const selfInd = ctx.self.nodeIndicator;
      const peerInd = ctx.nodes()[1].nodeIndicator;
      const selfAlerts = ctx.self.alerts().length;
      const allAlerts = ctx.alerts().length;
      const dns = ctx.probe("lan-dns")?.state ?? "missing";
      const count = ctx.probes().length;
      return ctx.stat({ value: [selfInd, peerInd, selfAlerts, allAlerts, dns, count].join("/") });
    }
  }`);
  const outcome = layerReader.project(1000, preInjectedContext, (req) => {
    requested.push(`${req.kind}:${req.nodeId}`);
    return undefined;
  });
  assert.equal(outcome.status, "available");
  if (outcome.status === "available" && outcome.block.kind === "stat") {
    assert.equal(outcome.block.value, "warning/critical/1/2/up/1");
  }
  assert.deepEqual(requested, []);
});

void it("validates UnitFormat presets, rejects visual fields and invalid series options, and evaluates comparison lenses with provenance", () => {
  const provenance = {
    observerId: "router",
    collectorId: "builtin:system",
    collectorVersion: "1.0.0",
    observedAt: 1000,
  };

  const unitsRunner = lens(`{
    scope: "node",
    kind: "meter",
    id: "disk",
    title: "Disk",
    project(ctx) {
      try {
        ctx.units.bytes.kind = "volts";
      } catch {
        // Strict mode throws when assigning to a frozen preset.
      }
      return ctx.meter({
        current: 512,
        max: 1024,
        unit: ctx.units.bytes,
      });
    }
  }`);
  const meterOut = unitsRunner.project(1000, nodeContext, () => undefined);
  assert.equal(meterOut.status, "available");
  if (meterOut.status === "available" && meterOut.block.kind === "meter") {
    assert.deepEqual(meterOut.block.unit, { kind: "bytes" });
  }

  for (const [label, body, pattern] of [
    [
      "mode field",
      `{ scope: "node", kind: "series", title: "S", project(ctx) { return ctx.series({ mode: "area", lines: [{ label: "A", node: ctx.self.id, metricKey: "k" }] }); } }`,
      /mode/u,
    ],
    [
      "displayCurrent field",
      `{ scope: "node", kind: "meter", title: "M", project(ctx) { return ctx.meter({ current: 1, max: 2, displayCurrent: "1" }); } }`,
      /displayCurrent|Unexpected/u,
    ],
    [
      "non-integer bucketSeconds",
      `{ scope: "node", kind: "series", title: "S", project(ctx) { return ctx.series({ bucketSeconds: 1.5, lines: [{ label: "A", node: ctx.self.id, metricKey: "k" }] }); } }`,
      /bucketSeconds/u,
    ],
    [
      "bucketSeconds > windowSeconds",
      `{ scope: "node", kind: "series", title: "S", project(ctx) { return ctx.series({ windowSeconds: 60, bucketSeconds: 120, lines: [{ label: "A", node: ctx.self.id, metricKey: "k" }] }); } }`,
      /bucketSeconds/u,
    ],
    [
      "windowSeconds > 365 days",
      `{ scope: "node", kind: "series", title: "S", project(ctx) { return ctx.series({ windowSeconds: 366 * 86400, lines: [{ label: "A", node: ctx.self.id, metricKey: "k" }] }); } }`,
      /windowSeconds/u,
    ],
    [
      "non-positive scale",
      `{ scope: "node", kind: "series", title: "S", project(ctx) { return ctx.series({ lines: [{ label: "A", node: ctx.self.id, metricKey: "k", scale: 0 }] }); } }`,
      /scale/u,
    ],
    [
      "bidirectional missing direction",
      `{ scope: "node", kind: "series", title: "S", project(ctx) { return ctx.series({ relation: "bidirectional", lines: [{ label: "A", node: ctx.self.id, metricKey: "k" }] }); } }`,
      /direction/u,
    ],
    [
      "independent with direction",
      `{ scope: "node", kind: "series", title: "S", project(ctx) { return ctx.series({ relation: "independent", lines: [{ label: "A", node: ctx.self.id, metricKey: "k", direction: "in" }] }); } }`,
      /direction/u,
    ],
    [
      "invalid UnitFormat steps",
      `{ scope: "node", kind: "meter", title: "M", project(ctx) { return ctx.meter({ current: 1, max: 2, unit: { kind: "custom", steps: [[10, "a"], [5, "b"]] } }); } }`,
      /steps/u,
    ],
  ] as const) {
    assert.throws(
      () => lens(body).project(1000, nodeContext, () => undefined),
      pattern,
      `Expected runtime error for ${label}`,
    );
  }

  const comparisonRunner = lens(`{
    scope: "global",
    kind: "comparison",
    id: "mem-breakdown",
    title: "Memory breakdown",
    project(ctx) {
      const router = ctx.nodes()[0];
      const used = router?.metric("sys.mem_used");
      const total = router?.metric("sys.mem_total");
      if (used !== undefined && total === undefined) {
        return ctx.insufficient({
          unit: ctx.units.bytes,
          composition: "parts",
          items: [{ label: "Used", value: used }],
        });
      }
      if (used === undefined || total === undefined) return ctx.insufficient();
      return ctx.comparison({
        unit: ctx.units.bytes,
        composition: "parts",
        total,
        items: [{ label: "Used", value: used }],
      });
    }
  }`);

  const partialComp = comparisonRunner.project(1000, globalContext, (req) =>
    req.kind === "metric" && req.key === "sys.mem_used"
      ? { value: 256, observedAt: 500, stale: true, provenance }
      : undefined,
  );
  assert.equal(partialComp.status, "insufficient");
  if (partialComp.status === "insufficient") {
    assert.equal(partialComp.stale, true);
    assert.deepEqual(partialComp.partial?.items, [
      { label: "Used", value: 256 },
    ]);
    assert.equal(partialComp.inputs?.[0]?.provenance?.observerId, "router");
  }

  const fullComp = comparisonRunner.project(1000, globalContext, (req) =>
    req.kind === "metric"
      ? {
          value: req.key === "sys.mem_used" ? 256 : 1024,
          observedAt: 1000,
          stale: false,
          provenance,
        }
      : undefined,
  );
  assert.equal(fullComp.status, "available");
  if (fullComp.status === "available" && fullComp.block.kind === "comparison") {
    assert.equal(fullComp.block.composition, "parts");
    assert.equal(fullComp.block.total, 1024);
    assert.deepEqual(fullComp.block.items, [{ label: "Used", value: 256 }]);
  }
});

void it("marks series lines that target the projected self node as relative reads", () => {
  const peer = {
    id: "n00000002",
    title: "peer",
    onlineState: "up",
    nodeIndicator: "healthy",
  } as const;
  const context: LensObservations = {
    ...nodeContext,
    nodes: [...nodeContext.nodes, peer],
    refs: {
      ...nodeContext.refs,
      peer: "n00000002",
      n00000002: "n00000002",
    },
  };
  const reads: Array<Pick<LensRead, "nodeId" | "relative">> = [];
  const read = (request: LensRead) => {
    reads.push({ nodeId: request.nodeId, relative: request.relative });
    return { value: 1, observedAt: 1000, stale: false };
  };

  const available = lens(`{
    scope: "node",
    kind: "series",
    title: "Self series",
    project(ctx) {
      return ctx.series({
        lines: [
          { label: "Self", node: ctx.self.id, metricKey: "sys.load_1m" },
          { label: "Peer", node: "peer", metricKey: "sys.load_1m" },
        ],
      });
    }
  }`).project(1000, context, read);
  assert.equal(available.status, "available");
  assert.deepEqual(reads, [
    { nodeId: "n00000001", relative: true },
    { nodeId: "n00000002", relative: false },
  ]);

  reads.length = 0;
  const partial = lens(`{
    scope: "node",
    kind: "series",
    title: "Self partial",
    project(ctx) {
      return ctx.insufficient({
        lines: [
          { label: "Self", node: ctx.self.id, metricKey: "sys.load_1m" },
        ],
      });
    }
  }`).project(1000, context, read);
  assert.equal(partial.status, "insufficient");
  assert.deepEqual(reads, [{ nodeId: "n00000001", relative: true }]);
});

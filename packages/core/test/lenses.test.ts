import assert from "node:assert/strict";
import { it } from "node:test";

import {
  buildEmptySeriesBuckets,
  createSeriesBucketAggregator,
  formatUnitValue,
  lensBlockOutcomeSchema,
  lensResultsCollectionSchema,
  lensUnits,
  nodeSurfaceSchema,
  projectLensSurface,
  projectMetricWindowSurface,
  projectNodeSurface,
  projectTopologySurface,
  seriesPoints,
  unitFormatSchema,
  unobservedAddressNode,
  viewBlockSchema,
  type LensBlockOutcome,
  type MetricWindow,
} from "@enoki/core";

void it("validates batch lens results, input windows, and optional surface lens outcomes", () => {
  const availableOutcome: LensBlockOutcome = {
    status: "available",
    lensId: "billing-traffic",
    blockId: '["lenses/billing-traffic.ts","n00000001","traffic"]',
    scope: "node",
    nodeId: "n00000001",
    kind: "meter",
    title: "月度流量",
    block: {
      lensId: "billing-traffic",
      blockId: '["lenses/billing-traffic.ts","n00000001","traffic"]',
      kind: "meter",
      title: "月度流量",
      current: 0,
      max: 1000,
      ratio: 0,
      unit: lensUnits.bytes,
      stale: false,
    },
    inputs: [
      {
        nodeId: "n00000001",
        kind: "counter",
        key: "net.lan0.rx_bytes",
        stale: false,
        window: { from: 100, to: 1000 },
        provenance: {
          observerId: "router",
          collectorId: "builtin:network",
          collectorVersion: "1.0.0",
          observedAt: 950,
        },
      },
    ],
  };
  const failedOutcome: LensBlockOutcome = {
    status: "failed",
    lensId: "broken",
    blockId: '["lenses/broken.ts","n00000001","broken"]',
    scope: "node",
    nodeId: "n00000001",
    kind: "stat",
    title: "Broken",
    errorCode: "lens_evaluation_failed",
    error: "Boom",
  };
  const collection = lensResultsCollectionSchema.parse({
    at: 1000,
    scope: "node",
    versionScope: "current",
    items: [availableOutcome, failedOutcome],
  });
  assert.equal(collection.items.length, 2);

  const node = projectNodeSurface(
    unobservedAddressNode("n00000001", {
      address: "192.0.2.1",
      scopeKey: "global",
    }),
  );
  const parsedNode = nodeSurfaceSchema.parse({
    ...node,
    lensOutcomes: [availableOutcome, failedOutcome],
  });
  assert.equal(parsedNode.lensOutcomes?.length, 2);

  const parsedGlobalCollection = lensResultsCollectionSchema.parse({
    at: 1000,
    scope: "global",
    versionScope: "current",
    items: [
      {
        status: "insufficient",
        lensId: "proxy-traffic",
        blockId: '["lenses/proxy-traffic.ts",null,"proxy-traffic"]',
        scope: "global",
        kind: "series",
        title: "灾备代理流量",
        stale: false,
        partial: {
          unit: lensUnits.bytes,
          lines: [
            {
              label: "接收",
              nodeId: "n00000001",
              metricKey: "net.lan0.rx_bytes",
              transform: "cumulative_delta",
            },
          ],
        },
        inputs: [],
      },
    ],
  });
  assert.equal(parsedGlobalCollection.items[0]?.status, "insufficient");
});

void it("keeps non-available and global lens outcomes on single-track projected surfaces", () => {
  const baseNode = unobservedAddressNode("n00000001", {
    address: "192.0.2.1",
    scopeKey: "global",
  });
  const topology = projectTopologySurface({
    at: 1000,
    nodes: [baseNode],
    lanScopes: [],
    links: [],
  });
  const insufficientOutcome: LensBlockOutcome = {
    status: "insufficient",
    lensId: "disk",
    blockId: '["lenses/disk.ts","n00000001","disk"]',
    scope: "node",
    nodeId: "n00000001",
    kind: "meter",
    title: "根分区",
    stale: false,
    inputs: [
      {
        nodeId: "n00000001",
        kind: "metric",
        key: "sys.disk_total_bytes",
        stale: false,
      },
    ],
  };
  const globalOutcome: LensBlockOutcome = {
    status: "failed",
    lensId: "global-health",
    blockId: '["lenses/global-health.ts",null,"global-health"]',
    scope: "global",
    kind: "stat",
    title: "Global",
    errorCode: "lens_evaluation_failed",
    error: "Boom",
  };
  const projected = projectLensSurface(topology, [
    {
      nodeId: "n00000001",
      outcomes: [insufficientOutcome],
    },
    {
      outcomes: [globalOutcome],
    },
  ]);
  assert.equal(projected.topology.nodes[0]?.lensOutcomes?.length, 1);
  assert.equal(projected.globalOutcomes?.length, 1);
});

void it("validates and formats declarative UnitFormat rules and lensUnits presets", () => {
  for (const valid of [
    lensUnits.percent,
    lensUnits.custom({ suffix: "req/s" }),
    lensUnits.bytes,
    lensUnits.bytesPerSec,
    lensUnits.bitsPerSec,
    lensUnits.duration,
  ]) {
    assert.equal(unitFormatSchema.safeParse(valid).success, true);
  }
  for (const invalid of [
    { kind: "custom", base: 1, units: ["B"] },
    { kind: "custom", base: 0, units: ["B"] },
    { kind: "custom", base: Number.POSITIVE_INFINITY, units: ["B"] },
    { kind: "custom", base: 1024, units: [] },
    { kind: "custom", steps: [] },
    { kind: "custom", steps: [[0, "ms"]] },
    {
      kind: "custom",
      steps: [
        [60, "min"],
        [60, "h"],
      ],
    },
    {
      kind: "custom",
      steps: [
        [60, "min"],
        [30, "s"],
      ],
    },
    { kind: "custom", base: 1024, units: ["B"], extra: true },
  ]) {
    assert.equal(unitFormatSchema.safeParse(invalid).success, false);
  }

  assert.equal(formatUnitValue(0, lensUnits.bytes), "0 B");
  assert.equal(formatUnitValue(-0, lensUnits.bytes), "0 B");
  assert.equal(formatUnitValue(1536, lensUnits.bytes), "1.5 KiB");
  assert.equal(formatUnitValue(-2048, lensUnits.bytes), "-2 KiB");
  assert.equal(formatUnitValue(1_500_000, lensUnits.bitsPerSec), "1.5 Mbit/s");
  assert.equal(formatUnitValue(0.5, lensUnits.duration), "0.5 毫秒");
  assert.equal(formatUnitValue(90_000, lensUnits.duration), "1 分钟 30 秒");
  assert.equal(formatUnitValue(86_400_000, lensUnits.duration), "1 天");
  assert.equal(formatUnitValue(42, lensUnits.percent), "42%");
  assert.equal(
    formatUnitValue(12.345, lensUnits.custom({ suffix: "req/s" })),
    "12.35 req/s",
  );
  assert.equal(formatUnitValue(12), "12");
  assert.equal(formatUnitValue(Number.NaN, lensUnits.bytes), "—");
  assert.equal(
    formatUnitValue(Date.UTC(2025, 0, 1, 12, 0), lensUnits.timestamp),
    "2025年1月1日 12:00 UTC",
  );
  assert.equal(
    formatUnitValue(Date.UTC(2025, 0, 1, 0, 0), lensUnits.timestamp),
    "2025年1月1日",
  );
  const rawWindowSurface = projectMetricWindowSurface(
    "n1",
    {
      key: "net.eth0.rx_bytes",
      kind: "counter",
      unit: "bytes",
      from: 0,
      to: 30_000,
      status: "available",
      latestAt: 30_000,
      segments: [],
      gaps: [],
    },
    30_000,
    false,
  );
  assert.deepEqual(rawWindowSurface.series.unit, lensUnits.bytes);
  assert.equal(rawWindowSurface.series.stale, false);
});

void it("validates pure-data meter, table, bucketed series, and comparison block contracts", () => {
  const validMeter = viewBlockSchema.safeParse({
    kind: "meter",
    blockId: "m1",
    title: "Disk",
    current: 512,
    max: 1024,
    ratio: 0.5,
    unit: lensUnits.bytes,
    stale: false,
  });
  assert.equal(validMeter.success, true);

  assert.equal(
    viewBlockSchema.safeParse({
      kind: "meter",
      blockId: "m2",
      title: "Disk",
      current: 512,
      max: 1024,
      ratio: 0.5,
      displayCurrent: "512 B",
      stale: false,
    }).success,
    false,
  );

  assert.equal(
    viewBlockSchema.safeParse({
      kind: "table",
      blockId: "t1",
      title: "Traffic",
      columns: [
        { key: "iface", label: "Interface" },
        { key: "rx", label: "RX", unit: lensUnits.bitsPerSec },
      ],
      rows: [{ iface: "eth0", rx: 1000 }],
      stale: false,
    }).success,
    true,
  );

  const validBucketSeries = viewBlockSchema.safeParse({
    kind: "series",
    blockId: "s1",
    title: "Throughput",
    unit: lensUnits.bitsPerSec,
    windowSeconds: 7 * 86_400,
    bucketSeconds: 3600,
    relation: "bidirectional",
    capacity: 1_000_000_000,
    from: 0,
    to: 7 * 86_400_000,
    stale: false,
    lines: [
      {
        label: "RX",
        nodeId: "n00000001",
        metricKey: "net.eth0.rx_bytes",
        transform: "rate",
        scale: 8,
        direction: "in",
        status: "available",
        buckets: [[0, 3_600_000, 800]],
      },
    ],
  });
  assert.equal(validBucketSeries.success, true);

  for (const badSeries of [
    {
      kind: "series",
      blockId: "s-mode",
      title: "Mode",
      mode: "area",
      stale: false,
      lines: [{ label: "a", nodeId: "n1", metricKey: "k" }],
    },
    {
      kind: "series",
      blockId: "s-bucket-gt-win",
      title: "Bucket",
      windowSeconds: 60,
      bucketSeconds: 120,
      stale: false,
      lines: [{ label: "a", nodeId: "n1", metricKey: "k" }],
    },
    {
      kind: "series",
      blockId: "s-win-too-big",
      title: "Win",
      windowSeconds: 366 * 86_400,
      stale: false,
      lines: [{ label: "a", nodeId: "n1", metricKey: "k" }],
    },
    {
      kind: "series",
      blockId: "s-bad-scale",
      title: "Scale",
      stale: false,
      lines: [{ label: "a", nodeId: "n1", metricKey: "k", scale: 0 }],
    },
    {
      kind: "series",
      blockId: "s-missing-dir",
      title: "Bi",
      relation: "bidirectional",
      stale: false,
      lines: [{ label: "a", nodeId: "n1", metricKey: "k" }],
    },
    {
      kind: "series",
      blockId: "s-extra-dir",
      title: "Indep",
      relation: "independent",
      stale: false,
      lines: [{ label: "a", nodeId: "n1", metricKey: "k", direction: "in" }],
    },
  ]) {
    assert.equal(viewBlockSchema.safeParse(badSeries).success, false);
  }

  assert.equal(
    viewBlockSchema.safeParse({
      kind: "comparison",
      blockId: "c1",
      title: "Memory breakdown",
      unit: lensUnits.bytes,
      composition: "parts",
      total: 1024,
      items: [
        { label: "Active", value: 512 },
        { label: "Cache", value: 256 },
      ],
      stale: false,
    }).success,
    true,
  );
  assert.equal(
    viewBlockSchema.safeParse({
      kind: "comparison",
      blockId: "c2",
      title: "NIC comparison",
      unit: lensUnits.bitsPerSec,
      fields: [
        { key: "rx", label: "RX", direction: "in" },
        { key: "tx", label: "TX", direction: "out" },
      ],
      items: [{ label: "eth0", values: { rx: 100, tx: 50 }, total: 150 }],
      stale: false,
    }).success,
    true,
  );
  assert.equal(
    viewBlockSchema.safeParse({
      kind: "comparison",
      blockId: "c-bad-parts",
      title: "Bad parts",
      composition: "parts",
      items: [{ label: "A", value: -1 }],
      stale: false,
    }).success,
    false,
  );
  assert.equal(
    viewBlockSchema.safeParse({
      kind: "comparison",
      blockId: "c-bad-keys",
      title: "Bad keys",
      fields: [{ key: "rx", label: "RX" }],
      items: [{ label: "eth0", values: { tx: 1 } }],
      stale: false,
    }).success,
    false,
  );

  assert.equal(
    lensBlockOutcomeSchema.safeParse({
      status: "insufficient",
      lensId: "mem-comp",
      blockId: "c-partial",
      scope: "global",
      kind: "comparison",
      title: "Memory breakdown",
      stale: false,
      partial: {
        unit: lensUnits.bytes,
        composition: "parts",
        total: 1024,
        items: [{ label: "Active", value: 512 }],
      },
      inputs: [],
    }).success,
    true,
  );
});

void it("computes scaled unbucketed delta points and half-open bucketed aggregates across all transforms", () => {
  const baseWindow: MetricWindow = {
    key: "net.eth0.rx_bytes",
    kind: "counter",
    unit: "bytes",
    from: 0,
    to: 30_000,
    status: "available",
    latestAt: 30_000,
    delta: 300,
    segments: [
      {
        granularity: "raw",
        from: 0,
        to: 30_000,
        points: [
          { sampleRef: "a", observedAt: 0, value: 100 },
          { sampleRef: "b", observedAt: 10_000, value: 200, delta: 100 },
          { sampleRef: "c", observedAt: 30_000, value: 400, delta: 200 },
        ],
      },
    ],
    gaps: [],
  };
  assert.deepEqual(seriesPoints(baseWindow, "delta", 8), [
    [0, null],
    [10_000, 800],
    [30_000, 1600],
  ]);

  assert.deepEqual(buildEmptySeriesBuckets(1_000_000, 6_000_000, 3600), [
    [1_000_000, 2_400_000, null],
    [2_400_000, 6_000_000, null],
  ]);

  // Partial first bucket uses actual duration (1400s vs 3600s) for rate and enforces (bFrom, bTo] boundaries.
  const rateAgg = createSeriesBucketAggregator({
    from: 1_000_000,
    to: 6_000_000,
    bucketSeconds: 3600,
    kind: "counter",
    transform: "rate",
    scale: 8,
  });
  rateAgg.pushSample(1_000_000, 50, 50); // exactly at `from` -> excluded from bucket 0
  rateAgg.pushSample(2_400_000, 120, 700); // exact bTo of bucket 0 -> bucket 0 (1400s)
  rateAgg.pushSample(6_000_000, 300, 1800); // exact `to` -> bucket 1 (3600s)
  const rateResult = rateAgg.finish();
  assert.equal(rateResult.hasValues, true);
  assert.equal(rateResult.hasAnyDelta, true);
  assert.deepEqual(rateResult.buckets, [
    [1_000_000, 2_400_000, 4],
    [2_400_000, 6_000_000, 4],
  ]);

  // Cumulative delta skips gap buckets with null and continues running total across later buckets.
  const cumAgg = createSeriesBucketAggregator({
    from: 0,
    to: 30_000,
    bucketSeconds: 10,
    kind: "counter",
    transform: "cumulative_delta",
    scale: 2,
  });
  cumAgg.pushSample(5_000, 100, undefined); // isolated initial sample -> null in bucket 0 if alone
  cumAgg.pushSample(9_000, 150, 50);
  cumAgg.pushSample(25_000, 180, 30);
  assert.deepEqual(cumAgg.finish().buckets, [
    [0, 10_000, 100],
    [10_000, 20_000, null],
    [20_000, 30_000, 160],
  ]);

  // Hour summaries aggregate only when bucketSeconds >= 3600.
  const fineAgg = createSeriesBucketAggregator({
    from: 0,
    to: 7_200_000,
    bucketSeconds: 1800,
    kind: "gauge",
    transform: "raw",
  });
  fineAgg.pushHour(0, 4, 42);
  assert.equal(fineAgg.finish().hasValues, false);

  const hourAgg = createSeriesBucketAggregator({
    from: 0,
    to: 7_200_000,
    bucketSeconds: 3600,
    kind: "gauge",
    transform: "raw",
  });
  hourAgg.pushHour(0, 4, 42);
  assert.deepEqual(hourAgg.finish().buckets, [
    [0, 3_600_000, 42],
    [3_600_000, 7_200_000, null],
  ]);
});

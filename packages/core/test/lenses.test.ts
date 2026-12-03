import assert from "node:assert/strict";
import { it } from "node:test";

import {
  fallbackSeriesResponseSchema,
  lensResultsCollectionSchema,
  nodeSurfaceSchema,
  projectLensSurface,
  projectNodeSurface,
  projectTopologySurface,
  unobservedAddressNode,
  type LensCardOutcome,
} from "@enoki/core";

void it("validates batch lens results, fallback series, input windows, and optional surface lens outcomes", () => {
  const availableOutcome: LensCardOutcome = {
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
      unit: "bytes",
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
    presentedMetrics: [{ nodeId: "n00000001", key: "net.lan0.rx_bytes" }],
  };
  const failedOutcome: LensCardOutcome = {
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
    series: [],
    fallbackMetrics: [],
  });
  assert.equal(collection.items.length, 2);

  const fallback = fallbackSeriesResponseSchema.parse({
    at: 1000,
    scope: "global",
    fallbackMetrics: [],
  });
  assert.equal(fallback.scope, "global");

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
          unit: "bytes",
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
        presentedMetrics: [],
      },
    ],
    series: [],
    fallbackMetrics: [],
  });
  assert.equal(parsedGlobalCollection.items[0]?.status, "insufficient");
});

void it("keeps non-available lens outcomes on projected surfaces without marking unpresented metrics consumed", () => {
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
  const insufficientOutcome: LensCardOutcome = {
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
    presentedMetrics: [],
  };
  const projected = projectLensSurface(topology, [
    {
      nodeId: "n00000001",
      blocks: [],
      outcomes: [insufficientOutcome],
      consumed: [],
    },
  ]);
  assert.equal(projected.topology.nodes[0]?.blocks.length, 0);
  assert.equal(projected.topology.nodes[0]?.lensOutcomes?.length, 1);
  assert.equal(
    projected.consumed.get("n00000001")?.has("sys.disk_total_bytes") ?? false,
    false,
  );
});

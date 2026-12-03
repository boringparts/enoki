import assert from "node:assert/strict";
import { it } from "node:test";

import {
  decodeMetricSampleRef,
  encodeMetricSampleRef,
  metricPointResponseSchema,
  metricSampleResponseSchema,
  metricWindowSchema,
  nodeMetricsResponseSchema,
} from "@enoki/core";

void it("encodes and validates metric sample references and replay response schemas", () => {
  const ref = encodeMetricSampleRef(42, 1_735_689_600_000, "env-1", 0);
  assert.match(ref, /^ms_[A-Za-z0-9_-]+$/u);
  assert.deepEqual(decodeMetricSampleRef(ref), {
    seriesId: 42,
    observedAt: 1_735_689_600_000,
    envelopeId: "env-1",
    sampleIndex: 0,
  });

  for (const invalid of [
    "",
    "42",
    "ms_",
    "ms_not!base64",
    "ms_" + Buffer.from("{}").toString("base64url"),
    "ms_" + Buffer.from('[0,1,"env",0]').toString("base64url"),
    "ms_" + Buffer.from('[1,1.5,"env",0]').toString("base64url"),
    "ms_" + Buffer.from('[1,1,"",0]').toString("base64url"),
    "ms_" + Buffer.from('[1,1,"env",-1]').toString("base64url"),
    "ms_" + Buffer.from(' [1, 1, "env", 0] ').toString("base64url"),
  ]) {
    assert.equal(decodeMetricSampleRef(invalid), undefined, invalid);
  }

  assert.equal(
    nodeMetricsResponseSchema.safeParse({
      at: 1000,
      nodeId: "n00000001",
      billingAvailable: false,
      metrics: [{ key: "sys.load_1m", kind: "gauge", unit: "count" }],
    }).success,
    true,
  );

  assert.equal(
    metricPointResponseSchema.safeParse({
      at: 1000,
      nodeId: "n00000001",
      key: "sys.load_1m",
      kind: "gauge",
      unit: "count",
      status: "available",
      sample: {
        sampleRef: ref,
        observedAt: 900,
        value: 0,
        provenance: {
          observerId: "router",
          collectorId: "builtin:system",
          collectorVersion: "0.1.0",
          observedAt: 900,
        },
      },
    }).success,
    true,
  );

  assert.equal(
    metricPointResponseSchema.safeParse({
      at: 500,
      nodeId: "n00000001",
      key: "sys.load_1m",
      kind: "gauge",
      unit: "count",
      status: "insufficient",
      reason: "hourly_summary_only",
      retainedFrom: 0,
      hourlySummary: {
        hourFrom: 0,
        hourTo: 3_600_000,
        min: 1,
        avg: 2,
        max: 3,
      },
    }).success,
    true,
  );

  assert.equal(
    metricSampleResponseSchema.safeParse({
      nodeId: "n00000001",
      key: "net.lan0.rx_bytes",
      kind: "counter",
      unit: "bytes",
      sampleRef: ref,
      observedAt: 900,
      value: 100,
      delta: 10,
      provenance: {
        observerId: "router",
        collectorId: "builtin:network",
        collectorVersion: "",
        observedAt: 900,
      },
    }).success,
    true,
  );

  assert.equal(
    metricWindowSchema.safeParse({
      key: "sys.load_1m",
      kind: "gauge",
      unit: "count",
      from: 0,
      to: 1000,
      status: "available",
      segments: [
        {
          granularity: "raw",
          from: 900,
          to: 900,
          points: [{ observedAt: 900, value: 1 }],
        },
      ],
      gaps: [],
    }).success,
    false,
  );
});

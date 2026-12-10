import assert from "node:assert/strict";
import { it } from "node:test";

import { observationEnvelopeSchema } from "@enoki/core";

void it("requires a positive integer lease on every envelope and normalizes accepted network evidence", () => {
  const envelope = {
    observerId: "router",
    envelopeId: "poll-1",
    collectorId: "network",
    collectorVersion: "1",
    observedAt: 1,
    leaseMs: 1000,
    output: {
      topology: {
        globalAddresses: [{ address: "2001:0db8:0000::1", role: "owned" }],
      },
    },
  };
  const { output } = observationEnvelopeSchema.parse(envelope);
  assert.equal(output.topology?.globalAddresses?.[0]?.address, "2001:db8::1");
  // Pure attribute and metric envelopes carry the same provenance lease as topology.
  assert.equal(
    observationEnvelopeSchema.safeParse({
      ...envelope,
      output: { attributes: { "sys.name": "router" } },
    }).success,
    true,
  );
  assert.equal(
    observationEnvelopeSchema.safeParse({
      ...envelope,
      output: {
        metrics: [{ key: "sys.load", value: 1, unit: "count", kind: "gauge" }],
      },
    }).success,
    true,
  );
  for (const candidate of [
    { ...envelope, leaseMs: undefined },
    { ...envelope, leaseMs: 0 },
    { ...envelope, leaseMs: -1 },
    { ...envelope, leaseMs: 1.5 },
    {
      ...envelope,
      output: { attributes: { "sys.name": "router" } },
      leaseMs: undefined,
    },
    {
      ...envelope,
      output: {
        metrics: [{ key: "sys.load", value: 1, unit: "count", kind: "gauge" }],
      },
      leaseMs: 0,
    },
    { ...envelope, observedAt: 8_640_000_000_000_000 },
    {
      ...envelope,
      output: {
        topology: { globalAddresses: [{ address: "127.0.0.1", role: "self" }] },
      },
    },
    {
      ...envelope,
      output: {
        metrics: [{ key: "load", value: "42", unit: "pct", kind: "gauge" }],
      },
    },
    { ...envelope, output: { topology: { labelHint: "router" } } },
  ])
    assert.equal(observationEnvelopeSchema.safeParse(candidate).success, false);
});

void it("accepts protocol-neutral discoveries and rejects neighbor attributes and invalid contact times", () => {
  const neighbor = {
    anchors: ["discovery:device"],
    name: "Device",
    contact: { active: false, lastSeenAt: 100 },
  };
  const envelope = (peer: unknown) => ({
    observerId: "router",
    envelopeId: "discovery-1",
    collectorId: "discovery",
    collectorVersion: "1",
    observedAt: 100,
    leaseMs: 1000,
    output: { topology: { neighbors: [peer] } },
  });
  assert.equal(
    observationEnvelopeSchema.safeParse(envelope(neighbor)).success,
    true,
  );
  for (const invalid of [
    { ...neighbor, attributes: { "sys.name": "spoof" } },
    { ...neighbor, name: "two\nlines" },
    { ...neighbor, name: " " },
    { ...neighbor, contact: { active: false, lastSeenAt: -1 } },
    { ...neighbor, contact: { active: true, lastSeenAt: 101 } },
  ]) {
    assert.equal(
      observationEnvelopeSchema.safeParse(envelope(invalid)).success,
      false,
    );
  }
});

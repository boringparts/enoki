import assert from "node:assert/strict";
import { it } from "node:test";

import { observationEnvelopeSchema } from "@enoki/core";

void it("requires a finite topology lease and normalizes accepted network evidence", () => {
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
  for (const candidate of [
    { ...envelope, leaseMs: undefined },
    { ...envelope, leaseMs: 0 },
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

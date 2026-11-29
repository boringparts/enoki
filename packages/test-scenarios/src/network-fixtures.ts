import type { LanInterface, TopologyOutput } from "@enoki/core";

import type { ScenarioObservation } from "./scenario-client.ts";

const baselineLeaseMs = 600_000;
const version = "fixture-v1";

export function network(
  observerId: string,
  topology: TopologyOutput,
  options: {
    name?: string;
    role?: string;
    lifecycle?: "ephemeral";
    envelopeId?: string;
    leaseMs?: number;
  } = {},
): ScenarioObservation {
  const name = options.name ?? observerId;
  return {
    observerId,
    collectorId: "fixture:network",
    collectorVersion: version,
    envelopeId: options.envelopeId ?? "baseline",
    leaseMs: options.leaseMs ?? baselineLeaseMs,
    output: {
      attributes: {
        "sys.name": name,
        ...(options.role === undefined ? {} : { "sys.role": options.role }),
        ...(options.lifecycle === undefined
          ? {}
          : { "sys.lifecycle": options.lifecycle }),
      },
      topology,
    },
  };
}

export function lan(
  address: string,
  cidr: string,
  options: Omit<LanInterface, "address" | "cidr" | "interface"> & {
    interface?: string;
  } = {},
): LanInterface {
  return { interface: "eth0", address, cidr, ...options };
}

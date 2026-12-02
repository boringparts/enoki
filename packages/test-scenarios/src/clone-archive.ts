import { isIP } from "node:net";

import {
  moveBatch,
  type ScenarioArchive,
  type ScenarioBatch,
} from "./archive.ts";

/**
 * Copies a complete capture onto a new time axis, including recovery uploads.
 * Give each copy a distinct number and map subnet bases, hosts and gateways
 * consistently so the recorded witness pairs still identify the same LAN.
 */
export function cloneScenarioArchive(
  archive: ScenarioArchive,
  options: {
    copy: number;
    startAt: number;
    mapAddress: (address: string) => string;
  },
): ScenarioArchive {
  const { copy, startAt, mapAddress } = options;
  if (!Number.isInteger(copy) || copy < 1 || copy > 255)
    throw new RangeError("Archive copy must be between 1 and 255");
  const offset = startAt - archive.phases[0]!.batches[0]!.receivedAt;
  const macs = new Map<string, string>();
  function mac(address: string): string {
    const key = address.toLowerCase();
    const existing = macs.get(key);
    if (existing !== undefined) return existing;
    // Reserve the second octet for the copy, including unsolicited neighbor and FDB entries.
    const ordinal = macs.size.toString(16).padStart(8, "0");
    const value = [
      "02",
      copy.toString(16).padStart(2, "0"),
      ...ordinal.match(/../gu)!,
    ].join(":");
    macs.set(key, value);
    return value;
  }

  function cloneBatch(batch: ScenarioBatch): ScenarioBatch {
    // Frozen snapshots embed the same collector outputs alongside route events.
    // Walk the recorded JSON so both live and frozen observations use one map.
    return JSON.parse(
      JSON.stringify(moveBatch(batch, offset)),
      (key, value: unknown) => {
        if (Array.isArray(value)) {
          if (key === "anchors")
            return value.map((anchor: string) => anchor + "-" + copy);
          if (key === "neighbors")
            return value.map((peer: unknown) =>
              Array.isArray(peer) ? [mapAddress(peer[0]), mac(peer[1])] : peer,
            );
          if (key === "globalAddresses")
            return value.map((endpoint: unknown) =>
              typeof endpoint === "string" ? mapAddress(endpoint) : endpoint,
            );
        }
        if (typeof value !== "string") return value;
        if (key === "observerId" || key === "envelopeId")
          return value + "-" + copy;
        if (key === "sys.name" || key === "sys.hostname")
          return value + "-" + copy;
        if (key === "mac") return mac(value);
        if (key === "cidr") {
          const [network, prefix] = value.split("/");
          return mapAddress(network!) + "/" + prefix;
        }
        if (
          key === "address" ||
          key === "gatewayIp" ||
          key === "gateway" ||
          (key.includes(".") && isIP(value))
        )
          return mapAddress(value);
        return value;
      },
    );
  }
  return {
    phases: archive.phases.map(({ name, batches }) => ({
      name,
      batches: batches.map(cloneBatch),
    })),
  };
}

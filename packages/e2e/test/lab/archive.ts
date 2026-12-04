import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  archiveContract,
  readScenarioArchive,
  type NetworkScenario,
  type ScenarioArchive,
} from "@enoki/test-scenarios";

export function proxyIpv6GapAt(archive: ScenarioArchive) {
  const reset = archive.phases.find((phase) => phase.name === "counter-reset");
  for (const { body } of reset?.batches ?? []) {
    for (const sample of "envelopes" in body ? body.envelopes : [body]) {
      const attrs = sample.output.attributes;
      if (
        sample.observerId === "router" &&
        sample.collectorId === "home-probes" &&
        attrs?.["probe.proxy-2.v4.region"] === "SG" &&
        attrs["probe.proxy-2.v6.reachable"] === false
      )
        return sample.observedAt;
    }
  }
  throw new Error(
    "Expected the router to observe the IPv6-only gap during the proxy reboot",
  );
}

/** Only the refresh runner stages captures. The verification task compares against the existing archive. */
export async function verifyArchive(
  name: NetworkScenario,
  archive: ScenarioArchive,
) {
  const staging = process.env.ENOKI_CAPTURE_DIRECTORY;
  if (process.env.npm_lifecycle_event === "lab:snapshots:refresh" && staging) {
    await writeFile(join(staging, name + ".json"), JSON.stringify(archive), {
      flag: "wx",
    });
  } else
    assert.deepEqual(
      archiveContract(archive),
      archiveContract(readScenarioArchive(name)),
      name,
    );
}

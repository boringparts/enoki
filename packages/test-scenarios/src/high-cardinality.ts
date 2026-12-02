import type { ObservationEnvelope } from "@enoki/core";

import {
  archiveContract,
  networkScenarioNames,
  readScenarioArchive,
  type NetworkScenario,
  type ScenarioBatch,
} from "./archive.ts";
import { cloneScenarioArchive } from "./clone-archive.ts";
import type { NetworkScenarioContext } from "./network-scenarios.ts";
import { createScenarioClient, scenarioRequest } from "./scenario-client.ts";
import { pushScenarioRules } from "./scenario-content.ts";

const sites = {
  "hybrid-home": [1, 2, 3, 8],
  "bypass-gateway": [4, 5],
  "all-in-one": [6, 7],
} satisfies Record<NetworkScenario, number[]>;

// Keep recorded prefix lengths and address classes. Documentation IPv4 has only
// three /24s, so copies of those links get disjoint hosts and witness MACs.
function siteAddress(address: string, site: number): string {
  if (address.includes(":")) return address.replace("::", ":" + site + "::");
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some(Number.isNaN)) return address;
  if (
    octets[0] === 203 ||
    (octets[0] === 192 && octets[1] === 0) ||
    (octets[0] === 198 && octets[1] === 51)
  ) {
    if (octets[3] !== 0) octets[3] = ((octets[3]! - 1 + site * 24) % 254) + 1;
  } else octets[2] = octets[2]! + site * 16;
  return octets.join(".");
}

const hour = 3_600_000;
const quarter = hour / 4;
const month = Date.UTC(2025, 0, 20);
const inspection = Date.UTC(2025, 1, 19, 12);

/** A separate copy of the real backup interface supplies the metered traffic.
 * Keep a predecessor outside the billing window and one counter reset on
 * either side of the seven-day raw retention boundary. */
async function replayBillingCycle(
  context: NetworkScenarioContext,
  upload: (observer: string, body: ScenarioBatch["body"]) => Promise<void>,
) {
  const { phases } = cloneScenarioArchive(readScenarioArchive("hybrid-home"), {
    copy: 9,
    startAt: month - quarter,
    mapAddress: (address) => siteAddress(address, 9),
  });
  const samples = phases
    .flatMap((phase) =>
      phase.batches.flatMap(({ body }) =>
        "envelopes" in body ? body.envelopes : [body],
      ),
    )
    .filter((s) => s.observerId === "proxy-2-9");
  const system = samples.find(
    (s) => typeof s.output.attributes?.["billing.reset_day"] === "number",
  )!;
  const key = "net.lan0.rx_bytes";
  const network = samples.find((s) =>
    s.output.metrics?.some((m) => m.key === key && m.kind === "counter"),
  )!;
  context.clock.advance(month - quarter - context.clock.now());
  system.observedAt = context.clock.now();
  system.output.attributes!["billing.reset_day"] = 20;
  await upload(system.observerId, system);
  let counter = 5000;
  function reading(t: number) {
    const sample = structuredClone(network);
    sample.observedAt = t;
    sample.envelopeId += "-" + t;
    if (t === Date.UTC(2025, 1, 11)) counter = 5;
    else if (t === Date.UTC(2025, 1, 15)) counter = 3;
    else counter += 10;
    sample.output.metrics!.find((m) => m.key === key)!.value = counter;
    return sample;
  }
  await upload(network.observerId, reading(month - quarter));
  await pushScenarioRules(context, {
    "checks/backup-counter.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Backup interface counter", source: "proxy-2-9", ttlSeconds: 86400,
  evaluate(ctx) { return ctx.self.metric("net.lan0.rx_bytes") >= 0 ? ctx.up() : ctx.down("Missing counter"); },
} satisfies CheckDefinition;`,
  });
  let batch: ObservationEnvelope[] = [];
  for (let t = month; t < inspection; t += quarter) {
    batch.push(reading(t));
    if (batch.length === 16 || t === inspection - quarter) {
      context.clock.advance(t - context.clock.now());
      await upload(network.observerId, { envelopes: batch });
      batch = [];
    }
  }
  return reading(inspection);
}

/** Populate a fresh world starting on or before January 19, 2025 at 23:45 UTC.
 * Returns the February inspection time shared by API, CLI and browser journeys. */
export async function loadHighCardinalityNetwork(
  context: NetworkScenarioContext,
) {
  const client = createScenarioClient(context);
  const tokens = new Map<string, string>();
  async function upload(observer: string, body: ScenarioBatch["body"]) {
    let token = tokens.get(observer);
    if (!token) {
      token = (await client.issueEdgeToken(observer)).edgeToken;
      tokens.set(observer, token);
    }
    const response = await scenarioRequest(
      context.url,
      "POST",
      "ingest",
      token,
      body,
    );
    await response.body?.cancel();
  }

  const lastReading = await replayBillingCycle(context, upload);

  const batches: ScenarioBatch[] = [];
  const renewals = new Map<string, ObservationEnvelope>();
  for (const name of networkScenarioNames) {
    const source = readScenarioArchive(name);
    const duration =
      source.phases.at(-1)!.batches.at(-1)!.receivedAt -
      source.phases[0]!.batches[0]!.receivedAt;
    const startAt = inspection - 120_000 - duration;
    for (const site of sites[name]) {
      const archive = cloneScenarioArchive(source, {
        copy: site,
        startAt,
        mapAddress: (address) => siteAddress(address, site),
      });
      archiveContract(archive);
      for (const phase of archive.phases) {
        batches.push(...phase.batches);
        // Keep bypass at its recorded dual-owner phase and hybrid at its enrolled baseline.
        if (
          (name === "bypass-gateway" &&
            phase.name !== "conflict" &&
            phase.name !== "initial") ||
          (name === "hybrid-home" &&
            phase.name !== "baseline" &&
            phase.name !== "discovery")
        )
          continue;
        for (const { body } of phase.batches) {
          for (const envelope of "envelopes" in body
            ? body.envelopes
            : [body]) {
            renewals.set(
              envelope.observerId + "/" + envelope.collectorId,
              envelope,
            );
          }
        }
      }
    }
  }
  for (const { observerId, body, receivedAt } of batches.sort(
    (a, b) => a.receivedAt - b.receivedAt,
  )) {
    if (receivedAt > context.clock.now())
      context.clock.advance(receivedAt - context.clock.now());
    await upload(observerId, body);
  }
  // Let the laptop lease and an always-on machine expire. Keep the
  // remaining sites live by replaying their selected collectors together.
  const at = context.clock.advance(120_000);
  await upload(lastReading.observerId, lastReading);
  const firstHost = renewals.get("hypervisor-6/builtin:network")!;
  for (const original of renewals.values()) {
    if (
      original.observerId === "laptop-1" ||
      original.observerId === "relay-cn-1"
    )
      continue;
    const sample = structuredClone(original);
    sample.envelopeId += "-renew";
    sample.observedAt = at;
    if (
      sample.observerId === "hypervisor-7" &&
      sample.collectorId === "builtin:network"
    )
      sample.output.topology!.hostedGuestMacs!.push(
        ...firstHost.output.topology!.hostedGuestMacs!,
      );
    await upload(sample.observerId, sample);
  }
  // Competing self claims use the same real overlay ID and owned overlay addresses.
  const enrolled = renewals.get("nas-1/builtin:tailscale")!;
  const competing = {
    ...enrolled,
    observerId: "nas-duplicate",
    envelopeId: enrolled.envelopeId + "-duplicate",
    observedAt: at,
  };
  await upload(competing.observerId, competing);

  const files: Record<string, string> = {};
  const sources = [...renewals.values()]
    .filter(
      (s) =>
        s.collectorId === "builtin:system" &&
        s.observerId !== "relay-cn-1" &&
        s.observerId !== "laptop-1",
    )
    .sort((a, b) => a.observerId.localeCompare(b.observerId));
  for (const [i, source] of sources.entries()) {
    const name = source.output.attributes!["sys.name"];
    // One cross-site check observes the expired relay and stays visible in the brief.
    const target =
      i === 0
        ? "relay-cn-1"
        : sources[(i + Math.floor(sources.length / 2)) % sources.length]!.output
            .attributes!["sys.name"];
    const cross = i % 2 === 0;
    files["checks/" + source.observerId + ".ts"] =
      `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: ${JSON.stringify((cross ? "Peer online from " : "Available memory on ") + name)},
  source: ${JSON.stringify(name)}, ttlSeconds: 300, debounce: 1,
  ${cross ? "target: {node: " + JSON.stringify(target) + "}," : ""}
  evaluate(ctx) {
    return ${cross ? 'ctx.target?.onlineState === "up"' : 'ctx.self.metric("sys.mem_avail_bytes") > 0'} ? ctx.up() : ctx.down("Observation unavailable");
  },
} satisfies CheckDefinition;`;
  }
  await pushScenarioRules(context, files);
  return at;
}

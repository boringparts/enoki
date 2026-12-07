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

type PlanStep =
  | {
      readonly kind: "upload";
      readonly receivedAt: number;
      readonly observerId: string;
      readonly body: ScenarioBatch["body"];
    }
  | { readonly kind: "rules"; readonly files: Record<string, string> }
  | { readonly kind: "advance"; readonly at: number };

type HighCardinalityPlan = {
  readonly steps: readonly PlanStep[];
  readonly at: number;
};

/** A separate copy of the real backup interface supplies the metered traffic.
 * Keep a predecessor outside the billing window and one counter reset on
 * either side of the seven-day raw retention boundary. */
function buildBillingCycle(): {
  readonly steps: PlanStep[];
  readonly lastReading: ObservationEnvelope;
} {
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
  system.observedAt = month - quarter;
  system.output.attributes!["billing.reset_day"] = 20;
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
  const steps: PlanStep[] = [
    {
      kind: "upload",
      receivedAt: month - quarter,
      observerId: system.observerId,
      body: system,
    },
    {
      kind: "upload",
      receivedAt: month - quarter,
      observerId: network.observerId,
      body: reading(month - quarter),
    },
    {
      kind: "rules",
      files: {
        "probes/backup-counter.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Backup interface counter", source: "proxy-2-9", ttlSeconds: 86400,
  evaluate(ctx) { return ctx.self.metric("net.lan0.rx_bytes") >= 0 ? ctx.up() : ctx.down({ value: "missing_counter" }); },
} satisfies ProbeDefinition;`,
      },
    },
  ];
  let batch: ObservationEnvelope[] = [];
  for (let t = month; t < inspection; t += quarter) {
    batch.push(reading(t));
    if (batch.length === 16 || t === inspection - quarter) {
      steps.push({
        kind: "upload",
        receivedAt: t,
        observerId: network.observerId,
        body: { envelopes: batch },
      });
      batch = [];
    }
  }
  return { steps, lastReading: reading(inspection) };
}

function buildPlan(): HighCardinalityPlan {
  const billing = buildBillingCycle();
  const steps: PlanStep[] = [...billing.steps];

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
    steps.push({ kind: "upload", receivedAt, observerId, body });
  }
  steps.push({ kind: "advance", at: inspection });
  steps.push({
    kind: "upload",
    receivedAt: inspection,
    observerId: billing.lastReading.observerId,
    body: billing.lastReading,
  });
  const firstHost = renewals.get("hypervisor-6/builtin:network")!;
  for (const original of renewals.values()) {
    if (
      original.observerId === "laptop-1" ||
      original.observerId === "relay-cn-1"
    )
      continue;
    const sample = structuredClone(original);
    sample.envelopeId += "-renew";
    sample.observedAt = inspection;
    if (
      sample.observerId === "hypervisor-7" &&
      sample.collectorId === "builtin:network"
    )
      sample.output.topology!.hostedGuestMacs!.push(
        ...firstHost.output.topology!.hostedGuestMacs!,
      );
    steps.push({
      kind: "upload",
      receivedAt: inspection,
      observerId: sample.observerId,
      body: sample,
    });
  }
  // Competing self claims use the same real overlay ID and owned overlay addresses.
  const enrolled = renewals.get("nas-1/builtin:tailscale")!;
  const competing = {
    ...enrolled,
    observerId: "nas-duplicate",
    envelopeId: enrolled.envelopeId + "-duplicate",
    observedAt: inspection,
  };
  steps.push({
    kind: "upload",
    receivedAt: inspection,
    observerId: competing.observerId,
    body: competing,
  });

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
    files["probes/" + source.observerId + ".ts"] =
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: ${JSON.stringify((cross ? "Peer online from " : "Available memory on ") + name)},
  source: ${JSON.stringify(name)}, ttlSeconds: 300,
  ${cross ? "target: {node: " + JSON.stringify(target) + "}," : ""}
  evaluate(ctx) {
    return ${cross ? 'ctx.target?.onlineState === "up"' : 'ctx.self.metric("sys.mem_avail_bytes") > 0'} ? ctx.up() : ctx.down({ value: "unavailable" });
  },
} satisfies ProbeDefinition;`;
  }
  steps.push({
    kind: "rules",
    files: {
      ...files,
      "alerts/hc-disk.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "High-cardinality disk usage",
  debounce: 1,
  ttlSeconds: 300,
  evaluate(ctx) {
    if (
      ctx.self.onlineState !== "up" ||
      !ctx.self.isFresh("sys.disk_used_bytes") ||
      !ctx.self.isFresh("sys.disk_total_bytes")
    ) {
      return ctx.notApplicable();
    }
    const used = ctx.self.metric("sys.disk_used_bytes");
    const total = ctx.self.metric("sys.disk_total_bytes");
    if (total <= 0) return ctx.unknown();
    const pct = (used / total) * 100;
    const reading = { value: pct, unit: ctx.units.percent };
    if (pct >= 99) return ctx.critical(reading);
    if (pct >= 97) return ctx.warning(reading);
    return ctx.ok();
  },
} satisfies AlertDefinition;`,
      "alerts/hc-backup-counter.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  subject: "proxy-2-9",
  title: "High-cardinality backup counter",
  debounce: 1,
  ttlSeconds: 86400,
  evaluate(ctx) {
    const probe = ctx.probe("backup-counter");
    if (probe.status !== "evaluated" || probe.state === "unknown") return ctx.unknown();
    return probe.state === "down" ? ctx.critical(probe.reading ?? { value: "missing" }) : ctx.ok();
  },
} satisfies AlertDefinition;`,
    },
  });
  return { steps, at: inspection };
}

let cachedPlan: HighCardinalityPlan | undefined;

/** Builds the archive clones once; each world only replays the cached plan. */
function highCardinalityPlan(): HighCardinalityPlan {
  cachedPlan ??= buildPlan();
  return cachedPlan;
}

/** Populate a fresh world starting on or before January 19, 2025 at 23:45 UTC.
 * Returns the February inspection time shared by API, CLI and browser journeys. */
export async function loadHighCardinalityNetwork(
  context: NetworkScenarioContext,
) {
  const plan = highCardinalityPlan();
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

  for (const step of plan.steps) {
    switch (step.kind) {
      case "upload":
        if (step.receivedAt > context.clock.now())
          context.clock.advance(step.receivedAt - context.clock.now());
        await upload(step.observerId, step.body);
        break;
      case "rules":
        await context.waitForCatchupIdle?.();
        await pushScenarioRules(context, step.files);
        break;
      case "advance":
        await context.waitForCatchupIdle?.();
        if (step.at > context.clock.now())
          context.clock.advance(step.at - context.clock.now());
        break;
    }
  }
  await context.waitForCatchupIdle?.();
  return plan.at;
}

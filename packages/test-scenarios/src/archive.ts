import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";

import {
  observationBatchSchema,
  type DisconnectionReport,
  type ObservationEnvelope,
} from "@enoki/core";
export const networkScenarioNames = [
  "standard-home",
  "bypass-gateway",
  "all-in-one",
  "vps-fleet",
] as const;
export type NetworkScenario = (typeof networkScenarioNames)[number];

type Body =
  | ObservationEnvelope
  | {
      envelopes: ObservationEnvelope[];
      disconnectionRecord?: DisconnectionReport;
    };

export interface ScenarioBatch {
  receivedAt: number;
  observerId: string;
  body: Body;
}
export interface ScenarioArchive {
  phases: { name: string; batches: ScenarioBatch[] }[];
}

const location = new URL("../archives.ndjson", import.meta.url);

interface ArchivedLine extends ScenarioBatch {
  scenario: NetworkScenario;
  phase: string;
}

/** One accepted request per line, in recorder order. A phase ends at a verified lab transition. */
export function readScenarioArchive(name: NetworkScenario): ScenarioArchive {
  const phases: ScenarioArchive["phases"] = [];
  for (const line of readFileSync(location, "utf8").trimEnd().split("\n")) {
    const { scenario, phase, ...batch } = JSON.parse(line) as ArchivedLine;
    if (scenario !== name) continue;
    let current = phases.at(-1);
    if (current?.name !== phase) {
      current = { name: phase, batches: [] };
      phases.push(current);
    }
    current.batches.push(batch);
  }
  if (!phases.length) throw new Error(`Missing scenario archive: ${name}`);
  return { phases };
}

/** Publish all four validated captures with one atomic rename. A failed refresh keeps the previous generation. */
export async function replaceScenarioArchives(
  archives: Record<NetworkScenario, ScenarioArchive>,
) {
  const lines: string[] = [];
  for (const scenario of networkScenarioNames) {
    const archive = archives[scenario];
    if (!archive?.phases.length)
      throw new Error("Missing scenario: " + scenario);
    archiveContract(archive);
    for (const { name: phase, batches } of archive.phases) {
      if (!batches.length) throw new Error("Empty scenario phase: " + phase);
      for (const batch of batches)
        lines.push(JSON.stringify({ scenario, phase, ...batch }));
    }
  }
  const temporary = new URL(randomUUID(), location);
  try {
    await writeFile(temporary, lines.join("\n") + "\n", { flag: "wx" });
    await rename(temporary, location);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Shift absolute timestamps including nested frozen samples, leaving durations and counters intact. */
export function moveBatch(batch: ScenarioBatch, offset: number): ScenarioBatch {
  if (offset === 0) return batch;
  return JSON.parse(JSON.stringify(batch), (key, value: unknown) => {
    if (
      typeof value === "number" &&
      [
        "receivedAt",
        "observedAt",
        "startedAt",
        "recoveredAt",
        "overlay.tailnet.last_seen_at",
        "overlay.tailnet.key_expiry",
      ].includes(key)
    )
      return value + offset;
    if (key === "probe.tls_expiry" && typeof value === "string")
      return new Date(Date.parse(value) + offset).toISOString();
    return value;
  });
}

export function readScenarioSamples(
  name: NetworkScenario,
  filter: { observerId?: string; collectorId?: string } = {},
  startAt?: number,
): ObservationEnvelope[] {
  const batches = readScenarioArchive(name).phases.flatMap(
    (phase) => phase.batches,
  );
  const offset = startAt === undefined ? 0 : startAt - batches[0]!.receivedAt;
  return batches
    .flatMap((batch) => {
      const { body } = moveBatch(batch, offset);
      return "envelopes" in body ? body.envelopes : [body];
    })
    .filter(
      (e) =>
        (filter.observerId === undefined ||
          e.observerId === filter.observerId) &&
        (filter.collectorId === undefined ||
          e.collectorId === filter.collectorId),
    );
}

/** Compare shape and metric identity independently for every observer and collector. */
export function archiveContract(archive: ScenarioArchive) {
  const groups = new Map<string, Set<string>>();
  function shape(group: string, path: string, value: unknown) {
    let fields = groups.get(group);
    if (!fields) groups.set(group, (fields = new Set()));
    fields.add(
      path +
        ":" +
        (Array.isArray(value)
          ? "array"
          : value === null
            ? "null"
            : typeof value),
    );
    if (Array.isArray(value)) {
      for (const item of value) shape(group, path + "[]", item);
    } else if (value !== null && typeof value === "object") {
      for (const [key, item] of Object.entries(value))
        shape(group, path + "." + key, item);
    }
  }
  for (const { batches } of archive.phases)
    for (const { observerId, body } of batches) {
      const envelopes = "envelopes" in body ? body.envelopes : [body];
      if ("envelopes" in body) {
        // The daemon coalesces simultaneous samples opportunistically. Validate
        // each transport wrapper while comparing collector output independently.
        observationBatchSchema.parse(body);
        if (body.disconnectionRecord)
          shape(observerId + "/recovery", "", body.disconnectionRecord);
      }
      for (const e of envelopes) {
        if (e.observerId !== observerId)
          throw new Error("Mismatched authenticated observer");
        const group = observerId + "/" + e.collectorId;
        shape(group, "", e);
        for (const m of e.output.metrics ?? [])
          groups.get(group)!.add(JSON.stringify([m.key, m.kind, m.unit]));
      }
    }
  return Object.fromEntries(
    [...groups].map(([key, fields]) => [key, [...fields].sort()]),
  );
}

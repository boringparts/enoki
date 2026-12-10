import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";

import {
  collectorOutputSchema,
  observationBatchSchema,
  type CollectorOutput,
  type DisconnectionReport,
  type ObservationEnvelope,
} from "@enoki/core";
export const networkScenarioNames = [
  "hybrid-home",
  "bypass-gateway",
  "all-in-one",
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

/** Publish all validated captures with one atomic rename. A failed refresh keeps the previous generation. */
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

const numericTimestampKeys = new Set([
  "receivedAt",
  "observedAt",
  "lastSeenAt",
  "startedAt",
  "recoveredAt",
  "overlay.tailnet.last_seen_at",
  "overlay.tailnet.key_expiry",
  "billing.expires_at",
]);

const stringTimestampKeys = new Set(["probe.tls_expiry", "billing.expires_at"]);

/** Shift absolute timestamps including nested frozen samples, leaving durations and counters intact. */
export function moveBatch(batch: ScenarioBatch, offset: number): ScenarioBatch {
  if (offset === 0) return batch;
  return JSON.parse(JSON.stringify(batch), (key, value: unknown) => {
    if (typeof value === "number" && numericTimestampKeys.has(key))
      return value + offset;
    if (typeof value === "string" && stringTimestampKeys.has(key)) {
      const timestamp = Date.parse(value);
      return Number.isFinite(timestamp)
        ? new Date(timestamp + offset).toISOString()
        : value;
    }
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
  function groupFields(group: string) {
    let fields = groups.get(group);
    if (!fields) {
      fields = new Set<string>();
      groups.set(group, fields);
    }
    return fields;
  }
  function shape(fields: Set<string>, path: string, value: unknown) {
    if (Array.isArray(value)) {
      fields.add(path + ":array");
      for (const item of value) shape(fields, path + "[]", item);
      return;
    }
    fields.add(path + ":" + (value === null ? "null" : typeof value));
    if (value !== null && typeof value === "object") {
      for (const [key, item] of Object.entries(value))
        shape(fields, path + "." + key, item);
    }
  }
  function metrics(fields: Set<string>, output: CollectorOutput) {
    for (const metric of output.metrics ?? [])
      fields.add(JSON.stringify([metric.key, metric.kind, metric.unit]));
  }
  for (const { batches } of archive.phases) {
    for (const { observerId, body } of batches) {
      const envelopes = "envelopes" in body ? body.envelopes : [body];
      if ("envelopes" in body) {
        // The daemon coalesces simultaneous samples opportunistically. Validate
        // each transport wrapper while comparing collector output independently.
        observationBatchSchema.parse(body);
        if (body.disconnectionRecord) {
          shape(
            groupFields(observerId + "/recovery"),
            "",
            body.disconnectionRecord,
          );
          const recent = body.disconnectionRecord.frozenSnapshot.recent;
          if (Array.isArray(recent)) {
            for (const sample of recent) {
              if (
                !sample ||
                typeof sample !== "object" ||
                Array.isArray(sample) ||
                typeof sample.collectorId !== "string"
              )
                throw new Error("Invalid frozen collector sample");
              const fields = groupFields(
                observerId + "/recovery/" + sample.collectorId,
              );
              shape(fields, "", sample);
              metrics(fields, collectorOutputSchema.parse(sample.output));
            }
          }
        }
      }
      for (const envelope of envelopes) {
        if (envelope.observerId !== observerId)
          throw new Error("Mismatched authenticated observer");
        const fields = groupFields(observerId + "/" + envelope.collectorId);
        shape(fields, "", envelope);
        metrics(fields, envelope.output);
      }
    }
  }
  return Object.fromEntries(
    [...groups].map(([key, fields]) => [key, [...fields].sort()]),
  );
}

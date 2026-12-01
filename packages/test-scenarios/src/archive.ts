import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";

import type { DisconnectionReport, ObservationEnvelope } from "@enoki/core";
import type { NetworkScenario } from "./network-scenarios.ts";

type Body = ObservationEnvelope | { envelopes: ObservationEnvelope[]; disconnectionRecord?: DisconnectionReport };

export interface ScenarioBatch {
  receivedAt: number;
  observerId: string;
  body: Body;
}
export interface ScenarioArchive {
  phases: {name: string; batches: ScenarioBatch[]}[];
}

const directory = new URL("../archives/", import.meta.url);
const location = (name: NetworkScenario) => new URL(name + ".ndjson", directory);

/** Each line is one phase cut at a verified transition in the production lab. */
export function readScenarioArchive(name: NetworkScenario): ScenarioArchive {
  return { phases: readFileSync(location(name), "utf8").trimEnd().split("\n").map(line => JSON.parse(line)) };
}

export async function writeScenarioArchive(name: NetworkScenario, archive: ScenarioArchive) {
  await mkdir(directory, {recursive: true});
  const temporary = new URL(randomUUID(), directory);
  await writeFile(temporary, archive.phases.map(phase => JSON.stringify(phase)).join("\n") + "\n");
  await rename(temporary, location(name));
}

/** Shift absolute timestamps including nested frozen samples, leaving durations and counters intact. */
export function moveBatch(batch: ScenarioBatch, offset: number): ScenarioBatch {
  return JSON.parse(JSON.stringify(batch), (key, value: unknown) => {
    if (typeof value === "number" && ["receivedAt","observedAt","startedAt","recoveredAt","overlay.tailnet.last_seen_at","overlay.tailnet.key_expiry"].includes(key)) return value + offset;
    if (key === "probe.tls_expiry" && typeof value === "string") return new Date(Date.parse(value) + offset).toISOString();
    return value;
  });
}

export function readScenarioSamples(name: NetworkScenario, filter: {observerId?: string; collectorId?: string} = {}, startAt?: number): ObservationEnvelope[] {
  const batches = readScenarioArchive(name).phases.flatMap(phase => phase.batches);
  const offset = startAt === undefined ? 0 : startAt - batches[0]!.receivedAt;
  return batches.flatMap(batch => {
    const {body} = moveBatch(batch, offset);
    return "envelopes" in body ? body.envelopes : [body];
  }).filter(e => (filter.observerId === undefined || e.observerId === filter.observerId) && (filter.collectorId === undefined || e.collectorId === filter.collectorId));
}

/** Compare shape and metric identity independently for every observer and collector. */
export function archiveContract(archive: ScenarioArchive) {
  const groups = new Map<string, Set<string>>();
  function shape(group: string, path: string, value: unknown) {
    let fields = groups.get(group);
    if (!fields) groups.set(group, fields = new Set());
    fields.add(path + ":" + (Array.isArray(value) ? "array" : value === null ? "null" : typeof value));
    if (Array.isArray(value)) {
      for (const item of value) shape(group, path+"[]",item);
    } else if (value !== null && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) shape(group, path+"."+key,item);
    }
  }
  for (const {batches} of archive.phases) for (const {observerId,body} of batches) {
    const envelopes = "envelopes" in body ? body.envelopes : [body];
    if ("envelopes" in body) {
      shape(observerId+"/batch","", {...body,envelopes:[]});
    } else shape(observerId+"/single","",true);
    for (const e of envelopes) {
      if (e.observerId !== observerId) throw new Error("Mismatched authenticated observer");
      const group = observerId+"/"+e.collectorId;
      shape(group,"",e);
      for (const m of e.output.metrics ?? []) groups.get(group)!.add(JSON.stringify([m.key,m.kind,m.unit]));
    }
  }
  return Object.fromEntries([...groups].map(([key, fields]) => [key, [...fields].sort()]));
}

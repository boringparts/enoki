import type { DatabaseSync } from "node:sqlite";

import type { ObservationEnvelope, TopologyOutput } from "@enoki/core";

import { createLeaseExtents } from "./lease-extents.ts";
import { createTopologyAnchorCoverage } from "./topology-anchor-coverage.ts";

type Interval = {
  valid_from: number;
  valid_to: number;
  content_id: number;
  prefix_through?: number | null;
  prefix_deadline?: number | null;
};

type SavedInterval = Interval & { id: number };

// Normalize object field order. Array order remains part of the topology declaration.
function topologyJson(topology: TopologyOutput): string {
  return JSON.stringify(topology, (_, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      return value;
    return Object.fromEntries(
      Object.entries(value).sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      ),
    );
  });
}

export function createTopologyIntervals(sqlite: DatabaseSync) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS topology_payloads (
      id INTEGER PRIMARY KEY,
      output TEXT NOT NULL UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS retained_topology_reports (
      observer_id TEXT NOT NULL,
      collector_id TEXT NOT NULL,
      collector_version TEXT NOT NULL,
      envelope_id TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      lease_ms INTEGER NOT NULL,
      topology_id INTEGER NOT NULL,
      PRIMARY KEY (observer_id, collector_id)
    ) STRICT;
    CREATE VIEW IF NOT EXISTS topology_reports AS
      SELECT observer_id, collector_id, collector_version, envelope_id, observed_at, lease_ms, topology_id
      FROM observations WHERE topology_id IS NOT NULL
      UNION ALL
      SELECT observer_id, collector_id, collector_version, envelope_id, observed_at, lease_ms, topology_id
      FROM retained_topology_reports;
    CREATE INDEX IF NOT EXISTS observations_topology_by_source
    ON observations(observer_id, collector_id, observed_at, envelope_id)
    WHERE topology_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS observations_topology_by_envelope
    ON observations(envelope_id, observer_id)
    WHERE topology_id IS NOT NULL;
  `);
  const extents = createLeaseExtents(sqlite);
  const updateCoverage = createTopologyAnchorCoverage(sqlite);
  const putPayload = sqlite.prepare(
    "INSERT INTO topology_payloads(output) VALUES (?) ON CONFLICT DO NOTHING",
  );
  const findPayload = sqlite.prepare(
    "SELECT id FROM topology_payloads WHERE output = ?",
  );
  const markTopology = sqlite.prepare(
    "UPDATE observations SET topology_id = ? WHERE observer_id = ? AND envelope_id = ?",
  );

  function materialize(
    table: "topology_intervals" | "collector_leases",
    kind: 0 | 1,
  ) {
    const topology = kind === 1;
    const readBefore = sqlite.prepare(`
      SELECT rowid AS id, valid_from, valid_to, content_id, prefix_through, prefix_deadline FROM ${table}
      WHERE observer_id = ? AND collector_id = ? AND valid_from <= ?
      ORDER BY valid_from DESC LIMIT 1
    `);
    const readAfter = sqlite.prepare(`
      SELECT rowid AS id, valid_from, valid_to, content_id, prefix_through, prefix_deadline FROM ${table}
      WHERE observer_id = ? AND collector_id = ? AND valid_from > ?
      ORDER BY valid_from LIMIT 1
    `);
    const erase = sqlite.prepare(`
      DELETE FROM ${table} WHERE observer_id = ? AND collector_id = ? AND valid_from = ?
    `);
    const extend = sqlite.prepare(`
      UPDATE ${table} SET valid_to = ? WHERE observer_id = ? AND collector_id = ? AND valid_from = ?
    `);
    const add = sqlite.prepare(
      topology
        ? `
      INSERT INTO topology_intervals(observer_id, collector_id, valid_from, valid_to, content_id, output)
      SELECT ?, ?, ?, ?, id, output FROM topology_payloads WHERE id = ?
    `
        : `
      INSERT INTO collector_leases(observer_id, collector_id, valid_from, valid_to, content_id)
      VALUES (?, ?, ?, ?, ?)
    `,
    );

    return function record(
      envelope: ObservationEnvelope,
      payload: number,
    ): void {
      const {
        observerId,
        collectorId,
        envelopeId,
        observedAt: at,
        leaseMs,
      } = envelope;
      const deadline = at + leaseMs;
      const source = [observerId, collectorId] as const;
      function createInterval(
        from: number,
        to: number,
        contentId: number,
      ): void {
        const inserted = add.run(...source, from, to, contentId);
        if (topology)
          updateCoverage(Number(inserted.lastInsertRowid), contentId, from, to);
      }
      function adjustEnd(interval: SavedInterval, to: number): void {
        extend.run(to, ...source, interval.valid_from);
        if (topology)
          updateCoverage(
            interval.id,
            interval.content_id,
            interval.valid_from,
            to,
            interval.valid_to,
          );
      }

      const timeline = extents.forSource(...source, kind);
      const placement = timeline.record(at, deadline, envelopeId);
      if (placement === undefined) return;

      const current = readBefore.get(...source, at) as
        | SavedInterval
        | undefined;
      if (placement === "append") {
        if (
          current !== undefined &&
          current.content_id === payload &&
          at <= current.valid_to
        ) {
          if (deadline > current.valid_to) adjustEnd(current, deadline);
          return;
        }
        if (current !== undefined && current.valid_to > at)
          adjustEnd(current, at);
        createInterval(at, deadline, payload);
        return;
      }
      const before =
        current?.valid_from === at
          ? (readBefore.get(...source, at - 1) as SavedInterval | undefined)
          : current;
      let after = readAfter.get(...source, at) as SavedInterval | undefined;
      const old = new Map<number, SavedInterval>();
      for (const interval of [before, current])
        if (interval !== undefined) old.set(interval.valid_from, interval);

      const intervals: Interval[] = [];
      function addExtent(from: number, to: number, contentId: number): void {
        const last = intervals.at(-1);
        if (
          last !== undefined &&
          last.content_id === contentId &&
          from <= last.valid_to
        ) {
          last.valid_to = Math.max(last.valid_to, to);
        } else {
          if (last !== undefined) last.valid_to = Math.min(last.valid_to, from);
          intervals.push({
            valid_from: from,
            valid_to: to,
            content_id: contentId,
          });
        }
      }
      function addRange(first: number, last: number, contentId: number): void {
        timeline.visit(
          first,
          last,
          () => {
            const latest = intervals.at(-1);
            return latest?.content_id === contentId
              ? latest.valid_to
              : -Infinity;
          },
          (from, to) => addExtent(from, to, contentId),
        );
      }

      if (before !== undefined) {
        // Recover raw coverage before the late event. The old right endpoint
        // may have been clamped by the winner that is about to be replaced.
        if (before.prefix_deadline != null)
          addExtent(
            before.valid_from,
            before.prefix_deadline,
            before.content_id,
          );
        addRange(
          before.prefix_through ?? before.valid_from - 1,
          at,
          before.content_id,
        );
      }
      addExtent(at, deadline, payload);
      if (current !== undefined)
        addRange(at, after?.valid_from ?? Infinity, current.content_id);

      // Intervals beyond the edited range are already internally valid.
      // A longer lease can absorb only consecutive, now-connected intervals.
      const last = intervals.at(-1) as Interval;
      while (after !== undefined && after.valid_from <= last.valid_to) {
        if (after.content_id !== last.content_id) {
          last.valid_to = after.valid_from;
          break;
        }
        last.valid_to = Math.max(last.valid_to, after.valid_to);
        old.set(after.valid_from, after);
        after = readAfter.get(...source, after.valid_from) as
          | SavedInterval
          | undefined;
      }

      for (const interval of intervals) {
        const original = old.get(interval.valid_from);
        old.delete(interval.valid_from);
        if (original?.content_id === interval.content_id) {
          if (original.valid_to !== interval.valid_to)
            adjustEnd(original, interval.valid_to);
        } else {
          if (original !== undefined) erase.run(...source, interval.valid_from);
          createInterval(
            interval.valid_from,
            interval.valid_to,
            interval.content_id,
          );
        }
      }
      for (const from of old.keys()) erase.run(...source, from);
    };
  }

  const recordCollector = materialize("collector_leases", 0);
  const recordTopology = materialize("topology_intervals", 1);
  return function record(envelope: ObservationEnvelope): void {
    const {
      output: { topology },
      observerId,
      envelopeId,
    } = envelope;
    let id = 0;
    if (topology !== undefined) {
      const output = topologyJson(topology);
      const found = findPayload.get(output) as { id: number } | undefined;
      id = found?.id ?? Number(putPayload.run(output).lastInsertRowid);
      markTopology.run(id, observerId, envelopeId);
      recordTopology(envelope, id);
    }
    recordCollector(envelope, id);
  };
}

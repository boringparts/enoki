import type { DatabaseSync } from "node:sqlite";

import { rawRetentionMs } from "./metric-hours.ts";

export const retentionBatchSize = 256;
const earliestObservation = -8_640_000_000_000_000;

export function createHistoryRetention(
  sqlite: DatabaseSync,
  maintainAttributes: (cutoff: number, limit: number) => boolean,
) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS history_retention (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      cutoff INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO history_retention VALUES (1, ${earliestObservation});
    CREATE INDEX IF NOT EXISTS observation_history_by_age ON observations(observed_at);
    CREATE INDEX IF NOT EXISTS self_history_by_age ON self_observations(observed_at);
    CREATE INDEX IF NOT EXISTS collector_lease_history_by_age ON collector_leases(valid_to);
    CREATE INDEX IF NOT EXISTS extent_leaves_by_age ON lease_extents(last_ms) WHERE level = 0;
    CREATE INDEX IF NOT EXISTS extent_branches_by_age ON lease_extents(last_ms) WHERE level > 0;
    CREATE INDEX IF NOT EXISTS topology_payload_by_observation ON observations(topology_id)
      WHERE topology_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS topology_payload_by_baseline ON retained_topology_reports(topology_id);
    CREATE INDEX IF NOT EXISTS topology_payload_by_interval ON topology_intervals(content_id);
    CREATE INDEX IF NOT EXISTS topology_payload_by_lease ON collector_leases(content_id);
  `);
  const readCutoff = sqlite.prepare(
    "SELECT cutoff FROM history_retention WHERE id = 1",
  );
  const advance = sqlite.prepare(
    "UPDATE history_retention SET cutoff = max(cutoff, ?) WHERE id = 1 RETURNING cutoff",
  );

  const expiredObservations = sqlite.prepare(`
    SELECT rowid FROM observations WHERE observed_at < ? ORDER BY observed_at, rowid LIMIT ?
  `);
  const retainedInterval = `
    SELECT t.valid_to FROM topology_intervals t
    WHERE t.observer_id = report.observer_id AND t.collector_id = report.collector_id
      AND t.valid_from <= report.observed_at
    ORDER BY t.valid_from DESC LIMIT 1
  `;
  const preserveTopology = sqlite.prepare(`
    INSERT INTO retained_topology_reports
    SELECT observer_id, collector_id, collector_version, envelope_id, observed_at, lease_ms, topology_id
    FROM observations report WHERE rowid = ? AND topology_id IS NOT NULL
      AND (${retainedInterval}) >= ?
    ON CONFLICT(observer_id, collector_id) DO UPDATE SET
      collector_version = excluded.collector_version, envelope_id = excluded.envelope_id,
      observed_at = excluded.observed_at, lease_ms = excluded.lease_ms, topology_id = excluded.topology_id
    WHERE (excluded.observed_at, excluded.envelope_id) >
      (retained_topology_reports.observed_at, retained_topology_reports.envelope_id)
  `);
  const baselineRange = sqlite.prepare(`
    SELECT rowid FROM retained_topology_reports WHERE rowid > ? ORDER BY rowid LIMIT ?
  `);
  const eraseExpiredBaseline = sqlite.prepare(`
    DELETE FROM retained_topology_reports AS report WHERE rowid = ?
      AND coalesce((${retainedInterval}) < ?, 1)
  `);
  let lastBaselineId = 0;
  const eraseObservation = sqlite.prepare(
    "DELETE FROM observations WHERE rowid = ?",
  );
  const expiredSelf = sqlite.prepare(`
    SELECT observer_id, observed_at FROM self_observations WHERE observed_at < ?
    ORDER BY observed_at LIMIT ?
  `);
  const preserveSelf = sqlite.prepare(`
    INSERT INTO retained_self_observations VALUES (?, ?)
    ON CONFLICT(observer_id) DO UPDATE SET observed_at = max(observed_at, excluded.observed_at)
  `);
  const eraseSelf = sqlite.prepare(
    "DELETE FROM self_observations WHERE observer_id = ? AND observed_at = ?",
  );
  const expiredExtents = sqlite.prepare(`
    SELECT observer_id, collector_id, kind, bucket, deadline FROM lease_extents
    WHERE level = 0 AND last_ms < ? ORDER BY last_ms LIMIT ?
  `);
  const earliestExtent = sqlite.prepare(
    "SELECT min(last_ms) AS time FROM lease_extents WHERE level = 0",
  );
  const eraseExtent = sqlite.prepare(`
    DELETE FROM lease_extents WHERE observer_id = ? AND collector_id = ? AND kind = ? AND level = 0 AND bucket = ?
  `);
  const eraseBranches = sqlite.prepare(`
    DELETE FROM lease_extents WHERE (observer_id, collector_id, kind, level, bucket) IN (
      SELECT observer_id, collector_id, kind, level, bucket FROM lease_extents
      WHERE level > 0 AND last_ms < ? ORDER BY last_ms LIMIT ?
    )
  `);
  const preservePrefixes = ["collector_leases", "topology_intervals"].map(
    (table) =>
      sqlite.prepare(`
    UPDATE ${table} SET prefix_through = ?, prefix_deadline = max(coalesce(prefix_deadline, ?), ?)
    WHERE rowid = (
      SELECT rowid FROM ${table}
      WHERE observer_id = ? AND collector_id = ? AND valid_from <= ?
        AND valid_to >= ? AND valid_to > ?
      ORDER BY valid_from DESC LIMIT 1
    )
  `),
  );
  const eraseExpired = [
    ["disconnection_records", "recovered_at"],
    ["alert_transitions", "observed_at"],
    ["topology_intervals", "valid_to"],
    ["collector_leases", "valid_to"],
  ].map(([table, column]) =>
    sqlite.prepare(`
    DELETE FROM ${table} WHERE rowid IN (
      SELECT rowid FROM ${table} WHERE ${column} < ? ORDER BY ${column} LIMIT ?
    )
  `),
  );
  // Rotate through bounded ranges even when every payload is still referenced.
  const payloadRange = sqlite.prepare(`
    SELECT id FROM topology_payloads WHERE id > ? ORDER BY id LIMIT ?
  `);
  const eraseUnusedPayload = sqlite.prepare(`
    DELETE FROM topology_payloads AS p WHERE p.id = ?
      AND NOT EXISTS (SELECT 1 FROM observations WHERE topology_id = p.id)
      AND NOT EXISTS (SELECT 1 FROM retained_topology_reports WHERE topology_id = p.id)
      AND NOT EXISTS (SELECT 1 FROM topology_intervals WHERE content_id = p.id)
      AND NOT EXISTS (SELECT 1 FROM collector_leases WHERE content_id = p.id)
  `);
  let lastPayloadId = 0;

  return {
    cutoff: () => (readCutoff.get() as { cutoff: number }).cutoff,
    maintain(now: number): { watermark: number; saturated: boolean } {
      const { cutoff } = advance.get(now - rawRetentionMs) as {
        cutoff: number;
      };
      let saturated = maintainAttributes(cutoff, retentionBatchSize);

      const observations = expiredObservations.all(
        cutoff,
        retentionBatchSize,
      ) as {
        rowid: number;
      }[];
      for (const { rowid } of observations) {
        preserveTopology.run(rowid, cutoff);
        eraseObservation.run(rowid);
      }
      const selfObservations = expiredSelf.all(cutoff, retentionBatchSize) as {
        observer_id: string;
        observed_at: number;
      }[];
      for (const {
        observer_id: observer,
        observed_at: at,
      } of selfObservations) {
        preserveSelf.run(observer, at);
        eraseSelf.run(observer, at);
      }
      const extents = expiredExtents.all(cutoff, retentionBatchSize) as {
        observer_id: string;
        collector_id: string;
        kind: 0 | 1;
        bucket: number;
        deadline: number;
      }[];
      for (const {
        observer_id: observer,
        collector_id: collector,
        kind,
        bucket: at,
        deadline,
      } of extents) {
        // Preserve the original, unclamped deadline before removing this leaf.
        preservePrefixes[kind]?.run(
          at,
          deadline,
          deadline,
          observer,
          collector,
          at,
          cutoff,
          at,
        );
        eraseExtent.run(observer, collector, kind, at);
      }
      const earliest = earliestExtent.get() as { time: number | null };
      const branches = eraseBranches.run(
        Math.min(cutoff, earliest.time ?? cutoff),
        retentionBatchSize,
      );
      saturated ||= [
        observations.length,
        selfObservations.length,
        extents.length,
        Number(branches.changes),
      ].includes(retentionBatchSize);
      for (const erase of eraseExpired) {
        const { changes } = erase.run(cutoff, retentionBatchSize);
        saturated ||= Number(changes) === retentionBatchSize;
      }
      const baselines = baselineRange.all(
        lastBaselineId,
        retentionBatchSize,
      ) as {
        rowid: number;
      }[];
      let removedBaselines = 0;
      for (const { rowid } of baselines)
        removedBaselines += Number(
          eraseExpiredBaseline.run(rowid, cutoff).changes,
        );
      lastBaselineId =
        baselines.length < retentionBatchSize
          ? 0
          : (baselines.at(-1) as { rowid: number }).rowid;

      const payloads = payloadRange.all(lastPayloadId, retentionBatchSize) as {
        id: number;
      }[];
      let removedPayloads = 0;
      for (const { id } of payloads)
        removedPayloads += Number(eraseUnusedPayload.run(id).changes);
      lastPayloadId =
        payloads.length < retentionBatchSize
          ? 0
          : (payloads.at(-1) as { id: number }).id;
      return {
        watermark: cutoff + rawRetentionMs,
        saturated:
          saturated ||
          removedBaselines === retentionBatchSize ||
          removedPayloads === retentionBatchSize,
      };
    },
  };
}

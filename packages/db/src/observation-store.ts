import type { DatabaseSync } from "node:sqlite";

import {
  encodeAttributeRevisionCursor,
  encodeAttributeRevisionRef,
  encodeDisconnectionRecordRef,
  encodeTimelineEventRef,
  hasTopology,
  planIdentityPromotion,
  resolveNeighborId,
  type AttributeRevision,
  type AttributeRevisionCursor,
  type AttributeRevisionEntry,
  type AttributeTimelineEvent,
  type AttributeValue,
  type DecodedAttributeRevisionRef,
  type DecodedTimelineEventRef,
  type DisconnectionRecord,
  type DisconnectionRecordSummary,
  type DisconnectionReport,
  type NodeSurface,
  type ObservationEnvelope,
  type Provenance,
  type TimelineCursor,
  type TimelineEventEntry,
  type TopologyOutput,
} from "@enoki/core";

import {
  createAttributeIntervals,
  latestAttributeConfirmation,
} from "./attribute-intervals.ts";
import { collectTimelineSlice } from "./timeline-cursor.ts";
import { topologyAnchorBuckets } from "./topology-anchor-coverage.ts";
import { createTopologyIntervals } from "./topology-intervals.ts";

export type StoredTopologyClaim = {
  observerId: string;
  nodeId?: string;
  collectorId: string;
  collectorVersion: string;
  envelopeId: string;
  validFrom: number;
  validTo: number;
  provenance: Provenance;
  topology: TopologyOutput;
};

export type ReadTopologyClaimsQuery = {
  at: number;
  observerId?: string;
  collectorId?: string;
  envelopeId?: string;
};

/** Half-open freshness lease window `[validFrom, validTo)` for one collector stream. */
export type CollectorLease = {
  readonly observerId: string;
  readonly collectorId: string;
  readonly validFrom: number;
  readonly validTo: number;
};

type IdentityRow = { nodeId: string };
type AttributeTimelineEntry = AttributeTimelineEvent & { eventRef: string };
type DisconnectionRow = Omit<DisconnectionReport, "frozenSnapshot"> & {
  observerId: string;
  snapshot: string;
};
type DisconnectionSummaryRow = Omit<DisconnectionReport, "frozenSnapshot"> & {
  observerId: string;
  snapshotBytes: number;
  snapshotEntries: number;
};
type Confirmation = {
  value: string;
  observedAt: number;
  observerId: string;
  collectorId: string;
  collectorVersion: string;
};
type RevisionRow = Confirmation & {
  nodeId: string;
  key: string;
  previousValue: string | null;
  firstMs: number;
};
function attributeRevision(row: RevisionRow): AttributeRevision {
  return {
    value: JSON.parse(row.value) as AttributeValue,
    ...(row.previousValue === null
      ? {}
      : { previousValue: JSON.parse(row.previousValue) as AttributeValue }),
    firstMs: row.firstMs,
    lastConfirmedMs: row.observedAt,
    provenance: {
      observerId: row.observerId,
      collectorId: row.collectorId,
      collectorVersion: row.collectorVersion,
      observedAt: row.observedAt,
    },
  };
}

function nodeSelect(sql: string, sqlite: DatabaseSync) {
  const statement = sqlite.prepare(sql);
  return (id: string) => (statement.get(id) as IdentityRow | undefined)?.nodeId;
}

function publicNodeId(id: number): string {
  return `n${String(id).padStart(8, "0")}`;
}

export function createObservationStore(
  sqlite: DatabaseSync,
  mergeNodeKnowledge: (nodeId: string, aliasId: string) => void,
) {
  sqlite.exec(`
    BEGIN;
    CREATE TABLE IF NOT EXISTS topology_nodes (
      id INTEGER PRIMARY KEY,
      alias_of INTEGER REFERENCES topology_nodes(id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS topology_identities (
      identity TEXT PRIMARY KEY NOT NULL,
      node_id INTEGER NOT NULL REFERENCES topology_nodes(id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS topology_identities_by_node ON topology_identities(node_id);
    CREATE TABLE IF NOT EXISTS disconnection_records (
      observer_id TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      recovered_at INTEGER NOT NULL,
      snapshot TEXT NOT NULL,
      PRIMARY KEY (observer_id, started_at, recovered_at)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS disconnections_by_time ON disconnection_records(recovered_at);
    CREATE TABLE IF NOT EXISTS topology_intervals (
      interval_id INTEGER PRIMARY KEY,
      observer_id TEXT NOT NULL,
      collector_id TEXT NOT NULL,
      valid_from INTEGER NOT NULL,
      valid_to INTEGER NOT NULL,
      output TEXT NOT NULL,
      content_id INTEGER NOT NULL,
      prefix_through INTEGER,
      prefix_deadline INTEGER,
      UNIQUE (observer_id, collector_id, valid_from)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS topology_by_start ON topology_intervals(valid_from);
    CREATE INDEX IF NOT EXISTS topology_by_interval ON topology_intervals(valid_to, valid_from);
    CREATE TABLE IF NOT EXISTS collector_leases (
      observer_id TEXT NOT NULL,
      collector_id TEXT NOT NULL,
      valid_from INTEGER NOT NULL,
      valid_to INTEGER NOT NULL,
      content_id INTEGER NOT NULL,
      prefix_through INTEGER,
      prefix_deadline INTEGER,
      PRIMARY KEY (observer_id, collector_id, valid_from)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS collector_leases_by_interval ON collector_leases(observer_id, collector_id, valid_to);
    CREATE TABLE IF NOT EXISTS self_observations (
      observer_id TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      PRIMARY KEY (observer_id, observed_at)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS retained_self_observations (
      observer_id TEXT PRIMARY KEY NOT NULL,
      observed_at INTEGER NOT NULL
    ) STRICT;
    CREATE VIEW IF NOT EXISTS all_self_observations AS
      SELECT observer_id, observed_at FROM self_observations
      UNION ALL
      SELECT observer_id, observed_at FROM retained_self_observations;
    CREATE TABLE IF NOT EXISTS attribute_revisions (
      node_id INTEGER NOT NULL REFERENCES topology_nodes(id),
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      previous_value TEXT,
      first_ms INTEGER NOT NULL,
      last_confirmed_ms INTEGER NOT NULL,
      PRIMARY KEY (node_id, key, first_ms)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS revisions_by_first_ms ON attribute_revisions(first_ms DESC);
    COMMIT;
  `);

  if (sqlite.prepare("PRAGMA user_version").get()?.user_version === 0)
    sqlite.exec("PRAGMA user_version = 1");
  const findIdentity = sqlite.prepare(
    "SELECT node_id FROM topology_identities WHERE identity = ?",
  );
  const boundObserver = sqlite.prepare(
    "SELECT 1 FROM topology_identities WHERE node_id = ? AND identity GLOB 'observer:*' LIMIT 1",
  );
  const addIdentity = sqlite.prepare(
    "INSERT INTO topology_identities(identity, node_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
  );
  const addNode = sqlite.prepare("INSERT INTO topology_nodes DEFAULT VALUES");
  const mergeIdentities = sqlite.prepare(
    "UPDATE topology_identities SET node_id = ? WHERE node_id = ?",
  );
  const mergeAliases = sqlite.prepare(
    "UPDATE topology_nodes SET alias_of = ? WHERE id = ? OR alias_of = ?",
  );
  const attributeIntervals = createAttributeIntervals(sqlite);
  const recordTopologyIntervals = createTopologyIntervals(sqlite);
  function bind(anchors: readonly string[], observerId?: string): number {
    const identities = anchors.map((anchor) => `anchor:${anchor}`);
    const lookup = (identity: string) =>
      (findIdentity.get(identity) as { node_id: number } | undefined)?.node_id;
    const anchorsFound = identities.flatMap((identity) => {
      const id = lookup(identity);
      return id === undefined ? [] : [id];
    });
    let observerNodeId: number | undefined;
    if (observerId !== undefined) {
      const identity = `observer:${observerId}`;
      identities.push(identity);
      observerNodeId = lookup(identity);
    }
    // Only self attestation can promote a provisional peer. A foreign observer
    // retains its node, revisions and knowledge even if an anchor collides.
    const plan =
      observerId === undefined
        ? { nodeId: anchorsFound[0], aliases: [] }
        : planIdentityPromotion(
            anchorsFound.filter(
              (id) => id === observerNodeId || !boundObserver.get(id),
            ),
            observerNodeId,
          );
    const nodeId = plan.nodeId ?? Number(addNode.run().lastInsertRowid);
    for (const obsolete of plan.aliases) {
      mergeIdentities.run(nodeId, obsolete);
      attributeIntervals.promote(nodeId, obsolete);
      mergeAliases.run(nodeId, obsolete, obsolete);
      mergeNodeKnowledge(publicNodeId(nodeId), publicNodeId(obsolete));
    }
    for (const identity of identities) addIdentity.run(identity, nodeId);
    return nodeId;
  }

  const liveClaims = sqlite.prepare(`
    WITH lookup AS (SELECT ? AS at)
    SELECT DISTINCT coverage.anchor, i.node_id AS nodeId
    FROM lookup CROSS JOIN json_each(?) requested
    CROSS JOIN json_each(?) levels
    CROSS JOIN topology_anchor_coverage coverage ON coverage.anchor = requested.value
      AND coverage.level = levels.key AND coverage.bucket = levels.value
    JOIN topology_intervals t ON t.rowid = coverage.interval_id
    JOIN topology_identities i ON i.identity = 'observer:' || t.observer_id
    LEFT JOIN retirements r ON r.node_id = printf('n%08d', i.node_id) AND r.retired_at <= lookup.at
    WHERE r.node_id IS NULL
  `);
  function anchorOwnersAt(anchors: readonly string[], at: number) {
    const owners = new Map<string, Set<number>>();
    for (const { anchor, nodeId } of liveClaims.all(
      at,
      JSON.stringify(anchors),
      topologyAnchorBuckets(at),
    ) as {
      anchor: string;
      nodeId: number;
    }[]) {
      const nodes = owners.get(anchor) ?? new Set<number>();
      nodes.add(nodeId);
      owners.set(anchor, nodes);
    }
    return owners;
  }

  const addSelfObservation = sqlite.prepare(
    "INSERT INTO self_observations VALUES (?, ?) ON CONFLICT DO NOTHING",
  );
  const activeCollectorLeasesAt = sqlite.prepare(`
    SELECT observer_id AS observerId, collector_id AS collectorId,
      valid_from AS validFrom, valid_to AS validTo
    FROM collector_leases
    WHERE valid_from <= ? AND valid_to > ?
    ORDER BY observer_id, collector_id, valid_from DESC
  `);
  const coveringCollectorLease = sqlite.prepare(`
    SELECT observer_id AS observerId, collector_id AS collectorId,
      valid_from AS validFrom, valid_to AS validTo
    FROM collector_leases
    WHERE observer_id = ? AND collector_id = ? AND valid_from <= ? AND valid_to > ?
    ORDER BY valid_from DESC
    LIMIT 1
  `);

  function topologyReportAt(at: string) {
    return `
      SELECT json_array(json_array(o.observed_at, o.envelope_id, o.collector_version))
      FROM topology_reports o
      WHERE o.observer_id = t.observer_id AND o.collector_id = t.collector_id
        AND o.topology_id IS NOT NULL
        AND o.observed_at BETWEEN t.valid_from AND min(${at}, t.valid_to - 1)
      ORDER BY o.observed_at DESC, o.envelope_id DESC LIMIT 1
    `;
  }
  const readIntervals = sqlite.prepare(`
    WITH cutoff AS (SELECT ? AS at, ? AS snapshot_at)
    SELECT t.observer_id AS observerId, stamp.value ->> 0 AS observedAt, t.valid_to AS validTo, t.output
    FROM topology_intervals t CROSS JOIN cutoff
    JOIN json_each((${topologyReportAt("cutoff.at")})) stamp
    WHERE t.valid_to > cutoff.at AND t.valid_from <= cutoff.snapshot_at
    ORDER BY t.observer_id, t.collector_id
  `);
  const readIdentities = sqlite.prepare(`
    SELECT identity, printf('n%08d', node_id) AS nodeId FROM topology_identities ORDER BY identity
  `);
  const readObservers = sqlite.prepare(`
    SELECT observer_id AS observerId, max(observed_at) AS lastSelfAt
    FROM all_self_observations WHERE observed_at <= ? GROUP BY observer_id ORDER BY observer_id
  `);
  const onlineObserversAt = sqlite.prepare(`
    SELECT DISTINCT
      printf('n%08d', coalesce(n.alias_of, i.node_id)) AS nodeId,
      t.observer_id AS observerId,
      t.output AS output
    FROM topology_intervals t
    JOIN topology_identities i ON i.identity = 'observer:' || t.observer_id
    JOIN topology_nodes n ON n.id = i.node_id
    LEFT JOIN retirements r
      ON r.node_id = printf('n%08d', coalesce(n.alias_of, i.node_id)) AND r.retired_at <= ?
    WHERE t.valid_from <= ? AND t.valid_to > ? AND r.node_id IS NULL
    ORDER BY nodeId ASC, t.observer_id ASC
  `);
  const revisionSelect = `
    SELECT printf('n%08d', rev.node_id) AS nodeId, rev.key, rev.value,
      rev.previous_value AS previousValue, rev.first_ms AS firstMs, c.value ->> 0 AS observedAt,
      c.value ->> 4 AS observerId, c.value ->> 1 AS collectorId, c.value ->> 3 AS collectorVersion
  `;
  const readRevisions = sqlite.prepare(`
    WITH visible AS (
      SELECT *, row_number() OVER (PARTITION BY node_id, key
        ORDER BY first_ms DESC) AS precedence
      FROM attribute_revisions WHERE first_ms <= ?
    )
    ${revisionSelect}
    FROM visible rev
    ${latestAttributeConfirmation}
    WHERE precedence = 1 ORDER BY rev.node_id, rev.key
  `);
  const readSingleNodeAttributes = sqlite.prepare(`
    WITH visible AS (
      SELECT *, row_number() OVER (PARTITION BY key
        ORDER BY first_ms DESC) AS precedence
      FROM attribute_revisions WHERE node_id = ? AND first_ms <= ?
    )
    ${revisionSelect}
    FROM visible rev
    ${latestAttributeConfirmation}
    WHERE precedence = 1 ORDER BY rev.key
  `);
  const readSingleNodeAttribute = sqlite.prepare(`
    ${revisionSelect}
    FROM attribute_revisions rev
    ${latestAttributeConfirmation}
    WHERE rev.node_id = ? AND rev.key = ? AND rev.first_ms <= ?
    ORDER BY rev.first_ms DESC
    LIMIT 1
  `);
  const readNodeActiveIntervals = sqlite.prepare(`
    SELECT t.output FROM topology_intervals t
    JOIN topology_identities i ON i.identity = 'observer:' || t.observer_id
    WHERE i.node_id = ? AND t.valid_from <= ? AND t.valid_to > ?
  `);
  const readNodeRevisions = sqlite.prepare(`
    WITH visible AS (SELECT * FROM attribute_revisions WHERE node_id = ? AND first_ms <= ?)
    ${revisionSelect}
    FROM visible rev
    ${latestAttributeConfirmation}
    ORDER BY firstMs DESC, rev.node_id, rev.key
  `);
  const attributeTimelineAll = sqlite.prepare(`
    SELECT printf('n%08d', rev.node_id) AS nodeId, rev.key, rev.value,
      rev.previous_value AS previousValue, rev.first_ms AS firstMs, c.value ->> 0 AS observedAt,
      c.value ->> 4 AS observerId, c.value ->> 1 AS collectorId, c.value ->> 3 AS collectorVersion
    FROM attribute_revisions rev
    ${latestAttributeConfirmation}
    WHERE rev.first_ms BETWEEN ? AND ?
    ORDER BY rev.first_ms DESC
  `);
  const attributeTimelineByNode = sqlite.prepare(`
    SELECT printf('n%08d', rev.node_id) AS nodeId, rev.key, rev.value,
      rev.previous_value AS previousValue, rev.first_ms AS firstMs, c.value ->> 0 AS observedAt,
      c.value ->> 4 AS observerId, c.value ->> 1 AS collectorId, c.value ->> 3 AS collectorVersion
    FROM attribute_revisions rev
    ${latestAttributeConfirmation}
    WHERE rev.node_id = ? AND rev.first_ms BETWEEN ? AND ?
    ORDER BY rev.first_ms DESC
  `);
  const attributeTimelineByKey = sqlite.prepare(`
    SELECT printf('n%08d', rev.node_id) AS nodeId, rev.key, rev.value,
      rev.previous_value AS previousValue, rev.first_ms AS firstMs, c.value ->> 0 AS observedAt,
      c.value ->> 4 AS observerId, c.value ->> 1 AS collectorId, c.value ->> 3 AS collectorVersion
    FROM attribute_revisions rev
    ${latestAttributeConfirmation}
    WHERE rev.node_id = ? AND rev.key = ? AND rev.first_ms = ?
    LIMIT 1
  `);
  const recordDisconnection = sqlite.prepare(`
    INSERT INTO disconnection_records VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING
  `);
  const attributeKeysAt = sqlite.prepare(
    "SELECT DISTINCT key FROM attribute_revisions WHERE node_id = ? AND first_ms <= ? ORDER BY key",
  );
  const firstAttributeObservation = sqlite.prepare(
    "SELECT min(first_ms) AS observedAt FROM attribute_revisions WHERE node_id = ? AND key = ? AND first_ms <= ?",
  );
  const attributeRevisionsPage = sqlite.prepare(`
    WITH visible AS (
      SELECT * FROM attribute_revisions
      WHERE node_id = ? AND key = ? AND first_ms BETWEEN ? AND ?
      ORDER BY first_ms DESC
      LIMIT ?
    )
    ${revisionSelect}
    FROM visible rev
    ${latestAttributeConfirmation}
    ORDER BY rev.first_ms DESC
  `);
  const attributeRevisionsPageAfterCursor = sqlite.prepare(`
    WITH visible AS (
      SELECT * FROM attribute_revisions
      WHERE node_id = ? AND key = ? AND first_ms BETWEEN ? AND ?
        AND first_ms < ?
      ORDER BY first_ms DESC
      LIMIT ?
    )
    ${revisionSelect}
    FROM visible rev
    ${latestAttributeConfirmation}
    ORDER BY rev.first_ms DESC
  `);
  const disconnectionSummaryColumns = `
    observer_id AS observerId, started_at AS startedAt, recovered_at AS recoveredAt,
    length(CAST(snapshot AS BLOB)) AS snapshotBytes,
    coalesce(json_array_length(snapshot, '$.recent'), 0) AS snapshotEntries
  `;
  const disconnectionSummaryColumnsForNode = `
    r.observer_id AS observerId, r.started_at AS startedAt, r.recovered_at AS recoveredAt,
    length(CAST(r.snapshot AS BLOB)) AS snapshotBytes,
    coalesce(json_array_length(r.snapshot, '$.recent'), 0) AS snapshotEntries
  `;
  const disconnectionTimelineAll = sqlite.prepare(`
    SELECT ${disconnectionSummaryColumns}
    FROM disconnection_records WHERE recovered_at BETWEEN ? AND ?
    ORDER BY recovered_at DESC
  `);
  const disconnectionTimelineByNode = sqlite.prepare(`
    SELECT ${disconnectionSummaryColumnsForNode}
    FROM disconnection_records r
    WHERE r.recovered_at BETWEEN ? AND ?
      AND EXISTS (
        SELECT 1 FROM topology_identities i
        WHERE i.identity = 'observer:' || r.observer_id AND i.node_id = ?
      )
    ORDER BY r.recovered_at DESC
  `);
  const disconnectionTimelineByObserver = sqlite.prepare(`
    SELECT ${disconnectionSummaryColumns}
    FROM disconnection_records
    WHERE recovered_at BETWEEN ? AND ? AND observer_id = ?
    ORDER BY recovered_at DESC
  `);
  const disconnectionByRef = sqlite.prepare(`
    SELECT observer_id AS observerId, started_at AS startedAt, recovered_at AS recoveredAt, snapshot
    FROM disconnection_records
    WHERE observer_id = ? AND started_at = ? AND recovered_at = ?
    LIMIT 1
  `);
  const readNodeDisconnections = sqlite.prepare(`
    SELECT ${disconnectionSummaryColumnsForNode}
    FROM disconnection_records r
    JOIN topology_identities i ON i.identity = 'observer:' || r.observer_id
    WHERE i.node_id = ? AND r.recovered_at <= ?
    ORDER BY r.recovered_at DESC, r.observer_id, r.started_at
  `);
  const findAlias = nodeSelect(
    `
    SELECT printf('n%08d', coalesce(alias_of, id)) AS nodeId
    FROM topology_nodes WHERE id = ?
  `,
    sqlite,
  );
  const lastSeen = sqlite.prepare(`
    WITH lookup AS (SELECT ? AS node_id, ? AS at, ? AS peer_id, ? AS peer_at)
    SELECT max(at) AS observedAt FROM (
      SELECT s.observed_at AS at FROM all_self_observations s CROSS JOIN lookup
      JOIN topology_identities i ON i.identity = 'observer:' || s.observer_id
      WHERE i.node_id = lookup.node_id AND s.observed_at <= lookup.at
      UNION ALL
      SELECT stamp.value ->> 0 AS at FROM topology_intervals t CROSS JOIN lookup
      JOIN json_each(t.output, '$.neighbors') peer
      JOIN json_each(peer.value, '$.anchors') anchor
      JOIN topology_identities i ON i.identity = 'anchor:' || anchor.value
      JOIN topology_identities reporter ON reporter.identity = 'observer:' || t.observer_id
      LEFT JOIN retirements r ON r.node_id = printf('n%08d', reporter.node_id)
      JOIN json_each((${topologyReportAt("min(lookup.peer_at, coalesce(r.retired_at - 1, lookup.peer_at))")})) stamp
      WHERE i.node_id = lookup.peer_id AND t.valid_from <= lookup.peer_at AND t.valid_to > t.valid_from
    )
  `);
  const gatewayChanges = sqlite.prepare(`
    WITH cutoff AS (SELECT ? AS at, ? AS gateway), routes AS (
      SELECT t.observer_id, t.collector_id, t.valid_from, t.valid_to
      FROM topology_intervals t CROSS JOIN cutoff
      WHERE t.valid_from <= cutoff.at AND EXISTS (
        SELECT 1 FROM json_each(t.output, '$.lanInterfaces') port
        WHERE json_extract(port.value, '$.gatewayIp') = cutoff.gateway
      )
    ), earliest AS (
      SELECT min(valid_from) AS observedAt FROM routes
    ), changes AS (
      SELECT valid_from AS observedAt FROM topology_intervals CROSS JOIN cutoff
      WHERE valid_from BETWEEN (SELECT observedAt FROM earliest) AND cutoff.at
      UNION
      SELECT valid_to AS observedAt FROM topology_intervals CROSS JOIN cutoff
      WHERE valid_to BETWEEN (SELECT observedAt FROM earliest) AND cutoff.at
      UNION
      SELECT retired_at AS observedAt FROM retirements CROSS JOIN cutoff
      WHERE retired_at BETWEEN (SELECT observedAt FROM earliest) AND cutoff.at
    ), ranges AS (
      SELECT observedAt AS first_at,
        coalesce(lead(observedAt) OVER (ORDER BY observedAt) - 1, cutoff.at) AS last_at
      FROM changes CROSS JOIN cutoff
    ), shared AS (
      SELECT ranges.first_at, ranges.last_at
      FROM ranges JOIN routes ON routes.valid_from <= ranges.first_at AND routes.valid_to > ranges.first_at
      GROUP BY ranges.first_at HAVING count(DISTINCT routes.observer_id) >= 2
    )
    SELECT first_at AS observedAt FROM shared
    UNION
    SELECT stamp.value ->> 0 AS observedAt
    FROM shared JOIN routes t ON t.valid_from <= shared.first_at AND t.valid_to > shared.first_at
    JOIN json_each((${topologyReportAt("shared.last_at")})) stamp
    WHERE stamp.value ->> 0 >= shared.first_at
    ORDER BY observedAt DESC
  `);
  const findObserver = nodeSelect(
    `
    SELECT printf('n%08d', node_id) AS nodeId
    FROM topology_identities WHERE identity = ?
  `,
    sqlite,
  );
  const hasSelfObservation = sqlite.prepare(`
    SELECT 1 FROM all_self_observations s
    JOIN topology_identities i ON i.identity = 'observer:' || s.observer_id
    WHERE i.node_id = ? AND s.observed_at <= ?
    LIMIT 1
  `);
  const lastSelfObservation = sqlite.prepare(`
    SELECT max(s.observed_at) AS observedAt FROM all_self_observations s
    JOIN topology_identities i ON i.identity = 'observer:' || s.observer_id
    WHERE i.node_id = ? AND s.observed_at <= ?
  `);
  const activeNeighborObservation = sqlite.prepare(`
    WITH cutoff AS (SELECT ? AS retired_at, ? AS active_from, ? AS active_to),
    active_intervals AS (
      SELECT reporter.node_id AS reporter_id, t.observer_id, stamp.value ->> 0 AS valid_from, t.output
      FROM topology_intervals t CROSS JOIN cutoff
      JOIN json_each((${topologyReportAt("cutoff.active_from")})) stamp
      JOIN topology_identities reporter ON reporter.identity = 'observer:' || t.observer_id
      LEFT JOIN retirements r
        ON r.node_id = printf('n%08d', reporter.node_id) AND r.retired_at <= cutoff.retired_at
      WHERE t.valid_from <= cutoff.active_from AND t.valid_to > cutoff.active_to AND r.node_id IS NULL
    ),
    live_owners AS (
      SELECT DISTINCT a.value AS anchor, ai.reporter_id AS owner_id
      FROM active_intervals ai
      JOIN json_each(ai.output, '$.anchors') a
    ),
    neighbor_claims AS (
      SELECT
        ai.reporter_id,
        ai.observer_id,
        ai.valid_from,
        json_extract(peer.value, '$.name') AS name,
        CASE json_extract(peer.value, '$.contact.active')
          WHEN 0 THEN json_extract(peer.value, '$.contact.lastSeenAt')
          ELSE ai.valid_from
        END AS contact_at,
        (
          SELECT count(DISTINCT lo.owner_id)
          FROM json_each(peer.value, '$.anchors') pa
          JOIN live_owners lo ON lo.anchor = pa.value
        ) AS owner_count,
        (
          SELECT min(lo.owner_id)
          FROM json_each(peer.value, '$.anchors') pa
          JOIN live_owners lo ON lo.anchor = pa.value
        ) AS unique_owner_id,
        (
          SELECT i.node_id
          FROM topology_identities i
          WHERE i.identity = 'anchor:' || json_extract(peer.value, '$.anchors[0]')
          LIMIT 1
        ) AS fallback_id
      FROM active_intervals ai
      JOIN json_each(ai.output, '$.neighbors') peer
    ), resolved AS (
    SELECT * FROM neighbor_claims WHERE reporter_id != ?
      AND NOT EXISTS (
        SELECT 1 FROM retirements tr
        WHERE tr.node_id = printf('n%08d', ?) AND tr.retired_at <= ?
      )
      AND CASE
            WHEN owner_count = 1 THEN unique_owner_id
            WHEN owner_count > 1 THEN NULL
            ELSE fallback_id
          END = ?
    )
    SELECT
      max(valid_from) AS observedAt,
      max(contact_at) AS lastSeenAt,
      (SELECT name FROM resolved WHERE name IS NOT NULL
        ORDER BY valid_from DESC, observer_id ASC, name ASC LIMIT 1) AS name
    FROM resolved
  `);
  const hasAttributeConfirmationAt = sqlite.prepare(`
    SELECT 1 FROM attribute_revisions
    WHERE node_id = ? AND first_ms <= ?
    LIMIT 1
  `);
  function claimSelect(active: boolean) {
    const { observer, collector, version, envelope, time, lease } = active
      ? {
          observer: "t.observer_id",
          collector: "t.collector_id",
          version: "stamp.value ->> 2",
          envelope: "stamp.value ->> 1",
          time: "stamp.value ->> 0",
          lease: "t.valid_to",
        }
      : {
          observer: "o.observer_id",
          collector: "o.collector_id",
          version: "o.collector_version",
          envelope: "o.envelope_id",
          time: "o.observed_at",
          lease: "o.observed_at + o.lease_ms",
        };
    return `
      SELECT ${observer} AS observerId, ${collector} AS collectorId,
        ${version} AS collectorVersion, ${envelope} AS envelopeId, ${time} AS validFrom,
        (
          SELECT printf('n%08d', coalesce(n.alias_of, i.node_id))
          FROM topology_identities i JOIN topology_nodes n ON n.id = i.node_id
          WHERE i.identity = 'observer:' || ${observer}
          LIMIT 1
        ) AS nodeId,
        min(coalesce((
          SELECT successor.observed_at FROM observations successor
          WHERE successor.observer_id = ${observer} AND successor.collector_id = ${collector}
            AND successor.topology_id IS NOT NULL
            AND (successor.observed_at, successor.envelope_id) > (${time}, ${envelope})
          ORDER BY successor.observed_at, successor.envelope_id LIMIT 1
        ), t.valid_to, ${lease}), coalesce(t.valid_to, ${lease})) AS validTo
    `;
  }
  const readClaimsAt = sqlite.prepare(`
    WITH cutoff AS (SELECT ? AS at, ? AS active_to)
    ${claimSelect(true)}, t.output
    FROM topology_intervals t CROSS JOIN cutoff
    JOIN json_each((${topologyReportAt("cutoff.at")})) stamp
    WHERE t.valid_from <= cutoff.at AND t.valid_to > cutoff.active_to
      AND (? IS NULL OR t.observer_id = ?)
      AND (? IS NULL OR t.collector_id = ?)
    ORDER BY t.observer_id, t.collector_id
  `);
  const readClaimsByEnvelope = sqlite.prepare(`
    ${claimSelect(false)}, p.output
    FROM observations o
    JOIN topology_payloads p ON p.id = o.topology_id
    LEFT JOIN topology_intervals t ON t.observer_id = o.observer_id AND t.collector_id = o.collector_id
      AND t.valid_from <= o.observed_at AND t.valid_to > o.observed_at
    WHERE o.envelope_id = ? AND o.topology_id IS NOT NULL
      AND (? IS NULL OR o.observer_id = ?)
      AND (? IS NULL OR o.collector_id = ?)
    ORDER BY o.observed_at DESC, o.observer_id, o.collector_id
  `);
  const latestSelfObserver = sqlite.prepare(`
    SELECT s.observer_id AS observerId
    FROM all_self_observations s
    JOIN topology_identities i ON i.identity = 'observer:' || s.observer_id
    WHERE i.node_id = ? AND s.observed_at <= ?
    ORDER BY s.observed_at DESC, s.observer_id DESC
    LIMIT 1
  `);
  const activeSelfAnchor = sqlite.prepare(`
    WITH lookup AS (SELECT ? AS node_id, ? AS at, ? AS until)
    SELECT json_extract(t.output, '$.anchors[0]') AS anchor
    FROM topology_intervals t CROSS JOIN lookup
    JOIN json_each((${topologyReportAt("lookup.at")})) stamp
    JOIN topology_identities i ON i.identity = 'observer:' || t.observer_id
    WHERE i.node_id = lookup.node_id AND t.valid_from <= lookup.at AND t.valid_to > lookup.until
      AND json_array_length(t.output, '$.anchors') > 0
    ORDER BY stamp.value ->> 0 DESC, t.collector_id ASC
    LIMIT 1
  `);
  const latestSelfAnchor = sqlite.prepare(`
    WITH lookup AS (SELECT ? AS node_id, ? AS at)
    SELECT json_extract(t.output, '$.anchors[0]') AS anchor
    FROM topology_intervals t CROSS JOIN lookup
    JOIN json_each((${topologyReportAt("lookup.at")})) stamp
    JOIN topology_identities i ON i.identity = 'observer:' || t.observer_id
    WHERE i.node_id = lookup.node_id AND t.valid_from <= lookup.at
      AND json_array_length(t.output, '$.anchors') > 0
    ORDER BY stamp.value ->> 0 DESC, t.collector_id ASC
    LIMIT 1
  `);
  const latestNeighborAnchor = sqlite.prepare(`
    WITH lookup AS (SELECT ? AS node_id, ? AS at)
    SELECT json_extract(peer.value, '$.anchors[0]') AS anchor
    FROM topology_intervals t CROSS JOIN lookup
    JOIN json_each((${topologyReportAt("lookup.at")})) stamp
    JOIN json_each(t.output, '$.neighbors') peer
    JOIN json_each(peer.value, '$.anchors') a
    JOIN topology_identities i ON i.identity = 'anchor:' || a.value
    WHERE i.node_id = lookup.node_id AND t.valid_from <= lookup.at
      AND json_array_length(peer.value, '$.anchors') > 0
    ORDER BY stamp.value ->> 0 DESC, t.observer_id ASC
    LIMIT 1
  `);
  const boundAnchorIdentity = sqlite.prepare(`
    SELECT substr(identity, 8) AS anchor
    FROM topology_identities
    WHERE node_id = ? AND identity GLOB 'anchor:*'
    ORDER BY rowid ASC
    LIMIT 1
  `);
  const lanPortIntervals = sqlite.prepare(`
    WITH cutoff AS (SELECT ? AS node_id, ? AS at)
    SELECT t.valid_from AS validFrom, t.valid_to AS validTo, stamp.value ->> 0 AS observedAt
    FROM topology_intervals t CROSS JOIN cutoff
    JOIN json_each((${topologyReportAt("cutoff.at")})) stamp
    JOIN topology_identities i ON i.identity = 'observer:' || t.observer_id
    WHERE i.node_id = cutoff.node_id AND t.valid_from <= cutoff.at
      AND EXISTS (
        SELECT 1 FROM json_each(t.output, '$.lanInterfaces') p
        WHERE json_extract(p.value, '$.interface') = ?
          AND json_extract(p.value, '$.cidr') = ?
      )
    ORDER BY t.valid_from DESC
    LIMIT 8
  `);
  const overlapStarts = sqlite.prepare(`
    SELECT DISTINCT valid_from AS observedAt
    FROM topology_intervals
    WHERE valid_from > ? AND valid_from <= ?
    ORDER BY valid_from DESC
    LIMIT 4
  `);
  const differentLanMembership = sqlite.prepare(`
    WITH original_interfaces AS (
      SELECT DISTINCT value ->> 0 AS node_id, value ->> 1 AS interface_name
      FROM json_each(?)
    )
    SELECT min(max(t.valid_from, ?)) AS observedAt
    FROM original_interfaces original
    JOIN topology_identities i ON i.node_id = original.node_id
      AND i.identity GLOB 'observer:*'
    JOIN topology_intervals t ON t.observer_id = substr(i.identity, 10)
      AND t.valid_from <= ? AND t.valid_to > ?
    JOIN json_each(t.output, '$.lanInterfaces') p
      ON p.value ->> 'interface' = original.interface_name
    WHERE json_type(p.value, '$.networkMembership') = 'object'
      AND json_array(p.value ->> '$.networkMembership.namespace',
        p.value ->> '$.networkMembership.id') IS NOT ?
  `);

  function disconnection({
    observerId,
    startedAt,
    recoveredAt,
    snapshot,
  }: DisconnectionRow): DisconnectionRecord {
    const nodeId = findObserver(`observer:${observerId}`);
    return {
      kind: "disconnectionRecord",
      observedAt: recoveredAt,
      observerId,
      startedAt,
      recoveredAt,
      ...(nodeId === undefined ? {} : { nodeId }),
      frozenSnapshot: JSON.parse(
        snapshot,
      ) as DisconnectionReport["frozenSnapshot"],
    };
  }

  function disconnectionSummary({
    observerId,
    startedAt,
    recoveredAt,
    snapshotBytes,
    snapshotEntries,
  }: DisconnectionSummaryRow): DisconnectionRecordSummary {
    const nodeId = findObserver(`observer:${observerId}`);
    return {
      kind: "disconnectionRecord",
      observedAt: recoveredAt,
      observerId,
      startedAt,
      recoveredAt,
      ...(nodeId === undefined ? {} : { nodeId }),
      eventRef: encodeDisconnectionRecordRef({
        observerId,
        startedAt,
        recoveredAt,
      }),
      snapshotSummary: {
        bytes: snapshotBytes,
        entries: snapshotEntries,
      },
    };
  }

  function attributeTimelineEntry(row: RevisionRow): AttributeTimelineEntry {
    const event: AttributeTimelineEvent = {
      kind: "attributeRevision",
      observedAt: row.firstMs,
      nodeId: row.nodeId,
      key: row.key,
      revision: attributeRevision(row),
    };
    return { ...event, eventRef: encodeTimelineEventRef(event) };
  }

  function disconnectionTimelineEntry(
    row: DisconnectionRow,
  ): TimelineEventEntry {
    const event = disconnection(row);
    return { ...event, eventRef: encodeTimelineEventRef(event) };
  }

  function canonicalNodeNumericId(nodeId: string): string | undefined {
    const canonical = /^n[0-9]{8,}$/u.test(nodeId)
      ? (findAlias(nodeId.slice(1)) ?? nodeId)
      : nodeId;
    return /^n[0-9]{8,}$/u.test(canonical) ? canonical.slice(1) : undefined;
  }

  function readNeighborDiscoveryAt(nodeId: string, at: number) {
    const id = canonicalNodeNumericId(nodeId);
    if (id === undefined) return undefined;
    const numericId = Number(id);
    const row = activeNeighborObservation.get(
      at,
      at,
      at,
      numericId,
      numericId,
      at,
      numericId,
    ) as {
      observedAt: number | null;
      lastSeenAt: number | null;
      name: string | null;
    };
    if (row.observedAt === null) return undefined;
    return {
      observedAt: row.observedAt,
      lastSeenAt: row.lastSeenAt ?? undefined,
      name: row.name ?? undefined,
    };
  }

  return {
    maintainAttributes: attributeIntervals.maintain,
    /** Updates derived data only after the surrounding transaction accepts a new envelope ID. */
    record(envelope: ObservationEnvelope): void {
      const {
        observerId,
        observedAt,
        leaseMs,
        output: { topology, attributes },
      } = envelope;
      const nodeId = bind(topology?.anchors ?? [], observerId);
      addSelfObservation.run(observerId, observedAt);
      if (leaseMs !== undefined) recordTopologyIntervals(envelope);
      if (topology !== undefined && leaseMs !== undefined) {
        if (topology.neighbors?.length) {
          const anchors = [
            ...new Set(topology.neighbors.flatMap((peer) => peer.anchors)),
          ];
          const owners = anchorOwnersAt(anchors, observedAt);
          for (const peer of topology.neighbors) {
            const id = resolveNeighborId(peer.anchors, owners, () =>
              bind(peer.anchors),
            );
            if (id !== undefined) {
              for (const anchor of peer.anchors)
                addIdentity.run(`anchor:${anchor}`, id);
            }
          }
        }
      }
      for (const [key, value] of Object.entries(attributes ?? {}))
        attributeIntervals.record(nodeId, key, value, envelope);
    },
    nodeIdForObserver: (observerId: string): string | undefined =>
      findObserver(`observer:${observerId}`),
    recordDisconnection(
      observerId: string,
      { startedAt, recoveredAt, frozenSnapshot }: DisconnectionReport,
    ): boolean {
      return (
        recordDisconnection.run(
          observerId,
          startedAt,
          recoveredAt,
          JSON.stringify(frozenSnapshot),
        ).changes === 1
      );
    },
    readAttributeTimelineEntries(
      from: number,
      at: number,
      limit: number,
      options?: {
        cursor?: TimelineCursor | undefined;
        nodeId?: string | undefined;
      },
    ): AttributeTimelineEntry[] {
      const upperAt =
        options?.cursor === undefined
          ? at
          : Math.min(at, options.cursor.observedAt);
      if (upperAt < from) return [];
      let rows: Iterable<RevisionRow>;
      if (options?.nodeId !== undefined) {
        const id = canonicalNodeNumericId(options.nodeId);
        if (id === undefined) return [];
        rows = attributeTimelineByNode.iterate(
          at,
          id,
          from,
          upperAt,
        ) as Iterable<RevisionRow>;
      } else {
        rows = attributeTimelineAll.iterate(
          at,
          from,
          upperAt,
        ) as Iterable<RevisionRow>;
      }
      return collectTimelineSlice(
        rows,
        attributeTimelineEntry,
        limit,
        options?.cursor,
      );
    },
    readDisconnectionTimelineEntries(
      from: number,
      at: number,
      limit: number,
      options?: {
        cursor?: TimelineCursor | undefined;
        nodeId?: string | undefined;
        observerId?: string | undefined;
      },
    ): DisconnectionRecordSummary[] {
      const upperAt =
        options?.cursor === undefined
          ? at
          : Math.min(at, options.cursor.observedAt);
      if (upperAt < from) return [];
      let rows: Iterable<DisconnectionSummaryRow>;
      if (options?.nodeId !== undefined) {
        const id = canonicalNodeNumericId(options.nodeId);
        if (id !== undefined) {
          rows = disconnectionTimelineByNode.iterate(
            from,
            upperAt,
            id,
          ) as Iterable<DisconnectionSummaryRow>;
        } else if (options.observerId !== undefined) {
          rows = disconnectionTimelineByObserver.iterate(
            from,
            upperAt,
            options.observerId,
          ) as Iterable<DisconnectionSummaryRow>;
        } else {
          return [];
        }
      } else {
        rows = disconnectionTimelineAll.iterate(
          from,
          upperAt,
        ) as Iterable<DisconnectionSummaryRow>;
      }
      return collectTimelineSlice(
        rows,
        disconnectionSummary,
        limit,
        options?.cursor,
      );
    },
    readAttributeTimelineEvent(
      ref: Extract<DecodedTimelineEventRef, { kind: "attributeRevision" }>,
      at: number,
    ): TimelineEventEntry | undefined {
      if (ref.firstMs > at || !/^n[0-9]{8,}$/u.test(ref.nodeId))
        return undefined;
      const row = attributeTimelineByKey.get(
        at,
        ref.nodeId.slice(1),
        ref.key,
        ref.firstMs,
      ) as RevisionRow | undefined;
      return row === undefined ? undefined : attributeTimelineEntry(row);
    },
    readDisconnectionTimelineEvent(
      ref: Extract<DecodedTimelineEventRef, { kind: "disconnectionRecord" }>,
      at: number,
    ): TimelineEventEntry | undefined {
      if (ref.recoveredAt > at) return undefined;
      const row = disconnectionByRef.get(
        ref.observerId,
        ref.startedAt,
        ref.recoveredAt,
      ) as DisconnectionRow | undefined;
      return row === undefined ? undefined : disconnectionTimelineEntry(row);
    },
    readNodeBlame(this: void, nodeId: string, at: number) {
      if (!/^n[0-9]{8,}$/u.test(nodeId)) return {};
      const id = nodeId.slice(1);
      const history = new Map<string, AttributeRevision[]>();
      for (const row of readNodeRevisions.all(id, at, at) as RevisionRow[]) {
        const revisions = history.get(row.key) ?? [];
        revisions.push(attributeRevision(row));
        history.set(row.key, revisions);
      }
      return {
        attributeHistory: Object.fromEntries(history),
        disconnectionRecords: (
          readNodeDisconnections.all(id, at) as DisconnectionSummaryRow[]
        ).map(disconnectionSummary),
      };
    },
    listAttributeKeys(nodeId: string, at = Number.MAX_SAFE_INTEGER): string[] {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined) return [];
      return (attributeKeysAt.all(id, at) as { key: string }[]).map(
        ({ key }) => key,
      );
    },
    firstAttributeObservationAt(
      nodeId: string,
      key: string,
      knownBefore = Number.MAX_SAFE_INTEGER,
    ): number | undefined {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined) return undefined;
      const row = firstAttributeObservation.get(id, key, knownBefore) as {
        observedAt: number | null;
      };
      return row.observedAt ?? undefined;
    },
    readNodeAttributeRevisionWithRefAt(
      nodeId: string,
      key: string,
      at: number,
    ): { revisionRef: string; revision: AttributeRevision } | undefined {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined) return undefined;
      const row = readSingleNodeAttribute.get(at, id, key, at) as
        | RevisionRow
        | undefined;
      if (row === undefined) return undefined;
      return {
        revisionRef: encodeAttributeRevisionRef(row.firstMs),
        revision: attributeRevision(row),
      };
    },
    readAttributeRevisions(
      nodeId: string,
      key: string,
      {
        from,
        at,
        limit,
        cursor,
      }: {
        from: number;
        at: number;
        limit: number;
        cursor?: AttributeRevisionCursor | undefined;
      },
    ): { revisions: AttributeRevisionEntry[]; nextCursor?: string } {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined || from > at) return { revisions: [] };
      const rows = (
        cursor === undefined
          ? attributeRevisionsPage.all(id, key, from, at, limit + 1, at)
          : attributeRevisionsPageAfterCursor.all(
              id,
              key,
              from,
              at,
              cursor.firstMs,
              limit + 1,
              at,
            )
      ) as RevisionRow[];
      const hasMore = rows.length > limit;
      const page = (hasMore ? rows.slice(0, limit) : rows).map((row) => ({
        ...attributeRevision(row),
        revisionRef: encodeAttributeRevisionRef(row.firstMs),
      }));
      const last = hasMore ? page.at(-1) : undefined;
      return {
        revisions: page,
        ...(last === undefined
          ? {}
          : {
              nextCursor: encodeAttributeRevisionCursor(last.firstMs),
            }),
      };
    },
    readAttributeRevisionByRef(
      nodeId: string,
      key: string,
      at: number,
      ref: DecodedAttributeRevisionRef,
    ): AttributeRevision | undefined {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined || ref.firstMs > at) return undefined;
      const row = attributeTimelineByKey.get(at, id, key, ref.firstMs) as
        | RevisionRow
        | undefined;
      return row === undefined ? undefined : attributeRevision(row);
    },
    lastObservedAt(this: void, nodeId: string, at: number): number | undefined {
      if (!/^n[0-9]{8,}$/u.test(nodeId)) return undefined;
      const id = nodeId.slice(1);
      return (
        (lastSeen.get(id, at, id, at) as { observedAt: number | null })
          .observedAt ?? undefined
      );
    },
    /** Loads candidate observation times while at least two observers reported this next hop. */
    *sharedGatewayObservationTimes(
      this: void,
      address: string,
      at: number,
    ): Iterable<number> {
      for (const { observedAt } of gatewayChanges.iterate(
        at,
        address,
      ) as Iterable<{ observedAt: number }>)
        yield observedAt;
    },
    hasObservedNode(this: void, nodeId: string): boolean {
      return (
        /^n[0-9]{8,}$/u.test(nodeId) && findAlias(nodeId.slice(1)) !== undefined
      );
    },
    hasObservedNodeAt(this: void, nodeId: string, at: number): boolean {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined) return false;
      return (
        (lastSeen.get(id, at, id, at) as { observedAt: number | null })
          .observedAt !== null ||
        hasAttributeConfirmationAt.get(id, at) !== undefined
      );
    },
    hasSelfObservationAt(this: void, nodeId: string, at: number): boolean {
      const id = canonicalNodeNumericId(nodeId);
      return id !== undefined && hasSelfObservation.get(id, at) !== undefined;
    },
    lastSelfObservationAt(
      this: void,
      nodeId: string,
      at: number,
    ): number | undefined {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined) return undefined;
      return (
        (lastSelfObservation.get(id, at) as { observedAt: number | null })
          .observedAt ?? undefined
      );
    },
    activeNeighborObservedAt: (
      nodeId: string,
      at: number,
    ): number | undefined => readNeighborDiscoveryAt(nodeId, at)?.observedAt,
    readNeighborDiscoveryAt,
    resolveNodeId(nodeId: string): string {
      return /^n[0-9]{8,}$/u.test(nodeId)
        ? (findAlias(nodeId.slice(1)) ?? nodeId)
        : nodeId;
    },
    readNodeAttributeAt(
      this: void,
      nodeId: string,
      key: string,
      at: number,
    ): AttributeRevision | undefined {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined) return undefined;
      const row = readSingleNodeAttribute.get(at, id, key, at) as
        | RevisionRow
        | undefined;
      return row === undefined ? undefined : attributeRevision(row);
    },
    readNodeAttributesAt(
      this: void,
      nodeId: string,
      at: number,
    ): Record<string, AttributeRevision> {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined) return {};
      const rows = readSingleNodeAttributes.all(id, at, at) as RevisionRow[];
      return Object.fromEntries(
        rows.map((row) => [row.key, attributeRevision(row)]),
      );
    },
    readNodeOnlineStateAt(
      this: void,
      nodeId: string,
      at: number,
    ): NodeSurface["onlineState"] {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined) return "unmanaged";
      if (hasSelfObservation.get(id, at) === undefined) return "unmanaged";
      for (const { output } of readNodeActiveIntervals.all(id, at, at) as {
        output: string;
      }[]) {
        if (hasTopology(JSON.parse(output) as TopologyOutput)) return "up";
      }
      const lifecycleRow = readSingleNodeAttribute.get(
        at,
        id,
        "sys.lifecycle",
        at,
      ) as RevisionRow | undefined;
      const lifecycleValue =
        lifecycleRow === undefined
          ? undefined
          : (JSON.parse(lifecycleRow.value) as AttributeValue);
      return lifecycleValue === "ephemeral" ? "asleep" : "offline";
    },
    readTopologyClaims(
      this: void,
      { at, observerId, collectorId, envelopeId }: ReadTopologyClaimsQuery,
    ): StoredTopologyClaim[] {
      const rows = (
        envelopeId === undefined
          ? readClaimsAt.all(
              at,
              at,
              observerId ?? null,
              observerId ?? null,
              collectorId ?? null,
              collectorId ?? null,
            )
          : readClaimsByEnvelope.all(
              envelopeId,
              observerId ?? null,
              observerId ?? null,
              collectorId ?? null,
              collectorId ?? null,
            )
      ) as {
        observerId: string;
        nodeId: string | null;
        collectorId: string;
        collectorVersion: string;
        envelopeId: string;
        validFrom: number;
        validTo: number;
        output: string;
      }[];
      const claims: StoredTopologyClaim[] = [];
      for (const row of rows) {
        const topology = JSON.parse(row.output) as TopologyOutput;
        if (envelopeId === undefined && !hasTopology(topology)) continue;
        claims.push({
          observerId: row.observerId,
          ...(row.nodeId === null ? {} : { nodeId: row.nodeId }),
          collectorId: row.collectorId,
          collectorVersion: row.collectorVersion,
          envelopeId: row.envelopeId,
          validFrom: row.validFrom,
          validTo: row.validTo,
          provenance: {
            observerId: row.observerId,
            collectorId: row.collectorId,
            collectorVersion: row.collectorVersion,
            observedAt: row.validFrom,
          },
          topology,
        });
      }
      return claims;
    },
    readNodeIdentityMetadata(
      this: void,
      nodeId: string,
      at: number,
    ): { observerId?: string; identityAnchor?: string } {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined) return {};
      const observerId = (
        latestSelfObserver.get(id, at) as { observerId: string } | undefined
      )?.observerId;
      const anchor =
        observerId !== undefined
          ? ((
              activeSelfAnchor.get(id, at, at) as
                | { anchor: string | null }
                | undefined
            )?.anchor ??
            (
              latestSelfAnchor.get(id, at) as
                | { anchor: string | null }
                | undefined
            )?.anchor ??
            (
              latestNeighborAnchor.get(id, at) as
                | { anchor: string | null }
                | undefined
            )?.anchor)
          : ((
              latestNeighborAnchor.get(id, at) as
                | { anchor: string | null }
                | undefined
            )?.anchor ??
            (
              boundAnchorIdentity.get(id) as
                | { anchor: string | null }
                | undefined
            )?.anchor);
      return {
        ...(observerId === undefined ? {} : { observerId }),
        ...(anchor == null ? {} : { identityAnchor: anchor }),
      };
    },
    /** Returns candidate observation timestamps where an expired LAN port overlapped active observers. */
    readLanPortObservationCandidates(
      this: void,
      nodeId: string,
      iface: string,
      cidr: string,
      at: number,
    ): number[] {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined) return [];
      const times = new Set<number>();
      for (const { validFrom, validTo, observedAt } of lanPortIntervals.all(
        id,
        at,
        iface,
        cidr,
      ) as { validFrom: number; validTo: number; observedAt: number }[]) {
        times.add(observedAt);
        const end = Math.min(validTo - 1, at);
        if (end >= validFrom) times.add(end);
        for (const { observedAt } of overlapStarts.all(validFrom, end) as {
          observedAt: number;
        }[]) {
          times.add(observedAt);
        }
        times.add(validFrom);
      }
      return [...times];
    },
    readDifferentLanMembershipAt(
      this: void,
      ports: readonly (readonly [
        nodeId: string,
        interfaceName: string,
        cidr: string,
      ])[],
      from: number,
      at: number,
      membership: string | undefined,
    ): number | undefined {
      const interfaces = ports.flatMap(([nodeId, interfaceName]) => {
        const id = canonicalNodeNumericId(nodeId);
        return id === undefined ? [] : [[Number(id), interfaceName]];
      });
      const { observedAt } = differentLanMembership.get(
        JSON.stringify(interfaces),
        from,
        at,
        from,
        membership ?? null,
      ) as { observedAt: number | null };
      return observedAt ?? undefined;
    },
    readOnlineObservers(
      at: number,
    ): Array<{ nodeId: string; observerId: string }> {
      const observers: Array<{ nodeId: string; observerId: string }> = [];
      const seen = new Set<string>();
      for (const row of onlineObserversAt.all(at, at, at) as Array<{
        nodeId: string;
        observerId: string;
        output: string;
      }>) {
        if (seen.has(row.observerId)) continue;
        if (!hasTopology(JSON.parse(row.output) as TopologyOutput)) continue;
        seen.add(row.observerId);
        observers.push({ nodeId: row.nodeId, observerId: row.observerId });
      }
      return observers;
    },
    read(at: number) {
      const identities = new Map<string, string>(
        (readIdentities.all() as (IdentityRow & { identity: string })[]).map(
          ({ identity, nodeId }) => [identity, nodeId],
        ),
      );
      const observations = readObservers.all(at) as {
        observerId: string;
        lastSelfAt: number;
      }[];
      const intervals = (
        readIntervals.all(at, at) as {
          observerId: string;
          observedAt: number;
          validTo: number;
          output: string;
        }[]
      ).flatMap(({ output, ...interval }) => {
        const topology = JSON.parse(output) as TopologyOutput;
        return hasTopology(topology) ? [{ ...interval, topology }] : [];
      });
      const attributeRevisions = (
        readRevisions.all(at, at) as RevisionRow[]
      ).map((row) => ({
        nodeId: row.nodeId,
        key: row.key,
        revision: attributeRevision(row),
      }));
      return { identities, observations, intervals, attributeRevisions };
    },
    readActiveCollectorLeases(at: number): CollectorLease[] {
      const seen = new Set<string>();
      const active: CollectorLease[] = [];
      for (const row of activeCollectorLeasesAt.all(
        at,
        at,
      ) as CollectorLease[]) {
        const key = `${row.observerId}\0${row.collectorId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        active.push({
          observerId: row.observerId,
          collectorId: row.collectorId,
          validFrom: row.validFrom,
          validTo: row.validTo,
        });
      }
      return active;
    },
    readCollectorLeaseCovering(
      observerId: string,
      collectorId: string,
      effectiveAt: number,
      at: number,
    ): CollectorLease | undefined {
      if (effectiveAt > at) return undefined;
      const row = coveringCollectorLease.get(
        observerId,
        collectorId,
        effectiveAt,
        at,
      ) as CollectorLease | undefined;
      return row === undefined
        ? undefined
        : {
            observerId: row.observerId,
            collectorId: row.collectorId,
            validFrom: row.validFrom,
            validTo: row.validTo,
          };
    },
    hasCollectorLeaseCovering(
      observerId: string,
      collectorId: string,
      effectiveAt: number,
      at: number,
    ): boolean {
      if (effectiveAt > at) return false;
      return (
        coveringCollectorLease.get(observerId, collectorId, effectiveAt, at) !==
        undefined
      );
    },
  };
}

import type { DatabaseSync } from "node:sqlite";

import {
  encodeAttributeObservationCursor,
  encodeAttributeObservationRef,
  encodeAttributeRevisionCursor,
  encodeAttributeRevisionRef,
  encodeDisconnectionRecordRef,
  encodeTimelineEventRef,
  hasTopology,
  planAttributeConfirmation,
  planTopologyLease,
  planIdentityPromotion,
  replayAttributeConfirmations,
  resolveNeighborId,
  type AttributeConfirmation,
  type AttributeObservation,
  type AttributeObservationCursor,
  type AttributeRevision,
  type AttributeRevisionCursor,
  type AttributeRevisionEntry,
  type AttributeTimelineEvent,
  type AttributeValue,
  type DecodedAttributeObservationRef,
  type DecodedAttributeRevisionRef,
  type DecodedTimelineEventRef,
  type DisconnectionRecord,
  type DisconnectionRecordSummary,
  type DisconnectionReport,
  type NodeSurface,
  type ObservationEnvelope,
  type Provenance,
  type StampedAttribute,
  type TimelineCursor,
  type TimelineEventEntry,
  type TopologyOutput,
} from "@enoki/core";

import { collectTimelineSlice } from "./timeline-cursor.ts";

export type ObservationSignal = {
  nodeId: string;
  kind: "attr" | "metric";
  key: string;
};

type ObservationStamp = Pick<
  ObservationEnvelope,
  | "observerId"
  | "collectorId"
  | "collectorVersion"
  | "envelopeId"
  | "observedAt"
>;
export type NeighborCorrection = Pick<
  ObservationStamp,
  "observerId" | "envelopeId" | "observedAt"
> & { signals: ObservationSignal[] };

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
  authority: AttributeRevision["claimAuthority"];
  firstMs: number;
};
type StampedAttributeRow = Omit<StampedAttribute, "value" | "previousValue"> & {
  value: string;
  previousValue: string | null;
};

function stampedAttribute(row: StampedAttributeRow): StampedAttribute {
  return {
    firstMs: row.firstMs,
    lastConfirmedMs: row.lastConfirmedMs,
    value: JSON.parse(row.value) as AttributeValue,
    ...(row.previousValue === null
      ? {}
      : { previousValue: JSON.parse(row.previousValue) as AttributeValue }),
  };
}

function attributeRevision(row: RevisionRow): AttributeRevision {
  return {
    value: JSON.parse(row.value) as AttributeValue,
    ...(row.previousValue === null
      ? {}
      : { previousValue: JSON.parse(row.previousValue) as AttributeValue }),
    firstMs: row.firstMs,
    lastConfirmedMs: row.observedAt,
    claimAuthority: row.authority,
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
  const hasCollectorLeasesTable =
    sqlite
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'collector_leases'",
      )
      .get() !== undefined;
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
      observer_id TEXT NOT NULL,
      collector_id TEXT NOT NULL,
      envelope_id TEXT NOT NULL,
      valid_from INTEGER NOT NULL,
      valid_to INTEGER NOT NULL,
      output TEXT NOT NULL,
      collector_version TEXT,
      PRIMARY KEY (observer_id, collector_id, valid_from, envelope_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS topology_by_start ON topology_intervals(valid_from);
    CREATE INDEX IF NOT EXISTS topology_by_interval ON topology_intervals(valid_to, valid_from);
    CREATE INDEX IF NOT EXISTS topology_by_envelope ON topology_intervals(envelope_id, observer_id);
    CREATE TABLE IF NOT EXISTS collector_leases (
      observer_id TEXT NOT NULL,
      collector_id TEXT NOT NULL,
      valid_from INTEGER NOT NULL,
      envelope_id TEXT NOT NULL,
      valid_to INTEGER NOT NULL,
      PRIMARY KEY (observer_id, collector_id, valid_from, envelope_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS collector_leases_by_interval ON collector_leases(observer_id, collector_id, valid_to);
    ${
      hasCollectorLeasesTable
        ? ""
        : `INSERT OR IGNORE INTO collector_leases (
            observer_id, collector_id, valid_from, envelope_id, valid_to
          )
          SELECT observer_id, collector_id, valid_from, envelope_id, valid_to
          FROM topology_intervals;`
    }
    CREATE TABLE IF NOT EXISTS self_observations (
      observer_id TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      PRIMARY KEY (observer_id, observed_at)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS attribute_confirmations (
      node_id INTEGER NOT NULL REFERENCES topology_nodes(id),
      key TEXT NOT NULL,
      authority TEXT NOT NULL,
      value TEXT NOT NULL,
      observer_id TEXT NOT NULL,
      collector_id TEXT NOT NULL,
      collector_version TEXT NOT NULL,
      envelope_id TEXT NOT NULL,
      observed_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS confirmations_by_envelope ON attribute_confirmations(observer_id, envelope_id);
    CREATE INDEX IF NOT EXISTS confirmations_by_node ON attribute_confirmations(
      node_id, key, authority, observed_at, observer_id, collector_id, envelope_id
    );
    CREATE INDEX IF NOT EXISTS confirmations_by_node_time ON attribute_confirmations(
      node_id, key, observed_at DESC, observer_id DESC, collector_id DESC, envelope_id DESC, authority DESC
    );
    CREATE TABLE IF NOT EXISTS attribute_revisions (
      node_id INTEGER NOT NULL REFERENCES topology_nodes(id),
      key TEXT NOT NULL,
      authority TEXT NOT NULL,
      value TEXT NOT NULL,
      previous_value TEXT,
      first_ms INTEGER NOT NULL,
      last_confirmed_ms INTEGER NOT NULL,
      PRIMARY KEY (node_id, key, authority, first_ms)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS revisions_by_first_ms ON attribute_revisions(first_ms DESC);
    COMMIT;
  `);

  // Version 1 repairs both the original schema and centers that migrated only shared self claims.
  sqlite.exec("BEGIN IMMEDIATE");
  const migrateAnchorAttribution =
    sqlite.prepare("PRAGMA user_version").get()?.user_version === 0;
  if (
    !sqlite
      .prepare(
        "SELECT 1 FROM pragma_table_info('topology_intervals') WHERE name = 'collector_version'",
      )
      .get()
  )
    sqlite.exec(`
      ALTER TABLE topology_intervals ADD COLUMN collector_version TEXT;
      UPDATE topology_intervals AS t SET collector_version = (
        SELECT c.collector_version FROM attribute_confirmations c
        WHERE c.observer_id = t.observer_id AND c.envelope_id = t.envelope_id LIMIT 1
      ) WHERE json_array_length(output, '$.neighbors') > 0;
    `);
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
  const mergeConfirmations = sqlite.prepare(
    "UPDATE attribute_confirmations SET node_id = ? WHERE node_id = ?",
  );
  const clearRevisions = sqlite.prepare(
    "DELETE FROM attribute_revisions WHERE node_id = ?",
  );
  const mergeAliases = sqlite.prepare(
    "UPDATE topology_nodes SET alias_of = ? WHERE id = ? OR alias_of = ?",
  );
  const confirmationKeys = sqlite.prepare(
    "SELECT DISTINCT key, authority FROM attribute_confirmations WHERE node_id = ?",
  );
  const clearFieldRevisions = sqlite.prepare(
    "DELETE FROM attribute_revisions WHERE node_id = ? AND key = ? AND authority = ?",
  );
  const fieldConfirmations = sqlite.prepare(`
    SELECT observed_at AS observedAt, value FROM attribute_confirmations
    WHERE node_id = ? AND key = ? AND authority = ?
    ORDER BY observed_at ASC, observer_id ASC, collector_id ASC, envelope_id ASC
  `);
  const latestRevision = sqlite.prepare(`
    SELECT value, previous_value AS previousValue, first_ms AS firstMs, last_confirmed_ms AS lastConfirmedMs
    FROM attribute_revisions WHERE node_id = ? AND key = ? AND authority = ?
    ORDER BY first_ms DESC LIMIT 1
  `);
  const confirmRevision = sqlite.prepare(`
    UPDATE attribute_revisions SET last_confirmed_ms = ?
    WHERE node_id = ? AND key = ? AND authority = ? AND first_ms = ?
  `);
  const addRevision = sqlite.prepare(`
    INSERT INTO attribute_revisions(node_id, key, authority, value, previous_value, first_ms, last_confirmed_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  function insertRevision(
    nodeId: number,
    key: string,
    authority: string,
    { value, previousValue, firstMs, lastConfirmedMs }: StampedAttribute,
  ): void {
    addRevision.run(
      nodeId,
      key,
      authority,
      JSON.stringify(value),
      previousValue === undefined ? null : JSON.stringify(previousValue),
      firstMs,
      lastConfirmedMs,
    );
  }
  function rebuildRevisions(
    nodeId: number,
    key: string,
    authority: string,
  ): void {
    clearFieldRevisions.run(nodeId, key, authority);
    const rows = fieldConfirmations.all(nodeId, key, authority) as Pick<
      Confirmation,
      "value" | "observedAt"
    >[];
    const confirmations = rows.map(
      ({ observedAt, value }): AttributeConfirmation => ({
        observedAt,
        value: JSON.parse(value) as AttributeValue,
      }),
    );
    for (const revision of replayAttributeConfirmations(confirmations))
      insertRevision(nodeId, key, authority, revision);
  }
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
      mergeConfirmations.run(nodeId, obsolete);
      clearRevisions.run(obsolete);
      mergeAliases.run(nodeId, obsolete, obsolete);
      mergeNodeKnowledge(publicNodeId(nodeId), publicNodeId(obsolete));
    }
    if (plan.aliases.length > 0) {
      for (const { key, authority } of confirmationKeys.all(nodeId) as {
        key: string;
        authority: string;
      }[]) {
        rebuildRevisions(nodeId, key, authority);
      }
    }
    for (const identity of identities) addIdentity.run(identity, nodeId);
    return nodeId;
  }

  const liveClaims = sqlite.prepare(`
    SELECT DISTINCT a.value AS anchor, i.node_id AS nodeId
    FROM topology_intervals t JOIN json_each(t.output, '$.anchors') a
    JOIN topology_identities i ON i.identity = 'observer:' || t.observer_id
    LEFT JOIN retirements r ON r.node_id = printf('n%08d', i.node_id) AND r.retired_at <= ?
    WHERE t.valid_from <= ? AND t.valid_to > ? AND r.node_id IS NULL
  `);
  function anchorOwnersAt(at: number) {
    const owners = new Map<string, Set<number>>();
    for (const { anchor, nodeId } of liveClaims.all(at, at, at) as {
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
  const addConfirmation = sqlite.prepare(
    "INSERT INTO attribute_confirmations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  function recordAttributes(
    envelope: ObservationStamp,
    nodeId: number,
    attributes: Record<string, AttributeValue> | undefined,
    authority: AttributeRevision["claimAuthority"],
  ): void {
    const {
      observerId,
      collectorId,
      collectorVersion,
      envelopeId,
      observedAt,
    } = envelope;
    for (const [key, value] of Object.entries(attributes ?? {})) {
      const json = JSON.stringify(value);
      addConfirmation.run(
        nodeId,
        key,
        authority,
        json,
        observerId,
        collectorId,
        collectorVersion,
        envelopeId,
        observedAt,
      );
      const row = latestRevision.get(nodeId, key, authority) as
        | StampedAttributeRow
        | undefined;
      const current = row === undefined ? undefined : stampedAttribute(row);
      const update = planAttributeConfirmation(current, { value, observedAt });
      if (update.kind === "replay") {
        rebuildRevisions(nodeId, key, authority);
      } else if (update.kind === "confirm") {
        confirmRevision.run(
          update.revision.lastConfirmedMs,
          nodeId,
          key,
          authority,
          update.revision.firstMs,
        );
      } else {
        insertRevision(nodeId, key, authority, update.revision);
      }
    }
  }

  const nextInterval = sqlite.prepare(`
    SELECT valid_from FROM topology_intervals
    WHERE observer_id = ? AND collector_id = ? AND (valid_from, envelope_id) > (?, ?)
    ORDER BY valid_from, envelope_id LIMIT 1
  `);
  const previousInterval = sqlite.prepare(`
    SELECT valid_from, valid_to, envelope_id, json_extract(output, '$.anchors') AS anchors FROM topology_intervals
    WHERE observer_id = ? AND collector_id = ? AND (valid_from, envelope_id) < (?, ?)
    ORDER BY valid_from DESC, envelope_id DESC LIMIT 1
  `);
  const closeInterval = sqlite.prepare(`
    UPDATE topology_intervals SET valid_to = ?
    WHERE observer_id = ? AND collector_id = ? AND valid_from = ? AND envelope_id = ?
  `);
  const addInterval = sqlite.prepare(
    "INSERT INTO topology_intervals VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const nextCollectorLease = sqlite.prepare(`
    SELECT valid_from FROM collector_leases
    WHERE observer_id = ? AND collector_id = ? AND (valid_from, envelope_id) > (?, ?)
    ORDER BY valid_from, envelope_id LIMIT 1
  `);
  const previousCollectorLease = sqlite.prepare(`
    SELECT valid_from, valid_to, envelope_id FROM collector_leases
    WHERE observer_id = ? AND collector_id = ? AND (valid_from, envelope_id) < (?, ?)
    ORDER BY valid_from DESC, envelope_id DESC LIMIT 1
  `);
  const closeCollectorLease = sqlite.prepare(`
    UPDATE collector_leases SET valid_to = ?
    WHERE observer_id = ? AND collector_id = ? AND valid_from = ? AND envelope_id = ?
  `);
  const addCollectorLease = sqlite.prepare(
    "INSERT INTO collector_leases (observer_id, collector_id, valid_from, envelope_id, valid_to) VALUES (?, ?, ?, ?, ?)",
  );
  const activeCollectorLeasesAt = sqlite.prepare(`
    SELECT observer_id AS observerId, collector_id AS collectorId,
      valid_from AS validFrom, valid_to AS validTo
    FROM collector_leases
    WHERE valid_from <= ? AND valid_to > ?
    ORDER BY observer_id, collector_id, valid_from DESC, envelope_id DESC
  `);
  const coveringCollectorLease = sqlite.prepare(`
    SELECT observer_id AS observerId, collector_id AS collectorId,
      valid_from AS validFrom, valid_to AS validTo
    FROM collector_leases
    WHERE observer_id = ? AND collector_id = ? AND valid_from <= ? AND valid_to > ?
    ORDER BY valid_from DESC, envelope_id DESC
    LIMIT 1
  `);

  function recordCollectorLease(
    observerId: string,
    collectorId: string,
    observedAt: number,
    envelopeId: string,
    leaseMs: number,
  ): void {
    const next = nextCollectorLease.get(
      observerId,
      collectorId,
      observedAt,
      envelopeId,
    ) as { valid_from: number } | undefined;
    const previous = previousCollectorLease.get(
      observerId,
      collectorId,
      observedAt,
      envelopeId,
    ) as
      | { valid_from: number; valid_to: number; envelope_id: string }
      | undefined;
    const lease = planTopologyLease(
      observedAt,
      leaseMs,
      previous?.valid_to,
      next?.valid_from,
    );
    if (lease.closePreviousAt !== undefined && previous !== undefined) {
      closeCollectorLease.run(
        lease.closePreviousAt,
        observerId,
        collectorId,
        previous.valid_from,
        previous.envelope_id,
      );
    }
    addCollectorLease.run(
      observerId,
      collectorId,
      observedAt,
      envelopeId,
      lease.validTo,
    );
  }

  const affectedPeerSamples = sqlite.prepare(`
    SELECT observer_id AS observerId, collector_id AS collectorId, envelope_id AS envelopeId,
      valid_from AS observedAt, collector_version AS collectorVersion, json_extract(output, '$.neighbors') AS peers
    FROM topology_intervals t
    WHERE valid_from >= ? AND valid_from < ? AND NOT (observer_id IS ? AND envelope_id IS ?)
      AND EXISTS (
        SELECT 1 FROM json_each(t.output, '$.neighbors') p JOIN json_each(p.value, '$.anchors') a
        WHERE json_type(p.value, '$.attributes') = 'object' AND a.value IN (SELECT value FROM json_each(?))
      )
    ORDER BY valid_from, observer_id, envelope_id
  `);
  const previousPeerAttributes = sqlite.prepare(`
    SELECT node_id AS id, key, value FROM attribute_confirmations
    WHERE observer_id = ? AND envelope_id = ? AND authority = 'neighbor'
  `);
  const removePeerAttributes = sqlite.prepare(
    "DELETE FROM attribute_confirmations WHERE observer_id = ? AND envelope_id = ? AND authority = 'neighbor'",
  );

  function resolvePeers(
    stamp: ObservationStamp,
    peers: NonNullable<TopologyOutput["neighbors"]>,
  ) {
    const owners = anchorOwnersAt(stamp.observedAt);
    return peers.flatMap((peer) => {
      const id = resolveNeighborId(peer.anchors, owners, () =>
        bind(peer.anchors),
      );
      if (id === undefined) return [];
      for (const anchor of peer.anchors)
        addIdentity.run(`anchor:${anchor}`, id);
      return [{ id, attributes: peer.attributes }];
    });
  }
  // A late self report changes ownership inside its lease and can shorten its predecessor's lease.
  // Replay only confirmations whose peer anchors intersect that change, preserving their provenance.
  function repairPeerSamples(
    from: number,
    until: number,
    anchors: readonly string[],
    except?: Pick<ObservationStamp, "observerId" | "envelopeId">,
  ) {
    const corrections: NeighborCorrection[] = [];
    if (!anchors.length) return corrections;
    const samples = affectedPeerSamples.all(
      from,
      until,
      except?.observerId ?? null,
      except?.envelopeId ?? null,
      JSON.stringify(anchors),
    ) as (ObservationStamp & { peers: string })[];
    for (const sample of samples) {
      const resolved = resolvePeers(
        sample,
        JSON.parse(sample.peers) as NonNullable<TopologyOutput["neighbors"]>,
      );
      const old = previousPeerAttributes.all(
        sample.observerId,
        sample.envelopeId,
      ) as { id: number; key: string; value: string }[];
      const next = resolved.flatMap(({ id, attributes }) =>
        Object.entries(attributes ?? {}).map(([key, value]) => ({
          id,
          key,
          value: JSON.stringify(value),
        })),
      );
      const differences = new Map<
        string,
        { id: number; key: string; count: number }
      >();
      for (const [rows, delta] of [
        [old, -1],
        [next, 1],
      ] as const) {
        for (const { id, key, value } of rows) {
          const fingerprint = JSON.stringify([id, key, value]);
          const field = differences.get(fingerprint) ?? { id, key, count: 0 };
          field.count += delta;
          differences.set(fingerprint, field);
        }
      }
      const signals: ObservationSignal[] = [...differences.values()]
        .filter((field) => field.count !== 0)
        .map(({ id, key }) => ({
          nodeId: publicNodeId(id),
          kind: "attr",
          key,
        }));
      if (signals.length === 0) continue;
      removePeerAttributes.run(sample.observerId, sample.envelopeId);
      for (const { id, key } of old) rebuildRevisions(id, key, "neighbor");
      for (const { id, attributes } of resolved)
        recordAttributes(sample, id, attributes, "neighbor");
      corrections.push({
        observerId: sample.observerId,
        envelopeId: sample.envelopeId,
        observedAt: sample.observedAt,
        signals,
      });
    }
    return corrections;
  }

  if (migrateAnchorAttribution) {
    // Legacy peer binding used the first anchor. Compare it with self claims that
    // were live at the time, including anchors first introduced by another peer.
    const mismatches = sqlite
      .prepare(`
      WITH claims AS MATERIALIZED (
        SELECT a.value AS anchor, i.node_id AS owner, t.valid_from, t.valid_to
        FROM topology_intervals t JOIN json_each(t.output, '$.anchors') a
        JOIN topology_identities i ON i.identity = 'observer:' || t.observer_id
      )
      SELECT DISTINCT c.anchor, c.owner, first.node_id AS prior, attr.key
      FROM topology_intervals t JOIN json_each(t.output, '$.neighbors') p
      JOIN topology_identities first ON first.identity = 'anchor:' || json_extract(p.value, '$.anchors[0]')
      JOIN json_each(p.value, '$.anchors') a
      JOIN claims c ON c.anchor = a.value AND c.owner <> first.node_id
        AND c.valid_from <= t.valid_from AND c.valid_to > t.valid_from
      JOIN json_each(p.value, '$.attributes') attr
      WHERE NOT EXISTS (SELECT 1 FROM retirements r
        WHERE r.node_id = printf('n%08d', c.owner) AND r.retired_at <= t.valid_from)
    `)
      .all() as { anchor: string; owner: number; prior: number; key: string }[];
    const anchors = new Set<string>();
    for (const { anchor } of mismatches) {
      anchors.add(anchor);
    }
    repairPeerSamples(Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, [
      ...anchors,
    ]);
    sqlite.exec("PRAGMA user_version = 1");
  }
  sqlite.exec("COMMIT");
  const readIntervals = sqlite.prepare(`
    SELECT observer_id AS observerId, valid_from AS observedAt, valid_to AS validTo, output
    FROM topology_intervals WHERE valid_to > ? AND valid_from <= ?
    ORDER BY observer_id, collector_id
  `);
  const readIdentities = sqlite.prepare(`
    SELECT identity, printf('n%08d', node_id) AS nodeId FROM topology_identities ORDER BY identity
  `);
  const readObservers = sqlite.prepare(`
    SELECT observer_id AS observerId, max(observed_at) AS lastSelfAt
    FROM self_observations WHERE observed_at <= ? GROUP BY observer_id ORDER BY observer_id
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
  const latestConfirmationJoin = `
    JOIN attribute_confirmations c ON c.rowid = (
      SELECT f.rowid FROM attribute_confirmations f
      WHERE f.node_id = rev.node_id AND f.key = rev.key AND f.authority = rev.authority
        AND f.observed_at BETWEEN rev.first_ms AND min(rev.last_confirmed_ms, ?)
      ORDER BY f.observed_at DESC, f.observer_id DESC, f.collector_id DESC, f.envelope_id DESC
      LIMIT 1
    )
  `;
  const revisionSelect = `
    SELECT printf('n%08d', rev.node_id) AS nodeId, rev.key, rev.authority, rev.value,
      rev.previous_value AS previousValue, rev.first_ms AS firstMs, c.observed_at AS observedAt,
      c.observer_id AS observerId, c.collector_id AS collectorId, c.collector_version AS collectorVersion
  `;
  const readRevisions = sqlite.prepare(`
    WITH visible AS (
      SELECT *, row_number() OVER (PARTITION BY node_id, key
        ORDER BY authority DESC, first_ms DESC) AS precedence
      FROM attribute_revisions WHERE first_ms <= ?
    )
    ${revisionSelect}
    FROM visible rev
    ${latestConfirmationJoin}
    WHERE precedence = 1 ORDER BY rev.node_id, rev.key
  `);
  const readSingleNodeAttributes = sqlite.prepare(`
    WITH visible AS (
      SELECT *, row_number() OVER (PARTITION BY key
        ORDER BY authority DESC, first_ms DESC) AS precedence
      FROM attribute_revisions WHERE node_id = ? AND first_ms <= ?
    )
    ${revisionSelect}
    FROM visible rev
    ${latestConfirmationJoin}
    WHERE precedence = 1 ORDER BY rev.key
  `);
  const readSingleNodeAttribute = sqlite.prepare(`
    ${revisionSelect}
    FROM attribute_revisions rev
    ${latestConfirmationJoin}
    WHERE rev.node_id = ? AND rev.key = ? AND rev.first_ms <= ?
    ORDER BY rev.authority DESC, rev.first_ms DESC
    LIMIT 1
  `);
  const readSingleNodeAttributeByAuthority = sqlite.prepare(`
    ${revisionSelect}
    FROM attribute_revisions rev
    ${latestConfirmationJoin}
    WHERE rev.node_id = ? AND rev.key = ? AND rev.authority = ? AND rev.first_ms <= ?
    ORDER BY rev.first_ms DESC
    LIMIT 1
  `);
  const readNodeActiveIntervals = sqlite.prepare(`
    SELECT t.output FROM topology_intervals t
    JOIN topology_identities i ON i.identity = 'observer:' || t.observer_id
    WHERE i.node_id = ? AND t.valid_from <= ? AND t.valid_to > ?
  `);
  const lastConfirmedValue = sqlite.prepare(`
    SELECT max(c.observed_at) AS observedAt
    FROM attribute_revisions r
    JOIN attribute_confirmations c ON c.node_id = r.node_id AND c.key = r.key
      AND c.authority = r.authority AND c.value = r.value
      AND c.observed_at BETWEEN r.first_ms AND r.last_confirmed_ms
    WHERE r.node_id = ? AND r.key = ? AND r.authority = ? AND r.value = ?
      AND c.observed_at <= ?
  `);
  const readNodeRevisions = sqlite.prepare(`
    WITH visible AS (SELECT * FROM attribute_revisions WHERE node_id = ? AND first_ms <= ?)
    ${revisionSelect}
    FROM visible rev
    ${latestConfirmationJoin}
    ORDER BY firstMs DESC, rev.node_id, rev.key, rev.authority
  `);
  const attributeTimelineAll = sqlite.prepare(`
    SELECT printf('n%08d', rev.node_id) AS nodeId, rev.key, rev.authority, rev.value,
      rev.previous_value AS previousValue, rev.first_ms AS firstMs, c.observed_at AS observedAt,
      c.observer_id AS observerId, c.collector_id AS collectorId, c.collector_version AS collectorVersion
    FROM attribute_revisions rev
    ${latestConfirmationJoin}
    WHERE rev.first_ms BETWEEN ? AND ?
    ORDER BY rev.first_ms DESC
  `);
  const attributeTimelineByNode = sqlite.prepare(`
    SELECT printf('n%08d', rev.node_id) AS nodeId, rev.key, rev.authority, rev.value,
      rev.previous_value AS previousValue, rev.first_ms AS firstMs, c.observed_at AS observedAt,
      c.observer_id AS observerId, c.collector_id AS collectorId, c.collector_version AS collectorVersion
    FROM attribute_revisions rev
    ${latestConfirmationJoin}
    WHERE rev.node_id = ? AND rev.first_ms BETWEEN ? AND ?
    ORDER BY rev.first_ms DESC
  `);
  const attributeTimelineByKey = sqlite.prepare(`
    SELECT printf('n%08d', rev.node_id) AS nodeId, rev.key, rev.authority, rev.value,
      rev.previous_value AS previousValue, rev.first_ms AS firstMs, c.observed_at AS observedAt,
      c.observer_id AS observerId, c.collector_id AS collectorId, c.collector_version AS collectorVersion
    FROM attribute_revisions rev
    ${latestConfirmationJoin}
    WHERE rev.node_id = ? AND rev.key = ? AND rev.authority = ? AND rev.first_ms = ?
    LIMIT 1
  `);
  const recordDisconnection = sqlite.prepare(`
    INSERT INTO disconnection_records VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING
  `);
  const attributeKeysAt = sqlite.prepare(
    "SELECT DISTINCT key FROM attribute_confirmations WHERE node_id = ? AND observed_at <= ? ORDER BY key",
  );
  const firstAttributeObservation = sqlite.prepare(
    "SELECT min(observed_at) AS observedAt FROM attribute_confirmations WHERE node_id = ? AND key = ? AND observed_at <= ?",
  );
  const observationColumns = `
    authority, value, observer_id AS observerId, collector_id AS collectorId,
    collector_version AS collectorVersion, envelope_id AS envelopeId, observed_at AS observedAt
  `;
  const attributeObservationsPage = sqlite.prepare(`
    SELECT ${observationColumns} FROM attribute_confirmations
    WHERE node_id = ? AND key = ? AND observed_at BETWEEN ? AND ?
    ORDER BY observed_at DESC, observer_id DESC, collector_id DESC, envelope_id DESC, authority DESC
    LIMIT ?
  `);
  const attributeObservationsPageAfterCursor = sqlite.prepare(`
    SELECT ${observationColumns} FROM attribute_confirmations
    WHERE node_id = ? AND key = ? AND observed_at BETWEEN ? AND ?
      AND (observed_at, observer_id, collector_id, envelope_id, authority) < (?, ?, ?, ?, ?)
    ORDER BY observed_at DESC, observer_id DESC, collector_id DESC, envelope_id DESC, authority DESC
    LIMIT ?
  `);
  const attributeObservationByRef = sqlite.prepare(`
    SELECT ${observationColumns} FROM attribute_confirmations
    WHERE node_id = ? AND key = ? AND authority = ?
      AND observed_at = ? AND observer_id = ? AND collector_id = ? AND envelope_id = ?
    LIMIT 1
  `);
  const attributeRevisionsPage = sqlite.prepare(`
    WITH visible AS (
      SELECT * FROM attribute_revisions
      WHERE node_id = ? AND key = ? AND first_ms BETWEEN ? AND ?
      ORDER BY first_ms DESC, authority DESC
      LIMIT ?
    )
    ${revisionSelect}
    FROM visible rev
    ${latestConfirmationJoin}
    ORDER BY rev.first_ms DESC, rev.authority DESC
  `);
  const attributeRevisionsPageAfterCursor = sqlite.prepare(`
    WITH visible AS (
      SELECT * FROM attribute_revisions
      WHERE node_id = ? AND key = ? AND first_ms BETWEEN ? AND ?
        AND (first_ms, authority) < (?, ?)
      ORDER BY first_ms DESC, authority DESC
      LIMIT ?
    )
    ${revisionSelect}
    FROM visible rev
    ${latestConfirmationJoin}
    ORDER BY rev.first_ms DESC, rev.authority DESC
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
    SELECT max(at) AS observedAt FROM (
      SELECT s.observed_at AS at FROM self_observations s
      JOIN topology_identities i ON i.identity = 'observer:' || s.observer_id
      WHERE i.node_id = ? AND s.observed_at <= ?
      UNION ALL
      SELECT t.valid_from AS at FROM topology_intervals t
      JOIN json_each(t.output, '$.neighbors') peer
      JOIN json_each(peer.value, '$.anchors') anchor
      JOIN topology_identities i ON i.identity = 'anchor:' || anchor.value
      JOIN topology_identities reporter ON reporter.identity = 'observer:' || t.observer_id
      LEFT JOIN retirements r
        ON r.node_id = printf('n%08d', reporter.node_id) AND r.retired_at <= t.valid_from
      WHERE i.node_id = ? AND t.valid_from <= ? AND t.valid_to > t.valid_from
        AND r.node_id IS NULL
    )
  `);
  const gatewayChanges = sqlite.prepare(`
    WITH routes AS (
      SELECT observer_id, valid_from, valid_to FROM topology_intervals t
      WHERE valid_from <= ? AND valid_to > valid_from AND EXISTS (
        SELECT 1 FROM json_each(t.output, '$.lanInterfaces') port
        WHERE json_extract(port.value, '$.gatewayIp') = ?
      )
    ), earliest AS (
      SELECT min(valid_from) AS observedAt FROM routes
    ), changes AS (
      SELECT valid_from AS observedAt FROM topology_intervals
      WHERE valid_from BETWEEN (SELECT observedAt FROM earliest) AND ?
      UNION
      SELECT valid_to AS observedAt FROM topology_intervals
      WHERE valid_to BETWEEN (SELECT observedAt FROM earliest) AND ?
      UNION
      SELECT retired_at AS observedAt FROM retirements
      WHERE retired_at BETWEEN (SELECT observedAt FROM earliest) AND ?
    )
    SELECT changes.observedAt FROM changes
    JOIN routes ON routes.valid_from <= changes.observedAt AND routes.valid_to > changes.observedAt
    GROUP BY changes.observedAt HAVING count(DISTINCT routes.observer_id) >= 2
    ORDER BY changes.observedAt DESC
  `);
  const findObserver = nodeSelect(
    `
    SELECT printf('n%08d', node_id) AS nodeId
    FROM topology_identities WHERE identity = ?
  `,
    sqlite,
  );
  const hasSelfObservation = sqlite.prepare(`
    SELECT 1 FROM self_observations s
    JOIN topology_identities i ON i.identity = 'observer:' || s.observer_id
    WHERE i.node_id = ? AND s.observed_at <= ?
    LIMIT 1
  `);
  const lastSelfObservation = sqlite.prepare(`
    SELECT max(s.observed_at) AS observedAt FROM self_observations s
    JOIN topology_identities i ON i.identity = 'observer:' || s.observer_id
    WHERE i.node_id = ? AND s.observed_at <= ?
  `);
  const activeNeighborObservation = sqlite.prepare(`
    WITH active_intervals AS (
      SELECT reporter.node_id AS reporter_id, t.valid_from, t.output
      FROM topology_intervals t
      JOIN topology_identities reporter ON reporter.identity = 'observer:' || t.observer_id
      LEFT JOIN retirements r
        ON r.node_id = printf('n%08d', reporter.node_id) AND r.retired_at <= ?
      WHERE t.valid_from <= ? AND t.valid_to > ? AND r.node_id IS NULL
    ),
    live_owners AS (
      SELECT DISTINCT a.value AS anchor, ai.reporter_id AS owner_id
      FROM active_intervals ai
      JOIN json_each(ai.output, '$.anchors') a
    ),
    neighbor_claims AS (
      SELECT
        ai.reporter_id,
        ai.valid_from,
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
    )
    SELECT max(valid_from) AS observedAt
    FROM neighbor_claims
    WHERE reporter_id != ?
      AND NOT EXISTS (
        SELECT 1 FROM retirements tr
        WHERE tr.node_id = printf('n%08d', ?) AND tr.retired_at <= ?
      )
      AND CASE
            WHEN owner_count = 1 THEN unique_owner_id
            WHEN owner_count > 1 THEN NULL
            ELSE fallback_id
          END = ?
  `);
  const hasAttributeConfirmationAt = sqlite.prepare(`
    SELECT 1 FROM attribute_confirmations
    WHERE node_id = ? AND observed_at <= ?
    LIMIT 1
  `);
  const claimSelect = `
    SELECT
      t.observer_id AS observerId,
      (
        SELECT printf('n%08d', coalesce(n.alias_of, i.node_id))
        FROM topology_identities i
        JOIN topology_nodes n ON n.id = i.node_id
        WHERE i.identity = 'observer:' || t.observer_id
        LIMIT 1
      ) AS nodeId,
      t.collector_id AS collectorId,
      coalesce(
        t.collector_version,
        o.collector_version,
        (
          SELECT c.collector_version
          FROM attribute_confirmations c
          WHERE c.observer_id = t.observer_id AND c.envelope_id = t.envelope_id
          LIMIT 1
        ),
        ''
      ) AS collectorVersion,
      t.envelope_id AS envelopeId,
      t.valid_from AS validFrom,
      t.valid_to AS validTo,
      t.output AS output
    FROM topology_intervals t
    LEFT JOIN observations o
      ON o.observer_id = t.observer_id AND o.envelope_id = t.envelope_id
  `;
  const readClaimsAt = sqlite.prepare(`
    ${claimSelect}
    WHERE t.valid_from <= ? AND t.valid_to > ?
      AND (? IS NULL OR t.observer_id = ?)
      AND (? IS NULL OR t.collector_id = ?)
    ORDER BY t.observer_id ASC, t.collector_id ASC, t.valid_from DESC, t.envelope_id ASC
  `);
  const readClaimsByEnvelope = sqlite.prepare(`
    ${claimSelect}
    WHERE t.envelope_id = ?
      AND (? IS NULL OR t.observer_id = ?)
      AND (? IS NULL OR t.collector_id = ?)
    ORDER BY t.valid_from DESC, t.observer_id ASC, t.collector_id ASC, t.envelope_id ASC
  `);
  const latestSelfObserver = sqlite.prepare(`
    SELECT s.observer_id AS observerId
    FROM self_observations s
    JOIN topology_identities i ON i.identity = 'observer:' || s.observer_id
    WHERE i.node_id = ? AND s.observed_at <= ?
    ORDER BY s.observed_at DESC, s.observer_id DESC
    LIMIT 1
  `);
  const activeSelfAnchor = sqlite.prepare(`
    SELECT json_extract(t.output, '$.anchors[0]') AS anchor
    FROM topology_intervals t
    JOIN topology_identities i ON i.identity = 'observer:' || t.observer_id
    WHERE i.node_id = ? AND t.valid_from <= ? AND t.valid_to > ?
      AND json_array_length(t.output, '$.anchors') > 0
    ORDER BY t.valid_from DESC, t.collector_id ASC, t.envelope_id DESC
    LIMIT 1
  `);
  const latestSelfAnchor = sqlite.prepare(`
    SELECT json_extract(t.output, '$.anchors[0]') AS anchor
    FROM topology_intervals t
    JOIN topology_identities i ON i.identity = 'observer:' || t.observer_id
    WHERE i.node_id = ? AND t.valid_from <= ?
      AND json_array_length(t.output, '$.anchors') > 0
    ORDER BY t.valid_from DESC, t.collector_id ASC, t.envelope_id DESC
    LIMIT 1
  `);
  const latestNeighborAnchor = sqlite.prepare(`
    SELECT json_extract(peer.value, '$.anchors[0]') AS anchor
    FROM topology_intervals t
    JOIN json_each(t.output, '$.neighbors') peer
    JOIN json_each(peer.value, '$.anchors') a
    JOIN topology_identities i ON i.identity = 'anchor:' || a.value
    WHERE i.node_id = ? AND t.valid_from <= ?
      AND json_array_length(peer.value, '$.anchors') > 0
    ORDER BY t.valid_from DESC, t.observer_id ASC, t.envelope_id DESC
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
    SELECT t.valid_from AS validFrom, t.valid_to AS validTo
    FROM topology_intervals t
    JOIN topology_identities i ON i.identity = 'observer:' || t.observer_id
    WHERE i.node_id = ? AND t.valid_from <= ?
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

  type ConfirmationRow = {
    authority: AttributeRevision["claimAuthority"];
    value: string;
    observerId: string;
    collectorId: string;
    collectorVersion: string;
    envelopeId: string;
    observedAt: number;
  };

  function attributeObservation(row: ConfirmationRow): AttributeObservation {
    return {
      observationRef: encodeAttributeObservationRef(
        row.authority,
        row.observedAt,
        row.observerId,
        row.collectorId,
        row.envelopeId,
      ),
      value: JSON.parse(row.value) as AttributeValue,
      claimAuthority: row.authority,
      envelopeId: row.envelopeId,
      provenance: {
        observerId: row.observerId,
        collectorId: row.collectorId,
        collectorVersion: row.collectorVersion,
        observedAt: row.observedAt,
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

  return {
    /** Updates derived data only after the surrounding transaction accepts a new envelope ID. */
    record(envelope: ObservationEnvelope): NeighborCorrection[] {
      let corrections: NeighborCorrection[] = [];
      const {
        observerId,
        collectorId,
        envelopeId,
        collectorVersion,
        observedAt,
        leaseMs,
        output,
      } = envelope;
      const { topology, attributes } = output;
      const nodeId = bind(topology?.anchors ?? [], observerId);
      addSelfObservation.run(observerId, observedAt);
      if (leaseMs !== undefined) {
        recordCollectorLease(
          observerId,
          collectorId,
          observedAt,
          envelopeId,
          leaseMs,
        );
      }
      if (topology !== undefined && leaseMs !== undefined) {
        const next = nextInterval.get(
          observerId,
          collectorId,
          observedAt,
          envelopeId,
        ) as { valid_from: number } | undefined;
        const previous = previousInterval.get(
          observerId,
          collectorId,
          observedAt,
          envelopeId,
        ) as
          | {
              valid_from: number;
              valid_to: number;
              envelope_id: string;
              anchors: string | null;
            }
          | undefined;
        const lease = planTopologyLease(
          observedAt,
          leaseMs,
          previous?.valid_to,
          next?.valid_from,
        );
        if (lease.closePreviousAt !== undefined && previous !== undefined)
          closeInterval.run(
            lease.closePreviousAt,
            observerId,
            collectorId,
            previous.valid_from,
            previous.envelope_id,
          );
        addInterval.run(
          observerId,
          collectorId,
          envelopeId,
          observedAt,
          lease.validTo,
          JSON.stringify(topology),
          collectorVersion,
        );
        if (topology.neighbors?.length)
          for (const peer of resolvePeers(envelope, topology.neighbors))
            recordAttributes(envelope, peer.id, peer.attributes, "neighbor");
        const previousAnchors = previous?.anchors
          ? (JSON.parse(previous.anchors) as string[])
          : [];
        corrections = repairPeerSamples(
          observedAt,
          Math.max(lease.validTo, previous?.valid_to ?? observedAt),
          [...previousAnchors, ...(topology.anchors ?? [])],
          envelope,
        );
      }
      recordAttributes(envelope, nodeId, attributes, "self");
      return corrections;
    },
    nodeIdForObserver: (observerId: string): string | undefined =>
      findObserver(`observer:${observerId}`),
    recordDisconnection(
      observerId: string,
      { startedAt, recoveredAt, frozenSnapshot }: DisconnectionReport,
    ): void {
      recordDisconnection.run(
        observerId,
        startedAt,
        recoveredAt,
        JSON.stringify(frozenSnapshot),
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
        ref.authority,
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
        revisionRef: encodeAttributeRevisionRef(row.authority, row.firstMs),
        revision: attributeRevision(row),
      };
    },
    readAttributeObservations(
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
        cursor?: AttributeObservationCursor | undefined;
      },
    ): { observations: AttributeObservation[]; nextCursor?: string } {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined || from > at) return { observations: [] };
      const rows = (
        cursor === undefined
          ? attributeObservationsPage.all(id, key, from, at, limit + 1)
          : attributeObservationsPageAfterCursor.all(
              id,
              key,
              from,
              at,
              cursor.observedAt,
              cursor.observerId,
              cursor.collectorId,
              cursor.envelopeId,
              cursor.authority,
              limit + 1,
            )
      ) as ConfirmationRow[];
      const hasMore = rows.length > limit;
      const page = (hasMore ? rows.slice(0, limit) : rows).map(
        attributeObservation,
      );
      const last = hasMore ? page.at(-1) : undefined;
      return {
        observations: page,
        ...(last === undefined
          ? {}
          : {
              nextCursor: encodeAttributeObservationCursor(
                last.provenance.observedAt,
                last.provenance.observerId,
                last.provenance.collectorId,
                last.envelopeId,
                last.claimAuthority,
              ),
            }),
      };
    },
    readAttributeObservationByRef(
      nodeId: string,
      key: string,
      ref: DecodedAttributeObservationRef,
    ): AttributeObservation | undefined {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined) return undefined;
      const row = attributeObservationByRef.get(
        id,
        key,
        ref.authority,
        ref.observedAt,
        ref.observerId,
        ref.collectorId,
        ref.envelopeId,
      ) as ConfirmationRow | undefined;
      return row === undefined ? undefined : attributeObservation(row);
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
              cursor.authority,
              limit + 1,
              at,
            )
      ) as RevisionRow[];
      const hasMore = rows.length > limit;
      const page = (hasMore ? rows.slice(0, limit) : rows).map((row) => ({
        ...attributeRevision(row),
        revisionRef: encodeAttributeRevisionRef(row.authority, row.firstMs),
      }));
      const last = hasMore ? page.at(-1) : undefined;
      return {
        revisions: page,
        ...(last === undefined
          ? {}
          : {
              nextCursor: encodeAttributeRevisionCursor(
                last.firstMs,
                last.claimAuthority,
              ),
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
      const row = attributeTimelineByKey.get(
        at,
        id,
        key,
        ref.authority,
        ref.firstMs,
      ) as RevisionRow | undefined;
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
        at,
        at,
        at,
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
    activeNeighborObservedAt(
      this: void,
      nodeId: string,
      at: number,
    ): number | undefined {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined) return undefined;
      const numericId = Number.parseInt(id, 10);
      if (!Number.isSafeInteger(numericId)) return undefined;
      return (
        (
          activeNeighborObservation.get(
            at,
            at,
            at,
            numericId,
            numericId,
            at,
            numericId,
          ) as {
            observedAt: number | null;
          }
        ).observedAt ?? undefined
      );
    },
    lastAttributeConfirmationAt(
      this: void,
      nodeId: string,
      key: string,
      authority: AttributeRevision["claimAuthority"],
      value: AttributeValue,
      at: number,
    ): number | undefined {
      if (!/^n[0-9]{8,}$/u.test(nodeId)) return undefined;
      const row = lastConfirmedValue.get(
        nodeId.slice(1),
        key,
        authority,
        JSON.stringify(value),
        at,
      ) as { observedAt: number | null };
      return row.observedAt ?? undefined;
    },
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
      authority?: AttributeRevision["claimAuthority"],
    ): AttributeRevision | undefined {
      const id = canonicalNodeNumericId(nodeId);
      if (id === undefined) return undefined;
      const row = (
        authority === undefined
          ? readSingleNodeAttribute.get(at, id, key, at)
          : readSingleNodeAttributeByAuthority.get(at, id, key, authority, at)
      ) as RevisionRow | undefined;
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
      const lifecycleRow = readSingleNodeAttributeByAuthority.get(
        at,
        id,
        "sys.lifecycle",
        "self",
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
      for (const { validFrom, validTo } of lanPortIntervals.all(
        id,
        at,
        iface,
        cidr,
      ) as { validFrom: number; validTo: number }[]) {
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

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import type { ObservationEnvelope } from "@enoki/core";
import { openDatabase } from "@enoki/db";

function topologyEnvelope(
  observerId: string,
  collectorId: string,
  collectorVersion: string,
  envelopeId: string,
  observedAt: number,
  leaseMs: number,
  topology: NonNullable<ObservationEnvelope["output"]["topology"]>,
): ObservationEnvelope {
  return {
    observerId,
    collectorId,
    collectorVersion,
    envelopeId,
    observedAt,
    leaseMs,
    output: { topology },
  };
}

void it("reads effective topology claims, leases, and provenance by observer, collector, envelopeId, and time", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());

  const t0 = Date.UTC(2025, 0, 1);
  assert.equal(
    db.appendObservation(
      topologyEnvelope("nas", "builtin:network", "0.2.0", "net-1", t0, 1000, {
        lanInterfaces: [
          {
            interface: "eth0",
            address: "192.168.10.20",
            cidr: "192.168.10.0/24",
            mac: "02:00:00:00:00:20",
          },
        ],
      }),
      t0,
    ),
    true,
  );
  assert.equal(
    db.appendObservation(
      topologyEnvelope(
        "nas",
        "builtin:tailscale",
        "0.3.1",
        "ts-1",
        t0 + 100,
        500,
        {
          anchors: ["tailscale:nas"],
          globalAddresses: [{ address: "100.64.0.1", role: "owned" }],
        },
      ),
      t0 + 100,
    ),
    true,
  );
  // Supersede nas/builtin:network at t0 + 400 (closing net-1's validTo to t0 + 400).
  assert.equal(
    db.appendObservation(
      topologyEnvelope(
        "nas",
        "builtin:network",
        "0.2.1",
        "net-2",
        t0 + 400,
        1000,
        {
          lanInterfaces: [
            {
              interface: "eth0",
              address: "192.168.10.20",
              cidr: "192.168.10.0/24",
              mac: "02:00:00:00:00:20",
            },
          ],
        },
      ),
      t0 + 400,
    ),
    true,
  );

  const nasNodeId = db.nodeIdForObserver("nas");
  assert.ok(nasNodeId);

  // At t0 + 200, net-1 and ts-1 are effective.
  const at200 = db.readTopologyClaims({ at: t0 + 200 });
  assert.deepEqual(
    at200.map((c) => [c.envelopeId, c.validFrom, c.validTo, c.nodeId]),
    [
      ["net-1", t0, t0 + 400, nasNodeId],
      ["ts-1", t0 + 100, t0 + 600, nasNodeId],
    ],
  );
  assert.deepEqual(at200[0]?.provenance, {
    observerId: "nas",
    collectorId: "builtin:network",
    collectorVersion: "0.2.0",
    observedAt: t0,
  });

  // At t0 + 400 (half-open boundary), net-2 replaces net-1.
  const at400 = db.readTopologyClaims({
    at: t0 + 400,
    observerId: "nas",
    collectorId: "builtin:network",
  });
  assert.deepEqual(
    at400.map((c) => [
      c.envelopeId,
      c.collectorVersion,
      c.validFrom,
      c.validTo,
    ]),
    [["net-2", "0.2.1", t0 + 400, t0 + 1400]],
  );

  // At t0 + 600, ts-1 lease has expired, while envelopeId lookup still finds ts-1 with its lease.
  const at600Ts = db.readTopologyClaims({
    at: t0 + 600,
    collectorId: "builtin:tailscale",
  });
  assert.deepEqual(at600Ts, []);
  const byEnvelope = db.readTopologyClaims({
    at: t0 + 600,
    envelopeId: "ts-1",
  });
  assert.equal(byEnvelope.length, 1);
  assert.equal(byEnvelope[0]?.validFrom, t0 + 100);
  assert.equal(byEnvelope[0]?.validTo, t0 + 600);
  assert.equal(byEnvelope[0]?.provenance.collectorVersion, "0.3.1");

  // Identity metadata and LAN port candidates stay queryable.
  assert.deepEqual(db.readNodeIdentityMetadata(nasNodeId, t0 + 200), {
    observerId: "nas",
    identityAnchor: "tailscale:nas",
  });
  const candidates = db.readLanPortObservationCandidates(
    nasNodeId,
    "eth0",
    "192.168.10.0/24",
    t0 + 1500,
  );
  assert.ok(candidates.includes(t0 + 400));
});

void it("reads collector_version on legacy topology_intervals without altering PRAGMA user_version", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-legacy-claims-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "center.db");

  const start = Date.UTC(2025, 0, 1);
  const old = new DatabaseSync(dbPath);
  old.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE edge_tokens (observer_id TEXT NOT NULL PRIMARY KEY, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL) STRICT;
    CREATE TABLE observations (observer_id TEXT NOT NULL, envelope_id TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY (observer_id, envelope_id)) STRICT;
    CREATE TABLE topology_nodes (id INTEGER PRIMARY KEY, alias_of INTEGER REFERENCES topology_nodes(id)) STRICT;
    CREATE TABLE topology_identities (identity TEXT PRIMARY KEY NOT NULL, node_id INTEGER NOT NULL REFERENCES topology_nodes(id)) STRICT;
    CREATE TABLE topology_intervals (observer_id TEXT NOT NULL, collector_id TEXT NOT NULL, envelope_id TEXT NOT NULL, valid_from INTEGER NOT NULL, valid_to INTEGER NOT NULL, output TEXT NOT NULL, PRIMARY KEY (observer_id, collector_id, valid_from, envelope_id)) STRICT;
    CREATE TABLE self_observations (observer_id TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY (observer_id, observed_at)) STRICT;
    CREATE TABLE attribute_confirmations (node_id INTEGER NOT NULL, key TEXT NOT NULL, authority TEXT NOT NULL, value TEXT NOT NULL, observer_id TEXT NOT NULL, collector_id TEXT NOT NULL, collector_version TEXT NOT NULL, envelope_id TEXT NOT NULL, observed_at INTEGER NOT NULL) STRICT;
    CREATE TABLE attribute_revisions (node_id INTEGER NOT NULL, key TEXT NOT NULL, authority TEXT NOT NULL, value TEXT NOT NULL, previous_value TEXT, first_ms INTEGER NOT NULL, last_confirmed_ms INTEGER NOT NULL, PRIMARY KEY (node_id, key, authority, first_ms)) STRICT;

    INSERT INTO topology_nodes VALUES (1, NULL);
    INSERT INTO topology_identities VALUES ('observer:router', 1);
    INSERT INTO observations VALUES ('router', 'env-legacy', ${start});
    INSERT INTO attribute_confirmations VALUES (1, 'sys.name', 'self', '"router"', 'router', 'builtin:network', '0.8.9', 'env-legacy', ${start});
    INSERT INTO topology_intervals VALUES ('router', 'builtin:network', 'env-legacy', ${start}, ${start + 60_000}, '{"anchors":["mac:02:00:00:00:00:01"]}');
  `);
  old.close();

  const db = openDatabase(dbPath);
  t.after(() => db.close());

  assert.equal(db.sqlite.prepare("PRAGMA user_version").get()?.user_version, 1);
  const claims = db.readTopologyClaims({ at: start + 1000 });
  assert.equal(claims.length, 1);
  assert.equal(claims[0]?.collectorVersion, "0.8.9");
  assert.equal(claims[0]?.provenance.collectorVersion, "0.8.9");
  assert.equal(claims[0]?.nodeId, "n00000001");
});

void it("computes activeNeighborObservedAt over active non-retired neighbor leases and canonical aliases", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());

  const t0 = Date.UTC(2025, 0, 1, 10, 0, 0);
  db.appendObservation(
    topologyEnvelope("nas", "builtin:tailscale", "0.3.1", "nas-1", t0, 60_000, {
      anchors: ["tailscale:nas"],
      neighbors: [
        { anchors: ["tailscale:nas"] },
        { anchors: ["tailscale:peer"] },
      ],
    }),
    t0,
  );
  db.appendObservation(
    topologyEnvelope(
      "router",
      "builtin:tailscale",
      "0.3.1",
      "router-1",
      t0 + 10_000,
      60_000,
      {
        anchors: ["tailscale:router"],
        neighbors: [{ anchors: ["tailscale:peer"] }],
      },
    ),
    t0 + 10_000,
  );

  const nasId = db.nodeIdForObserver("nas");
  const routerId = db.nodeIdForObserver("router");
  assert.ok(nasId && routerId);
  const peerId = "n00000002";

  // Self-listed neighbor does not count as an active neighbor observation.
  assert.equal(db.activeNeighborObservedAt(nasId, t0), undefined);
  assert.equal(db.activeNeighborObservedAt("gateway:lan:1", t0), undefined);
  assert.equal(db.activeNeighborObservedAt("not-a-node", t0), undefined);

  // Half-open interval [t0, t0 + 60_000) and multi-reporter max(valid_from).
  assert.equal(db.activeNeighborObservedAt(peerId, t0 - 1), undefined);
  assert.equal(db.activeNeighborObservedAt(peerId, t0), t0);
  assert.equal(db.activeNeighborObservedAt(peerId, t0 + 10_000), t0 + 10_000);
  assert.equal(db.activeNeighborObservedAt(peerId, t0 + 59_999), t0 + 10_000);

  // Retiring router excludes router's interval at >= retiredAt while retaining nas's active interval.
  const retireRouterAt = t0 + 15_000;
  db.writeRetirement({
    nodeId: routerId,
    retiredAt: retireRouterAt,
    snapshotAt: t0 + 10_000,
    title: "router",
  });
  assert.equal(
    db.activeNeighborObservedAt(peerId, retireRouterAt - 1),
    t0 + 10_000,
  );
  assert.equal(db.activeNeighborObservedAt(peerId, retireRouterAt), t0);

  // Once nas's lease also expires, no active neighbor interval remains (while historical hasObservedNodeAt stays true).
  assert.equal(db.activeNeighborObservedAt(peerId, t0 + 60_000), undefined);
  assert.equal(db.hasObservedNodeAt(peerId, t0 + 60_000), true);

  // Promoting peer via later self observation after initial foreign observer creates an alias;
  // activeNeighborObservedAt follows canonicalNodeNumericId.
  db.appendObservation(
    topologyEnvelope(
      "peer",
      "builtin:network",
      "0.3.1",
      "peer-initial",
      t0 + 100_000,
      60_000,
      {
        anchors: ["wg:peer"],
      },
    ),
    t0 + 100_000,
  );
  const peerAliasId = db.nodeIdForObserver("peer");
  assert.ok(peerAliasId && peerAliasId !== peerId);
  db.appendObservation(
    topologyEnvelope(
      "peer",
      "builtin:tailscale",
      "0.3.1",
      "peer-self",
      t0 + 100_001,
      60_000,
      {
        anchors: ["wg:peer", "tailscale:peer"],
      },
    ),
    t0 + 100_001,
  );
  const canonicalPeerId = db.resolveNodeId(peerAliasId);
  assert.equal(canonicalPeerId, peerId);
  assert.equal(db.activeNeighborObservedAt(peerAliasId, t0 + 5_000), t0);
  assert.equal(db.activeNeighborObservedAt(canonicalPeerId, t0 + 5_000), t0);
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

void it("retains compressed topology provenance after reopening the database", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-claims-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "center.db");
  const db = openDatabase(path);
  for (const [time, version] of [
    [100, "1"],
    [200, "2"],
  ] as const)
    db.appendObservation(
      topologyEnvelope("router", "network", version, version, time, 150, {
        anchors: ["wg:router"],
      }),
      time,
    );
  db.close();

  const reopened = openDatabase(path);
  t.after(() => reopened.close());
  assert.equal(
    reopened.readTopologyClaims({ at: 199 })[0]?.provenance.collectorVersion,
    "1",
  );
  assert.equal(
    reopened.readTopologyClaims({ at: 250 })[0]?.provenance.collectorVersion,
    "2",
  );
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

void it("matches resolveNeighborId for live anchor ownership, primary-only fallback, conflicts, handover, and retired targets", (t) => {
  // Counterexample 1: Multi-anchor neighbor claimed by a live managed node resolves only to that owner.
  const db1 = openDatabase(":memory:");
  t.after(() => db1.close());

  db1.appendObservation(
    topologyEnvelope("router", "builtin:tailscale", "0.3.1", "r-1", 1000, 500, {
      anchors: ["tailscale:router"],
      neighbors: [{ anchors: ["mac:02:00:00:00:00:aa"] }],
    }),
    1000,
  );
  const oldPeerId = "n00000002";
  db1.appendObservation(
    topologyEnvelope(
      "laptop",
      "builtin:tailscale",
      "0.3.1",
      "l-1",
      1600,
      60_000,
      {
        anchors: ["tailscale:laptop"],
      },
    ),
    1600,
  );
  const laptopId = db1.nodeIdForObserver("laptop")!;
  assert.equal(laptopId, "n00000003");
  db1.appendObservation(
    topologyEnvelope(
      "router",
      "builtin:tailscale",
      "0.3.1",
      "r-2",
      2000,
      60_000,
      {
        anchors: ["tailscale:router"],
        neighbors: [{ anchors: ["mac:02:00:00:00:00:aa", "tailscale:laptop"] }],
      },
    ),
    2000,
  );
  assert.equal(db1.activeNeighborObservedAt(oldPeerId, 2500), undefined);
  assert.equal(db1.activeNeighborObservedAt(laptopId, 2500), 2000);

  // Counterexample 2: Pure unmanaged multi-anchor neighbor falls back only to anchors[0].
  const db2 = openDatabase(":memory:");
  t.after(() => db2.close());

  db2.appendObservation(
    topologyEnvelope("router", "builtin:tailscale", "0.3.1", "r-1", 1000, 500, {
      anchors: ["tailscale:router"],
      neighbors: [
        { anchors: ["mac:02:00:00:00:00:01"] },
        { anchors: ["tailscale:peer2"] },
      ],
    }),
    1000,
  );
  db2.appendObservation(
    topologyEnvelope(
      "router",
      "builtin:tailscale",
      "0.3.1",
      "r-2",
      2000,
      60_000,
      {
        anchors: ["tailscale:router"],
        neighbors: [{ anchors: ["mac:02:00:00:00:00:01", "tailscale:peer2"] }],
      },
    ),
    2000,
  );
  assert.equal(db2.activeNeighborObservedAt("n00000002", 2500), 2000);
  assert.equal(db2.activeNeighborObservedAt("n00000003", 2500), undefined);

  // Counterexample 3: Shared anchor conflict discards claims; expiry hands over ownership; retired target is excluded.
  const db3 = openDatabase(":memory:");
  t.after(() => db3.close());

  db3.appendObservation(
    topologyEnvelope("nas", "builtin:tailscale", "0.3.1", "nas-1", 1000, 400, {
      anchors: ["tailscale:shared"],
    }),
    1000,
  );
  db3.appendObservation(
    topologyEnvelope(
      "laptop",
      "builtin:tailscale",
      "0.3.1",
      "laptop-1",
      1200,
      60_000,
      {
        anchors: ["tailscale:shared", "tailscale:laptop"],
      },
    ),
    1200,
  );
  db3.appendObservation(
    topologyEnvelope(
      "router",
      "builtin:tailscale",
      "0.3.1",
      "router-1",
      1300,
      60_000,
      {
        anchors: ["tailscale:router"],
        neighbors: [{ anchors: ["tailscale:shared"] }],
      },
    ),
    1300,
  );
  const nasId = db3.nodeIdForObserver("nas")!;
  const sharedLaptopId = db3.nodeIdForObserver("laptop")!;
  assert.equal(nasId, "n00000001");
  assert.equal(sharedLaptopId, "n00000002");

  // At 1350 both nas and laptop actively claim "tailscale:shared" -> conflict -> discarded.
  assert.equal(db3.activeNeighborObservedAt(nasId, 1350), undefined);
  assert.equal(db3.activeNeighborObservedAt(sharedLaptopId, 1350), undefined);

  // At 2000 nas has expired; at 2500 laptop is sole live owner of "tailscale:shared".
  db3.appendObservation(
    topologyEnvelope(
      "router",
      "builtin:tailscale",
      "0.3.1",
      "router-2",
      2000,
      60_000,
      {
        anchors: ["tailscale:router"],
        neighbors: [{ anchors: ["tailscale:shared"] }],
      },
    ),
    2000,
  );
  assert.equal(db3.activeNeighborObservedAt(nasId, 2500), undefined);
  assert.equal(db3.activeNeighborObservedAt(sharedLaptopId, 2500), 2000);

  // If the target itself is retired at <= at, activeNeighborObservedAt returns undefined.
  db3.writeRetirement({
    nodeId: sharedLaptopId,
    retiredAt: 2400,
    snapshotAt: 2000,
    title: "laptop",
  });
  assert.equal(db3.activeNeighborObservedAt(sharedLaptopId, 2399), 2000);
  assert.equal(db3.activeNeighborObservedAt(sharedLaptopId, 2400), undefined);
});

void it("treats untrimmed sys.lifecycle values as alwaysOn in readNodeOnlineStateAt", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());

  db.appendObservation(
    {
      observerId: "padded",
      collectorId: "builtin:system",
      collectorVersion: "0.3.1",
      envelopeId: "padded-1",
      observedAt: 1000,
      leaseMs: 500,
      output: {
        topology: { anchors: ["tailscale:padded"] },
        attributes: { "sys.lifecycle": " ephemeral ", "sys.name": "padded" },
      },
    },
    1000,
  );

  const paddedId = db.nodeIdForObserver("padded")!;
  assert.equal(db.readNodeOnlineStateAt(paddedId, 1200), "up");
  assert.equal(db.readNodeOnlineStateAt(paddedId, 1500), "offline");
});

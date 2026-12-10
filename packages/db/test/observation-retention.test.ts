import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import { openDatabase } from "@enoki/db";

void it("opens persistent databases in WAL mode", () => {
  const directory = mkdtempSync(join(tmpdir(), "enoki-wal-"));
  const path = join(directory, "center.db");
  try {
    const db = openDatabase(path);
    try {
      assert.equal(
        db.sqlite.prepare("PRAGMA synchronous").get()?.synchronous,
        1,
      );
      assert.equal(
        db.sqlite.prepare("PRAGMA busy_timeout").get()?.timeout,
        5000,
      );
    } finally {
      db.close();
    }
    const sqlite = new DatabaseSync(path);
    try {
      assert.equal(
        sqlite.prepare("PRAGMA journal_mode").get()?.journal_mode,
        "wal",
      );
    } finally {
      sqlite.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void it("stores one business revision and keeps actual provenance for repeated attribute values", () => {
  const directory = mkdtempSync(join(tmpdir(), "enoki-attributes-"));
  const path = join(directory, "center.db");
  const tenMinutes = 600_000;
  try {
    const db = openDatabase(path);
    try {
      for (let index = 0; index < 360; index++) {
        const observedAt = index * tenMinutes;
        db.appendObservation(
          {
            observerId: "router",
            envelopeId: String(observedAt),
            collectorId: "hardware",
            collectorVersion: "1",
            leaseMs: 2 * tenMinutes,
            observedAt,
            output: { attributes: { hardware: "a".repeat(4096) } },
          },
          observedAt,
        );
      }
      const nodeId = db.nodeIdForObserver("router");
      assert.ok(nodeId);
      const revision = db.readAttributeRevisionByRef(
        nodeId,
        "hardware",
        200 * tenMinutes + 5,
        {
          firstMs: 0,
        },
      );
      assert.equal(revision?.lastConfirmedMs, 200 * tenMinutes);
      assert.equal(revision?.provenance.observedAt, 200 * tenMinutes);
    } finally {
      db.close();
    }
    const sqlite = new DatabaseSync(path);
    try {
      assert.equal(
        sqlite
          .prepare("SELECT count(*) AS count FROM attribute_revisions")
          .get()?.count,
        1,
      );
      const pages = Number(
        sqlite.prepare("PRAGMA page_count").get()?.page_count,
      );
      const bytes = Number(sqlite.prepare("PRAGMA page_size").get()?.page_size);
      assert.ok(
        pages * bytes < 1024 * 1024,
        "Repeated values should not grow the database by their payload size",
      );
    } finally {
      sqlite.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void it("converges with missing keys, same-millisecond winners, and late collector confirmations", () => {
  const db = openDatabase(":memory:");
  try {
    const envelopes = Array.from({ length: 214 }, (_, index) => ({
      observerId: "router",
      envelopeId: String(index).padStart(3, "0"),
      collectorId: index < 200 ? "hardware" : "hardware-v2",
      collectorVersion: index < 200 ? "1" : "2",
      leaseMs: 300,
      observedAt: index < 200 ? index * 10 : (index - 200) * 110,
      output: {
        attributes:
          index % 11 === 4 ? {} : { hardware: index < 200 ? "a" : "b" },
      },
    }));
    for (let index = 0; index < envelopes.length; index += 11) {
      db.appendObservations(
        envelopes.slice(index, index + 11).toReversed(),
        2000,
      );
    }
    db.appendObservations(envelopes.slice(195), 2000);

    const sorted = envelopes
      .filter(({ output }) => output.attributes.hardware !== undefined)
      .sort(
        (left, right) =>
          left.observedAt - right.observedAt ||
          left.collectorId.localeCompare(right.collectorId) ||
          left.envelopeId.localeCompare(right.envelopeId),
      );
    const winnerAt = new Map(
      sorted.map((envelope) => [envelope.observedAt, envelope]),
    );
    const nodeId = db.nodeIdForObserver("router");
    assert.ok(nodeId);
    let current: (typeof sorted)[number] | undefined;
    let firstMs = 0;
    let previousValue: string | undefined;
    for (let at = 0; at < 2000; at++) {
      const winner = winnerAt.get(at);
      if (winner !== undefined) {
        if (
          winner.output.attributes.hardware !==
          current?.output.attributes.hardware
        ) {
          firstMs = at;
          previousValue = current?.output.attributes.hardware;
        }
        current = winner;
      }
      assert.ok(current);
      assert.deepEqual(
        db.readNodeAttributeRevisionWithRefAt(nodeId, "hardware", at)?.revision,
        {
          value: current.output.attributes.hardware,
          ...(previousValue === undefined ? {} : { previousValue }),
          firstMs,
          lastConfirmedMs: current.observedAt,
          provenance: {
            observerId: "router",
            observedAt: current.observedAt,
            collectorId: current.collectorId,
            collectorVersion: current.collectorVersion,
          },
        },
        `observation time ${at}`,
      );
    }
  } finally {
    db.close();
  }
});

void it("coalesces topology and collector leases and rematerializes a late topology split", () => {
  const directory = mkdtempSync(join(tmpdir(), "enoki-topology-"));
  const path = join(directory, "center.db");
  const hours = 3_600_000;
  try {
    const db = openDatabase(path);
    const add = (observedAt: number, leaseMs: number, name = "a") => {
      db.appendObservation(
        {
          observerId: "router",
          collectorId: "network",
          collectorVersion: "1",
          envelopeId: String(observedAt),
          observedAt: hours * observedAt,
          leaseMs: hours * leaseMs,
          output: {
            topology: {
              anchors: ["wg:router"],
              neighbors: [
                { anchors: ["wg:peer"], name, contact: { active: true } },
              ],
            },
          },
        },
        30 * hours,
      );
    };
    try {
      add(0, 100);
      for (const time of [10, 20, 30]) add(time, 1);
      const sqlite = new DatabaseSync(path);
      try {
        for (const table of ["topology_intervals", "collector_leases"]) {
          assert.equal(
            sqlite.prepare(`SELECT count(*) AS count FROM ${table}`).get()
              ?.count,
            1,
          );
        }
      } finally {
        sqlite.close();
      }
      for (const [at, confirmed] of [
        [7, 0],
        [15, 10],
        [29, 20],
        [30, 30],
      ] as const)
        assert.equal(
          db.readTopologyClaims({ at: hours * at })[0]?.provenance.observedAt,
          hours * confirmed,
        );
      const peer = db
        .readObservations(15 * hours)
        .identities.get("anchor:wg:peer");
      assert.ok(peer);
      assert.deepEqual(db.readNeighborDiscoveryAt(peer, 15 * hours), {
        observedAt: 10 * hours,
        lastSeenAt: 10 * hours,
        name: "a",
      });
      add(5, 1, "b");
      for (const at of [4, 5, 6, 10, 11, 20, 21, 30, 31]) {
        const expected = [6, 11, 21, 31].includes(at)
          ? undefined
          : at === 5
            ? "b"
            : "a";
        assert.equal(
          db.readTopologyClaims({ at: hours * at })[0]?.topology.neighbors?.[0]
            ?.name,
          expected,
        );
        assert.equal(
          db.readActiveCollectorLeases(at * hours).length,
          expected === undefined ? 0 : 1,
        );
      }
      assert.equal(
        db.readTopologyClaims({ at: 30 * hours, envelopeId: "20" })[0]
          ?.provenance.observedAt,
        20 * hours,
      );
    } finally {
      db.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

void it("matches ordered topology and lease coverage with out-of-order envelopes", () => {
  const db = openDatabase(":memory:");
  try {
    const random = (seed: number) => {
      let state = seed;
      return (limit: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return (state >>> 12) % limit;
      };
    };
    for (const seed of [19, 371, 8181]) {
      const choose = random(seed);
      const observerId = String(seed);
      const points = Array.from({ length: 180 }, (_, index) => {
        const content = choose(4);
        const observedAt = choose(250);
        return {
          observerId,
          envelopeId: String(index).padStart(3, "0"),
          collectorId: "network",
          collectorVersion: "1",
          observedAt,
          leaseMs: 1 + choose(70),
          output:
            content === 0
              ? {}
              : {
                  topology: {
                    anchors: [`wg:${seed}`],
                    neighbors: [
                      {
                        anchors: ["wg:peer"],
                        name: String(content),
                        contact: { active: true },
                      },
                    ],
                  },
                },
        };
      });
      for (let index = 0; index < points.length; index += 7)
        db.appendObservations(points.slice(index, index + 7), 400);

      for (const topologyOnly of [true, false]) {
        const ordered = points
          .filter(
            (point) => !topologyOnly || point.output.topology !== undefined,
          )
          .sort(
            (left, right) =>
              left.observedAt - right.observedAt ||
              left.envelopeId.localeCompare(right.envelopeId),
          );
        const expected: {
          from: number;
          to: number;
          content: string | undefined;
          reports: typeof ordered;
        }[] = [];
        for (const [index, point] of ordered.entries()) {
          if (ordered[index + 1]?.observedAt === point.observedAt) continue;
          const content = point.output.topology?.neighbors[0]?.name;
          const latest = expected.at(-1);
          const deadline = point.observedAt + point.leaseMs;
          if (
            latest !== undefined &&
            latest.content === content &&
            latest.to >= point.observedAt
          ) {
            latest.to = Math.max(latest.to, deadline);
            latest.reports.push(point);
          } else {
            if (latest !== undefined && latest.to > point.observedAt)
              latest.to = point.observedAt;
            expected.push({
              from: point.observedAt,
              to: deadline,
              content,
              reports: [point],
            });
          }
        }
        for (let at = 0; at < 330; at++) {
          const interval = expected.find(
            ({ from, to }) => from <= at && at < to,
          );
          if (topologyOnly) {
            const claim = db.readTopologyClaims({ at, observerId })[0];
            const report = interval?.reports.findLast(
              ({ observedAt }) => observedAt <= at,
            );
            assert.equal(
              claim?.envelopeId,
              report?.envelopeId,
              `topology seed ${seed} at ${at}`,
            );
            assert.equal(
              claim?.topology.neighbors?.[0]?.name,
              interval?.content,
            );
          } else {
            const lease = db
              .readActiveCollectorLeases(at)
              .find((candidate) => candidate.observerId === observerId);
            assert.equal(
              lease?.validFrom,
              interval?.from,
              `lease seed ${seed} at ${at}`,
            );
            assert.equal(
              lease?.validTo,
              interval?.to,
              `lease seed ${seed} at ${at}`,
            );
          }
        }
      }
    }
  } finally {
    db.close();
  }
});

void it("retains cutoff baselines and removes expired history at one observation watermark", () => {
  const day = 86_400_000;
  const cutoff = 400 * day;
  const now = cutoff + 365 * day;
  const db = openDatabase(":memory:");
  try {
    for (const [offset, name, visible, leaseMs] of [
      [-20, "old", false, 1],
      [-3, "a", true, 15],
      [-1, "a", true, 1],
      [1, "a", true, 1],
      [3, "a", true, 1],
    ] as const) {
      db.appendObservation(
        {
          observerId: "router",
          envelopeId: String(offset),
          collectorId: "network",
          collectorVersion: "1",
          observedAt: cutoff + offset,
          leaseMs,
          output: {
            topology: visible ? { anchors: ["wg:router"] } : {},
            attributes: { name },
            metrics: [
              { key: "distance", kind: "gauge", unit: "count", value: offset },
            ],
          },
        },
        cutoff + 3,
      );
    }
    const id = db.nodeIdForObserver("router");
    assert.ok(id);
    const probePath = "probes/network.ts";
    const revision = db.activateRule(probePath, cutoff - 5, {
      path: probePath,
      source: "export default {}",
      hash: "v1",
      javascript: "exports.default = {}",
      binding: {
        kind: "probe",
        header: { name: "Network", source: "router" },
        sourceId: "router",
        refs: {},
      },
    });
    assert.ok(revision);
    for (const observedAt of [cutoff - 1, cutoff, cutoff + 1]) {
      db.appendObservations([], cutoff + 3, {
        observerId: "router",
        report: {
          startedAt: observedAt - 1,
          recoveredAt: observedAt,
          frozenSnapshot: { carrierUp: false },
        },
      });
      db.recordProbeEvaluation({
        probePath,
        observedAt,
        trigger: String(observedAt),
        revisionId: revision.revisionId,
        outcome: { status: "evaluated", verdict: { state: "up" } },
      });
      db.recordAlertTransition({
        alertKey: "builtin:node-offline",
        alertKind: "builtin",
        scope: "node",
        title: "Offline",
        subjectNodeId: id,
        observedAt,
        previousRevisionId: 0,
        revisionId: 0,
        fromState: "ok",
        toState: "critical",
        cause: "realityChange",
      });
    }
    db.maintainHistory(now);
    db.maintainHistory(now);
    for (const [table, time] of [
      ["disconnection_records", "recovered_at"],
      ["probe_evaluations", "observed_at"],
      ["alert_transitions", "observed_at"],
    ]) {
      const actual = db.sqlite
        .prepare(`SELECT ${time} AS at FROM ${table} ORDER BY ${time}`)
        .all();
      assert.deepEqual(
        actual.map(({ at }) => at),
        [cutoff, cutoff + 1],
      );
    }
    const baseline = db.readNodeAttributeRevisionWithRefAt(
      id,
      "name",
      cutoff,
    )?.revision;
    assert.equal(baseline?.firstMs, cutoff - 3);
    assert.equal(baseline?.previousValue, "old");
    assert.equal(baseline?.provenance.observedAt, cutoff - 1);
    assert.equal(
      db.readTopologyClaims({ at: cutoff })[0]?.provenance.observedAt,
      cutoff - 1,
    );
    assert.equal(db.readActiveCollectorLeases(cutoff)[0]?.validTo, cutoff + 12);
    assert.equal(
      db.readObservations(cutoff).observations[0]?.lastSelfAt,
      cutoff - 1,
    );
    for (const table of ["observations", "self_observations", "metric_samples"])
      assert.equal(
        db.sqlite
          .prepare(
            `SELECT count(*) AS count FROM ${table} WHERE observed_at < ?`,
          )
          .get(cutoff)?.count,
        0,
      );
    assert.equal(
      db.sqlite
        .prepare("SELECT count(*) AS count FROM attribute_revisions")
        .get()?.count,
      1,
    );
    assert.equal(
      db.appendObservation(
        {
          observerId: "router",
          envelopeId: "expired",
          collectorId: "network",
          collectorVersion: "1",
          observedAt: cutoff - 2,
          leaseMs: 1,
          output: { attributes: { name: "expired" } },
        },
        now,
      ),
      false,
    );
    db.appendObservation(
      {
        observerId: "router",
        envelopeId: "cutoff",
        collectorId: "network",
        collectorVersion: "1",
        observedAt: cutoff,
        leaseMs: 1,
        output: { topology: {}, attributes: { name: "b" } },
      },
      now,
    );
    assert.equal(db.readTopologyClaims({ at: cutoff }).length, 0);
    assert.equal(db.readTopologyClaims({ at: cutoff + 2 }).length, 0);
    assert.equal(
      db.readTopologyClaims({ at: cutoff + 3 })[0]?.provenance.observedAt,
      cutoff + 3,
    );
    assert.equal(
      db.readNodeAttributeRevisionWithRefAt(id, "name", cutoff + 1)?.revision
        .previousValue,
      "b",
    );
  } finally {
    db.close();
  }
});

void it("bounds each maintenance pass and persists its watermark and baselines on reopen", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "enoki-retention-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "center.db");
  const cutoff = 400 * 86_400_000;
  const now = cutoff + 365 * 86_400_000;
  const db = openDatabase(path);
  try {
    db.appendObservations(
      Array.from({ length: 600 }, (_, index) => ({
        observerId: "router",
        envelopeId: String(index),
        collectorId: "network",
        collectorVersion: "1",
        observedAt: cutoff - 600 + index,
        leaseMs: 650,
        output: {
          attributes: { label: "router" },
          topology: { anchors: ["wg:router"] },
        },
      })),
      cutoff,
    );
    db.maintainHistory(now);
    assert.equal(
      db.sqlite.prepare("SELECT count(*) AS count FROM observations").get()
        ?.count,
      344,
    );
  } finally {
    db.close();
  }
  const reopened = openDatabase(path);
  t.after(() => reopened.close());
  for (let pass = 0; pass < 3; pass++) reopened.maintainHistory(now);
  assert.equal(
    reopened.sqlite.prepare("SELECT count(*) AS count FROM observations").get()
      ?.count,
    0,
  );
  assert.equal(
    reopened.readTopologyClaims({ at: cutoff })[0]?.provenance.observedAt,
    cutoff - 1,
  );
  assert.equal(
    reopened.readActiveCollectorLeases(cutoff)[0]?.validTo,
    cutoff + 649,
  );
  const id = reopened.nodeIdForObserver("router");
  assert.ok(id);
  assert.equal(
    reopened.readNodeAttributeRevisionWithRefAt(id, "label", cutoff)?.revision
      .lastConfirmedMs,
    cutoff - 1,
  );
});

void it("uses the newest real gateway confirmation when shared topology has expired", () => {
  const db = openDatabase(":memory:");
  try {
    for (const at of [0, 10, 20]) {
      for (const [observerId, address] of [
        ["router-a", "10.0.0.2"],
        ["router-b", "10.0.0.3"],
      ] as const) {
        db.appendObservation(
          {
            observerId,
            envelopeId: String(at),
            observedAt: at,
            collectorId: "lan",
            collectorVersion: "1",
            leaseMs: 15,
            output: {
              topology: {
                lanInterfaces: [
                  {
                    interface: "eth0",
                    address,
                    cidr: "10.0.0.0/24",
                    gatewayIp: "10.0.0.1",
                    neighbors: [["10.0.0.1", "02:00:00:00:00:01"]],
                  },
                ],
              },
            },
          },
          at,
        );
      }
    }
    assert.equal([...db.sharedGatewayObservationTimes("10.0.0.1", 40)][0], 20);
  } finally {
    db.close();
  }
});

void it("prunes reports and payloads after their baseline can no longer cross the retention cutoff", () => {
  const db = openDatabase(":memory:");
  const cutoff = 400 * 86_400_000;
  const now = cutoff + 365 * 86_400_000;
  try {
    for (let id = 0; id < 32; id++) {
      db.appendObservation(
        {
          observerId: `router-${id}`,
          envelopeId: "initial",
          observedAt: cutoff - 5,
          collectorId: "lan",
          collectorVersion: "1",
          leaseMs: id === 0 ? 20 : 1,
          output: { topology: { anchors: [`wg:${id}`] } },
        },
        cutoff,
      );
    }
    db.maintainHistory(now);
    for (const table of ["retained_topology_reports", "topology_payloads"])
      assert.equal(
        db.sqlite.prepare(`SELECT count(*) AS count FROM ${table}`).get()
          ?.count,
        1,
      );
    assert.equal(
      db.readTopologyClaims({ at: cutoff })[0]?.provenance.observedAt,
      cutoff - 5,
    );
    db.maintainHistory(now + 20);
    for (const table of ["retained_topology_reports", "topology_payloads"])
      assert.equal(
        db.sqlite.prepare(`SELECT count(*) AS count FROM ${table}`).get()
          ?.count,
        0,
      );
  } finally {
    db.close();
  }
});

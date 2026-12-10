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
    openDatabase(path).close();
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
  try {
    const db = openDatabase(path);
    try {
      for (let observedAt = 0; observedAt < 3600; observedAt += 10) {
        db.appendObservation(
          {
            observerId: "router",
            envelopeId: String(observedAt),
            collectorId: "hardware",
            collectorVersion: "1",
            leaseMs: 300,
            observedAt,
            output: { attributes: { hardware: "a".repeat(4096) } },
          },
          observedAt,
        );
      }
      const nodeId = db.nodeIdForObserver("router");
      assert.ok(nodeId);
      const revision = db.readAttributeRevisionByRef(nodeId, "hardware", 2005, {
        firstMs: 0,
      });
      assert.equal(revision?.lastConfirmedMs, 2000);
      assert.equal(revision?.provenance.observedAt, 2000);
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
        pages * bytes < 512 * 1024,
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

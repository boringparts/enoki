import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import type { ObservationEnvelope } from "@enoki/core";
import { openDatabase } from "@enoki/db";

function sampleEnvelope(
  observerId: string,
  envelopeId: string,
  observedAt: number,
  uptimeValue: number,
): ObservationEnvelope {
  return {
    observerId,
    envelopeId,
    collectorId: "builtin:system",
    collectorVersion: "1.0.0",
    observedAt,
    leaseMs: 60_000,
    output: {
      topology: { anchors: [`observer:${observerId}`] },
      attributes: { "sys.name": observerId },
      metrics: [
        {
          key: "sys.uptime_seconds",
          kind: "gauge",
          unit: "s",
          value: uptimeValue,
        },
      ],
    },
  };
}

void it("reads observer token metadata without exposing the hash or changing user_version", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-edge-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const db = openDatabase(join(dir, "center.db"));
  t.after(() => db.close());

  assert.equal(db.sqlite.prepare("PRAGMA user_version").get()?.user_version, 1);
  assert.equal(db.readEdgeToken("router"), undefined);

  assert.equal(
    db.issueEdgeToken({
      observerId: "router",
      hash: "deadbeef".repeat(8),
      createdAt: 1000,
    }),
    true,
  );
  assert.equal(
    db.issueEdgeToken({
      observerId: "nas",
      hash: "cafebabe".repeat(8),
      createdAt: 2000,
    }),
    true,
  );

  const routerToken = db.readEdgeToken("router");
  assert.deepEqual(routerToken, { observerId: "router", createdAt: 1000 });
  assert.deepEqual(Object.keys(routerToken ?? {}).toSorted(), [
    "createdAt",
    "observerId",
  ]);
  assert.deepEqual(
    db.listEdgeTokens().find((entry) => entry.observerId === "router"),
    routerToken,
  );

  assert.equal(db.revokeEdgeToken("router"), true);
  assert.equal(db.readEdgeToken("router"), undefined);
  assert.deepEqual(db.readEdgeToken("nas"), {
    observerId: "nas",
    createdAt: 2000,
  });
  assert.equal(db.sqlite.prepare("PRAGMA user_version").get()?.user_version, 1);
});

void it("deduplicates by (observerId, envelopeId) and rolls back the entire transaction when onAccepted fails", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-ingest-tx-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const db = openDatabase(join(dir, "center.db"));
  t.after(() => db.close());

  const at = Date.UTC(2025, 0, 1);
  const routerSample = sampleEnvelope("router", "shared-env-1", at, 10);
  const nasSample = sampleEnvelope("nas", "shared-env-1", at + 100, 20);

  assert.throws(
    () =>
      db.appendObservations(
        [routerSample],
        at,
        {
          observerId: "router",
          report: {
            startedAt: at - 50,
            recoveredAt: at,
            frozenSnapshot: { cause: "link-down" },
          },
        },
        () => {
          throw new Error("Simulated observation commit failure");
        },
      ),
    /Simulated observation commit failure/u,
  );

  assert.equal(db.nodeIdForObserver("router"), undefined);
  assert.deepEqual(db.readTimeline(at - 100, at, 10), []);

  // After rollback, the exact same (observerId, envelopeId) is still unrecorded and accepted cleanly.
  const firstAccepted = db.appendObservations([routerSample, routerSample], at);
  assert.equal(firstAccepted.length, 1);

  // Another observer reusing the same envelopeId is accepted independently.
  const secondAccepted = db.appendObservations([nasSample], at + 100);
  assert.equal(secondAccepted.length, 1);

  const routerNode = db.nodeIdForObserver("router");
  const nasNode = db.nodeIdForObserver("nas");
  assert.ok(routerNode && nasNode && routerNode !== nasNode);
  assert.equal(
    db.readLatestMetric(routerNode, "sys.uptime_seconds", at, at)?.value,
    10,
  );
  assert.equal(
    db.readLatestMetric(nasNode, "sys.uptime_seconds", at + 100, at + 100)
      ?.value,
    20,
  );
});

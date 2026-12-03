import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { DisconnectionReport, ObservationEnvelope } from "@enoki/core";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

import { createCheckStore } from "./check-store.ts";
import { createKnowledgeStore } from "./knowledge-store.ts";
import { createLensStore } from "./lens-store.ts";
import { createMetricStore } from "./metric-store.ts";
import {
  createObservationStore,
  type NeighborCorrection,
} from "./observation-store.ts";
import { createRuleStore } from "./rule-store.ts";

const edgeTokens = sqliteTable("edge_tokens", {
  observerId: text("observer_id").primaryKey(),
  hash: text().notNull().unique(),
  createdAt: integer("created_at").notNull(),
});

const observations = sqliteTable(
  "observations",
  {
    observerId: text("observer_id").notNull(),
    envelopeId: text("envelope_id").notNull(),
    observedAt: integer("observed_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.observerId, table.envelopeId] })],
);

type EdgeTokenHash = {
  readonly observerId: string;
  readonly createdAt: number;
  readonly hash: string;
};

/** Opens the center's SQLite datastore and initializes its schema before use. */
export function openDatabase(path: string, now: () => number = Date.now) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const sqlite = new DatabaseSync(path);
  try {
    sqlite.exec(`
      PRAGMA busy_timeout = 5000;
      BEGIN;
      CREATE TABLE IF NOT EXISTS edge_tokens (
        observer_id TEXT NOT NULL PRIMARY KEY,
        hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS observations (
        observer_id TEXT NOT NULL,
        envelope_id TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        PRIMARY KEY (observer_id, envelope_id)
      ) STRICT;
      COMMIT;
    `);
    const knowledge = createKnowledgeStore(sqlite);
    const rules = createRuleStore(sqlite);
    const checks = createCheckStore(sqlite);
    const observationsStore = createObservationStore(
      sqlite,
      knowledge.mergeNodeKnowledge,
      checks.invalidateAttributeChecks,
    );
    const metrics = createMetricStore(sqlite);
    const lenses = createLensStore(sqlite);
    let writing = false;
    let snapshotDepth = 0;
    const lockReadSnapshot = sqlite.prepare(
      "SELECT 1 FROM edge_tokens LIMIT 1",
    );
    function transact<T>(write: () => T): T {
      sqlite.exec("BEGIN IMMEDIATE");
      writing = true;
      try {
        const result = write();
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      } finally {
        writing = false;
      }
    }
    /** Pins one consistent SQLite read snapshot across related lookups without nesting transactions. */
    function withReadSnapshot<T>(read: () => T): T {
      if (writing || snapshotDepth > 0) return read();
      sqlite.exec("BEGIN DEFERRED");
      snapshotDepth++;
      try {
        lockReadSnapshot.get();
        const result = read();
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          sqlite.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure when SQLite already aborted the transaction.
        }
        throw error;
      } finally {
        snapshotDepth--;
      }
    }
    const maintainMetrics = (at: number): void => {
      if (!writing && snapshotDepth === 0 && metrics.needsMaintenance(at))
        transact(() => metrics.maintain(at));
    };
    if (
      sqlite
        .prepare(
          "SELECT 1 FROM pragma_table_info('observations') WHERE name = 'payload'",
        )
        .get() !== undefined
    ) {
      transact(() => {
        // Import chronologically before compaction so even the oldest retained increments have a baseline.
        for (const { payload } of sqlite
          .prepare(
            "SELECT payload FROM observations ORDER BY observed_at, observer_id, envelope_id",
          )
          .iterate()) {
          metrics.record(
            JSON.parse(String(payload)) as ObservationEnvelope,
            Number.MIN_SAFE_INTEGER,
          );
        }
        metrics.maintain(now());
        sqlite.exec("ALTER TABLE observations DROP COLUMN payload");
      });
    }
    const db = drizzle({ client: sqlite });
    const health = sqlite.prepare(
      "SELECT observer_id FROM edge_tokens LIMIT 1",
    );
    function appendObservations(
      envelopes: readonly ObservationEnvelope[],
      at = now(),
      recovery?: { observerId: string; report: DisconnectionReport },
      onAccepted?: (
        observations: readonly ObservationEnvelope[],
        corrections: readonly NeighborCorrection[],
      ) => void,
    ): ObservationEnvelope[] {
      return transact(() => {
        if (metrics.needsMaintenance(at)) metrics.maintain(at);
        const accepted = envelopes
          .filter(
            ({ observerId, envelopeId, observedAt }) =>
              db
                .insert(observations)
                .values({ observerId, envelopeId, observedAt })
                .onConflictDoNothing()
                .run().changes === 1,
          )
          .sort(
            (left, right) =>
              left.observedAt - right.observedAt ||
              Buffer.compare(
                Buffer.from(left.envelopeId),
                Buffer.from(right.envelopeId),
              ),
          );
        const corrections: NeighborCorrection[] = [];
        for (const observation of accepted) {
          corrections.push(...observationsStore.record(observation));
          metrics.record(observation, at);
        }
        if (recovery !== undefined)
          observationsStore.recordDisconnection(
            recovery.observerId,
            recovery.report,
          );
        if (accepted.length > 0) onAccepted?.(accepted, corrections);
        return accepted;
      });
    }
    return {
      sqlite,
      ...rules,
      ...lenses,
      ...checks,
      ...knowledge,
      hasObservedNode: observationsStore.hasObservedNode,
      lastObservedAt: observationsStore.lastObservedAt,
      sharedGatewayObservationTimes:
        observationsStore.sharedGatewayObservationTimes,
      lastAttributeConfirmationAt:
        observationsStore.lastAttributeConfirmationAt,
      transact,
      withReadSnapshot,
      readNodeAttributeAt: observationsStore.readNodeAttributeAt,
      readNodeAttributesAt: observationsStore.readNodeAttributesAt,
      readNodeOnlineStateAt: observationsStore.readNodeOnlineStateAt,
      /** Throws if the SQLite store cannot serve a query. */
      checkReady: () => void health.get(),
      close: () => sqlite.close(),
      issueEdgeToken(token: EdgeTokenHash): boolean {
        return (
          db
            .insert(edgeTokens)
            .values(token)
            .onConflictDoNothing({ target: edgeTokens.observerId })
            .run().changes === 1
        );
      },
      listEdgeTokens() {
        return db
          .select({
            observerId: edgeTokens.observerId,
            createdAt: edgeTokens.createdAt,
          })
          .from(edgeTokens)
          .orderBy(edgeTokens.observerId)
          .all();
      },
      revokeEdgeToken(observerId: string): boolean {
        return (
          db
            .delete(edgeTokens)
            .where(eq(edgeTokens.observerId, observerId))
            .run().changes === 1
        );
      },
      edgeObserver(hash: string): string | undefined {
        return db
          .select({ observerId: edgeTokens.observerId })
          .from(edgeTokens)
          .where(eq(edgeTokens.hash, hash))
          .get()?.observerId;
      },
      /** Commits an envelope's idempotency key and derived observations together. */
      appendObservation(observation: ObservationEnvelope, at = now()): boolean {
        return appendObservations([observation], at).length === 1;
      },
      /** Derives check effects from the complete accepted upload before committing it. */
      appendObservations,
      readObservations: (at: number) => observationsStore.read(at),
      readTimeline: (from: number, at: number, limit: number) =>
        [
          ...observationsStore.readTimeline(from, at, limit),
          ...checks.readTransitions(from, at, limit),
          ...knowledge.readCaseTimeline(from, at, limit),
          ...knowledge.readRetirementTimeline(from, at, limit),
        ]
          .sort((left, right) => right.observedAt - left.observedAt)
          .slice(0, limit),
      readNodeBlame: observationsStore.readNodeBlame,
      listAttributeKeys: (nodeId: string) =>
        observationsStore.listAttributeKeys(nodeId),
      listMetricKeys: (nodeId: string, at?: number) =>
        metrics.listMetricKeys(nodeId, at),
      maintainMetrics,
      readLatestMetric(
        nodeId: string,
        key: string,
        at: number,
        current = now(),
      ) {
        maintainMetrics(current);
        return metrics.readLatestMetric(nodeId, key, at, current);
      },
      readLatestMetrics(nodeId: string, at: number, current = now()) {
        maintainMetrics(current);
        return metrics.readLatestMetrics(nodeId, at, current);
      },
      listMetricDescriptors(nodeId: string, at: number, current = now()) {
        maintainMetrics(current);
        return metrics.listMetricDescriptors(nodeId, at, current);
      },
      readMetricWindow(
        nodeId: string,
        key: string,
        window: { from: number; at: number; now: number },
      ) {
        maintainMetrics(window.now);
        return metrics.readMetricWindow(nodeId, key, window);
      },
      nodeIdForObserver: observationsStore.nodeIdForObserver,
      resolveNodeId: (nodeId: string) =>
        observationsStore.resolveNodeId(nodeId),
    };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

export type CenterDatabase = ReturnType<typeof openDatabase>;

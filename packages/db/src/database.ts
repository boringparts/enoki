import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { ObservationEnvelope } from "@enoki/core";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

import { createObservationStore } from "./observation-store.ts";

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
    payload: text().notNull(),
  },
  (table) => [primaryKey({ columns: [table.observerId, table.envelopeId] })],
);

type EdgeTokenHash = {
  readonly observerId: string;
  readonly createdAt: number;
  readonly hash: string;
};

/** Opens the center's SQLite datastore and initializes its schema before use. */
export function openDatabase(path: string) {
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
        payload TEXT NOT NULL,
        PRIMARY KEY (observer_id, envelope_id)
      ) STRICT;
      COMMIT;
    `);
    const observationsStore = createObservationStore(sqlite);
    const db = drizzle({ client: sqlite });
    const health = sqlite.prepare(
      "SELECT observer_id FROM edge_tokens LIMIT 1",
    );
    return {
      sqlite,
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
      /** Commits the immutable envelope and its derived observations together. */
      appendObservation(observation: ObservationEnvelope): void {
        sqlite.exec("BEGIN IMMEDIATE");
        try {
          const inserted =
            db
              .insert(observations)
              .values({
                observerId: observation.observerId,
                envelopeId: observation.envelopeId,
                observedAt: observation.observedAt,
                payload: JSON.stringify(observation),
              })
              .onConflictDoNothing()
              .run().changes === 1;
          if (inserted) observationsStore.record(observation);
          sqlite.exec("COMMIT");
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      },
      readObservations: (at: number) => observationsStore.read(at),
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

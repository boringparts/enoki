import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  encodeTimelineCursor,
  type AttributeObservationCursor,
  type AttributeRevisionCursor,
  type DecodedAttributeObservationRef,
  type DecodedAttributeRevisionRef,
  type DecodedTimelineEventRef,
  type DisconnectionReport,
  type EdgeTokenSummary,
  type ObservationEnvelope,
  type SeriesTransform,
  type TimelineCursor,
  type TimelineEventEntry,
  type TimelineEventKind,
  type TimelineEventListItem,
} from "@enoki/core";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

import { createAlertStore } from "./alert-store.ts";
import { createCheckStore } from "./check-store.ts";
import { createKnowledgeStore } from "./knowledge-store.ts";
import { createLensStore } from "./lens-store.ts";
import { createMetricStore } from "./metric-store.ts";
import { createNotificationStore } from "./notification-store.ts";
import {
  createObservationStore,
  type NeighborCorrection,
} from "./observation-store.ts";
import { createProbeStore } from "./probe-store.ts";
import { createRuleStore } from "./rule-store.ts";
import { compareTimelineEvents } from "./timeline-cursor.ts";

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
    collectorId: text("collector_id"),
    collectorVersion: text("collector_version"),
    leaseMs: integer("lease_ms"),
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
        collector_id TEXT,
        collector_version TEXT,
        lease_ms INTEGER,
        PRIMARY KEY (observer_id, envelope_id)
      ) STRICT;
      COMMIT;
    `);
    const observationColumns = new Set(
      (
        sqlite
          .prepare("SELECT name FROM pragma_table_info('observations')")
          .all() as { name: string }[]
      ).map(({ name }) => name),
    );
    const missingObservationMeta =
      !observationColumns.has("collector_id") ||
      !observationColumns.has("collector_version") ||
      !observationColumns.has("lease_ms");
    if (missingObservationMeta) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        if (!observationColumns.has("collector_id"))
          sqlite.exec("ALTER TABLE observations ADD COLUMN collector_id TEXT");
        if (!observationColumns.has("collector_version"))
          sqlite.exec(
            "ALTER TABLE observations ADD COLUMN collector_version TEXT",
          );
        if (!observationColumns.has("lease_ms"))
          sqlite.exec("ALTER TABLE observations ADD COLUMN lease_ms INTEGER");
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    }
    const knowledge = createKnowledgeStore(sqlite);
    const rules = createRuleStore(sqlite);
    const checks = createCheckStore(sqlite);
    const observationsStore = createObservationStore(
      sqlite,
      knowledge.mergeNodeKnowledge,
      checks.invalidateAttributeChecks,
    );
    if (missingObservationMeta && !observationColumns.has("payload")) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        sqlite.exec(`
          UPDATE observations AS o
          SET
            collector_id = coalesce(
              collector_id,
              (SELECT c.collector_id FROM attribute_confirmations c WHERE c.observer_id = o.observer_id AND c.envelope_id = o.envelope_id LIMIT 1),
              (SELECT t.collector_id FROM topology_intervals t WHERE t.observer_id = o.observer_id AND t.envelope_id = o.envelope_id LIMIT 1)
            ),
            collector_version = coalesce(
              collector_version,
              (SELECT c.collector_version FROM attribute_confirmations c WHERE c.observer_id = o.observer_id AND c.envelope_id = o.envelope_id LIMIT 1),
              (SELECT t.collector_version FROM topology_intervals t WHERE t.observer_id = o.observer_id AND t.envelope_id = o.envelope_id LIMIT 1)
            )
          WHERE collector_id IS NULL OR collector_version IS NULL
        `);
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    }
    const metrics = createMetricStore(sqlite);
    const lenses = createLensStore(sqlite);
    const probes = createProbeStore(sqlite);
    const alerts = createAlertStore(sqlite);
    const notifications = createNotificationStore(sqlite);
    let writing = false;
    let writeGenerationCount = 0;
    let snapshotDepth = 0;
    const health = sqlite.prepare(
      "SELECT observer_id FROM edge_tokens LIMIT 1",
    );
    function transact<T>(write: () => T): T {
      if (writing) return write();
      if (snapshotDepth > 0)
        throw new Error("Cannot open write transaction inside read snapshot");
      sqlite.exec("BEGIN IMMEDIATE");
      writing = true;
      try {
        const result = write();
        sqlite.exec("COMMIT");
        writeGenerationCount++;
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
        health.get();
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
    const maintainMetrics = (at = now()): void => {
      if (!writing && metrics.needsMaintenance(at))
        transact(() => metrics.maintain(at));
    };
    if (observationColumns.has("payload")) {
      const updateEnvelopeMeta = sqlite.prepare(
        "UPDATE observations SET collector_id = ?, collector_version = ?, lease_ms = ? WHERE observer_id = ? AND envelope_id = ?",
      );
      transact(() => {
        // Import chronologically before retention trimming so even the oldest retained increments have a baseline.
        for (const { payload } of sqlite
          .prepare(
            "SELECT payload FROM observations ORDER BY observed_at, observer_id, envelope_id",
          )
          .iterate()) {
          const envelope = JSON.parse(String(payload)) as ObservationEnvelope;
          updateEnvelopeMeta.run(
            envelope.collectorId,
            envelope.collectorVersion,
            envelope.leaseMs ?? null,
            envelope.observerId,
            envelope.envelopeId,
          );
          metrics.record(envelope, Number.MIN_SAFE_INTEGER);
        }
        metrics.maintain(now());
        sqlite.exec("ALTER TABLE observations DROP COLUMN payload");
      });
    }
    const db = drizzle({ client: sqlite });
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
            ({
              observerId,
              envelopeId,
              observedAt,
              collectorId,
              collectorVersion,
              leaseMs,
            }) =>
              db
                .insert(observations)
                .values({
                  observerId,
                  envelopeId,
                  observedAt,
                  collectorId,
                  collectorVersion,
                  leaseMs: leaseMs ?? null,
                })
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
    function queryTimeline({
      from,
      at,
      limit,
      cursor,
      kind,
      nodeId,
      observerId,
      checkId,
      alertId,
    }: {
      from: number;
      at: number;
      limit: number;
      cursor?: TimelineCursor | undefined;
      kind?: TimelineEventKind | undefined;
      nodeId?: string | undefined;
      observerId?: string | undefined;
      checkId?: string | undefined;
      alertId?: string | undefined;
    }): { events: TimelineEventListItem[]; nextCursor?: string } {
      if (from > at || limit < 1) return { events: [] };
      if (
        (checkId !== undefined || alertId !== undefined) &&
        kind !== undefined &&
        kind !== "transitionEvent"
      )
        return { events: [] };
      if (checkId !== undefined && alertId !== undefined) return { events: [] };
      const ruleFilter = checkId !== undefined || alertId !== undefined;
      const merged: TimelineEventListItem[] = [];
      if ((kind === undefined || kind === "attributeRevision") && !ruleFilter) {
        merged.push(
          ...observationsStore.readAttributeTimelineEntries(from, at, limit, {
            cursor,
            nodeId,
          }),
        );
      }
      if (
        (kind === undefined || kind === "disconnectionRecord") &&
        !ruleFilter
      ) {
        merged.push(
          ...observationsStore.readDisconnectionTimelineEntries(
            from,
            at,
            limit,
            {
              cursor,
              nodeId,
              observerId,
            },
          ),
        );
      }
      if (kind === undefined || kind === "transitionEvent") {
        if (alertId === undefined) {
          merged.push(
            ...checks.readTransitionTimelineEntries(from, at, limit, {
              cursor,
              nodeId,
              checkId,
              resolveNodeId: (id) => observationsStore.resolveNodeId(id),
            }),
          );
        }
        if (checkId === undefined) {
          merged.push(
            ...alerts.readTransitionTimelineEntries(from, at, limit, {
              cursor,
              nodeId,
              alertId,
              resolveNodeId: (id) => observationsStore.resolveNodeId(id),
            }),
          );
        }
      }
      if ((kind === undefined || kind === "caseArchived") && !ruleFilter) {
        merged.push(
          ...knowledge.readCaseTimelineEntries(from, at, limit, {
            cursor,
            nodeId,
          }),
        );
      }
      if ((kind === undefined || kind === "nodeRetired") && !ruleFilter) {
        merged.push(
          ...knowledge.readRetirementTimelineEntries(from, at, limit, {
            cursor,
            nodeId,
          }),
        );
      }
      merged.sort(compareTimelineEvents);
      const hasMore = merged.length > limit;
      const events = hasMore ? merged.slice(0, limit) : merged;
      const last = hasMore ? events.at(-1) : undefined;
      return {
        events,
        ...(last === undefined
          ? {}
          : {
              nextCursor: encodeTimelineCursor(last.observedAt, last.eventRef),
            }),
      };
    }

    function readTimelineEvent(
      ref: DecodedTimelineEventRef,
      at: number,
    ): TimelineEventEntry | undefined {
      switch (ref.kind) {
        case "transitionEvent":
          return ref.source === "alert"
            ? alerts.readTransitionTimelineEvent(ref.id, at)
            : checks.readTransitionTimelineEvent(ref.id, at);
        case "attributeRevision":
          return observationsStore.readAttributeTimelineEvent(ref, at);
        case "disconnectionRecord":
          return observationsStore.readDisconnectionTimelineEvent(ref, at);
        case "nodeRetired":
          return knowledge.readRetirementTimelineEvent(
            ref.nodeId,
            ref.retiredAt,
            at,
          );
        case "caseArchived":
          return knowledge.readCaseTimelineEvent(
            ref.caseId,
            ref.archivedAt,
            at,
          );
      }
    }

    return {
      sqlite,
      ...rules,
      ...lenses,
      ...checks,
      ...probes,
      ...alerts,
      ...knowledge,
      listNotificationSinks: () => notifications.listNotificationSinks(),
      listNotificationSinkNames: () =>
        notifications.listNotificationSinkNames(),
      readNotificationSinkSummary: (name: string) =>
        notifications.readNotificationSinkSummary(name),
      readNotificationSinkForDelivery: (name: string) =>
        notifications.readNotificationSinkForDelivery(name),
      upsertNotificationSink: (
        name: Parameters<typeof notifications.upsertNotificationSink>[0],
        config: Parameters<typeof notifications.upsertNotificationSink>[1],
        updatedAt = now(),
      ) =>
        transact(() =>
          notifications.upsertNotificationSink(name, config, updatedAt),
        ),
      deleteNotificationSink: (name: string) =>
        transact(() => notifications.deleteNotificationSink(name)),
      allocateNotificationMessageHeaders: (
        args: Parameters<
          typeof notifications.allocateNotificationMessageHeaders
        >[0],
      ) =>
        transact(() => notifications.allocateNotificationMessageHeaders(args)),
      readNotificationIncident: (
        alertKey: string,
        subjectNodeId: string | undefined,
        activeSince: number,
      ) =>
        notifications.readNotificationIncident(
          alertKey,
          subjectNodeId,
          activeSince,
        ),
      openNotificationIncident: (
        args: Parameters<typeof notifications.openNotificationIncident>[0],
      ) => transact(() => notifications.openNotificationIncident(args)),
      updateNotificationIncidentSeverity: (
        args: Parameters<
          typeof notifications.updateNotificationIncidentSeverity
        >[0],
      ) =>
        transact(() => notifications.updateNotificationIncidentSeverity(args)),
      closeNotificationIncident: (
        args: Parameters<typeof notifications.closeNotificationIncident>[0],
      ) => transact(() => notifications.closeNotificationIncident(args)),
      enqueueNotificationOutbox: (
        args: Parameters<typeof notifications.enqueueNotificationOutbox>[0],
      ) => transact(() => notifications.enqueueNotificationOutbox(args)),
      readDueNotificationOutbox: (at: number, limit?: number) =>
        notifications.readDueNotificationOutbox(at, limit),
      readNotificationOutboxStats: () =>
        notifications.readNotificationOutboxStats(),
      markNotificationOutboxDelivered: (id: number, deliveredAt = now()) =>
        transact(() =>
          notifications.markNotificationOutboxDelivered(id, deliveredAt),
        ),
      markNotificationOutboxFailed: (
        id: number,
        error: string,
        nextAttemptAt: number,
      ) =>
        transact(() =>
          notifications.markNotificationOutboxFailed(id, error, nextAttemptAt),
        ),
      upsertNotificationRepeat: (
        args: Parameters<typeof notifications.upsertNotificationRepeat>[0],
      ) => transact(() => notifications.upsertNotificationRepeat(args)),
      readDueNotificationRepeats: (at: number) =>
        notifications.readDueNotificationRepeats(at),
      advanceNotificationRepeat: (
        alertKey: string,
        subjectNodeId = "",
        nextRepeatAt: number,
        updatedAt = now(),
      ) =>
        transact(() =>
          notifications.advanceNotificationRepeat(
            alertKey,
            subjectNodeId,
            nextRepeatAt,
            updatedAt,
          ),
        ),
      clearNotificationRepeat: (alertKey: string, subjectNodeId = "") =>
        transact(() =>
          notifications.clearNotificationRepeat(alertKey, subjectNodeId),
        ),
      readNotificationPolicy: () => notifications.readNotificationPolicy(),
      setNotificationPolicy: (
        entry: Parameters<typeof notifications.setNotificationPolicy>[0],
        updatedAt = now(),
      ) =>
        transact(() => notifications.setNotificationPolicy(entry, updatedAt)),
      setAlertDependencies: (
        ...args: Parameters<typeof alerts.setAlertDependencies>
      ) => transact(() => alerts.setAlertDependencies(...args)),
      removeAlertDependencies: (
        ...args: Parameters<typeof alerts.removeAlertDependencies>
      ) => transact(() => alerts.removeAlertDependencies(...args)),
      writeAlertRuntime: (
        ...args: Parameters<typeof alerts.writeAlertRuntime>
      ) => transact(() => alerts.writeAlertRuntime(...args)),
      removeAlertRuntime: (
        ...args: Parameters<typeof alerts.removeAlertRuntime>
      ) => transact(() => alerts.removeAlertRuntime(...args)),
      removeAlertRuntimesForKey: (
        ...args: Parameters<typeof alerts.removeAlertRuntimesForKey>
      ) => transact(() => alerts.removeAlertRuntimesForKey(...args)),
      removeAlertRuntimesForSubject: (
        ...args: Parameters<typeof alerts.removeAlertRuntimesForSubject>
      ) => transact(() => alerts.removeAlertRuntimesForSubject(...args)),
      recordAlertTransition: (
        ...args: Parameters<typeof alerts.recordAlertTransition>
      ) => transact(() => alerts.recordAlertTransition(...args)),
      updateAlertTransitionSuppressedReason: (
        ...args: Parameters<typeof alerts.updateAlertTransitionSuppressedReason>
      ) =>
        transact(() => alerts.updateAlertTransitionSuppressedReason(...args)),
      setProbeDependencies: (
        ...args: Parameters<typeof probes.setProbeDependencies>
      ) => transact(() => probes.setProbeDependencies(...args)),
      removeProbeDependencies: (
        ...args: Parameters<typeof probes.removeProbeDependencies>
      ) => transact(() => probes.removeProbeDependencies(...args)),
      recordProbeEvaluation: (
        ...args: Parameters<typeof probes.recordProbeEvaluation>
      ) => transact(() => probes.recordProbeEvaluation(...args)),
      maintainProbeEvaluations: (
        ...args: Parameters<typeof probes.maintainProbeEvaluations>
      ) => transact(() => probes.maintainProbeEvaluations(...args)),
      activateRule: (...args: Parameters<typeof rules.activateRule>) =>
        transact(() => rules.activateRule(...args)),
      activateLens: (...args: Parameters<typeof lenses.activateLens>) =>
        transact(() => lenses.activateLens(...args)),
      markLensSeed: (...args: Parameters<typeof lenses.markLensSeed>) =>
        transact(() => lenses.markLensSeed(...args)),
      invalidateAttributeChecks: (
        ...args: Parameters<typeof checks.invalidateAttributeChecks>
      ) => transact(() => checks.invalidateAttributeChecks(...args)),
      writeCheckRuntime: (
        ...args: Parameters<typeof checks.writeCheckRuntime>
      ) => transact(() => checks.writeCheckRuntime(...args)),
      removeCheckRuntime: (
        ...args: Parameters<typeof checks.removeCheckRuntime>
      ) => transact(() => checks.removeCheckRuntime(...args)),
      recordCheckEvaluation: (
        ...args: Parameters<typeof checks.recordCheckEvaluation>
      ) => transact(() => checks.recordCheckEvaluation(...args)),
      maintainEvaluations: (
        ...args: Parameters<typeof checks.maintainEvaluations>
      ) => transact(() => checks.maintainEvaluations(...args)),
      recordTransition: (...args: Parameters<typeof checks.recordTransition>) =>
        transact(() => checks.recordTransition(...args)),
      setNotificationSink: (
        ...args: Parameters<typeof checks.setNotificationSink>
      ) => transact(() => checks.setNotificationSink(...args)),
      completeNotification: (
        ...args: Parameters<typeof checks.completeNotification>
      ) => transact(() => checks.completeNotification(...args)),
      freezeRetirementSnapshot: (
        ...args: Parameters<typeof knowledge.freezeRetirementSnapshot>
      ) => transact(() => knowledge.freezeRetirementSnapshot(...args)),
      writeRetirement: (
        ...args: Parameters<typeof knowledge.writeRetirement>
      ) => transact(() => knowledge.writeRetirement(...args)),
      moveNodeKnowledge: (
        ...args: Parameters<typeof knowledge.moveNodeKnowledge>
      ) => transact(() => knowledge.moveNodeKnowledge(...args)),
      createCase: (...args: Parameters<typeof knowledge.createCase>) =>
        transact(() => knowledge.createCase(...args)),
      writeCaseVerdict: (
        ...args: Parameters<typeof knowledge.writeCaseVerdict>
      ) => transact(() => knowledge.writeCaseVerdict(...args)),
      appendCaseEntry: (
        ...args: Parameters<typeof knowledge.appendCaseEntry>
      ) => transact(() => knowledge.appendCaseEntry(...args)),
      archiveCase: (...args: Parameters<typeof knowledge.archiveCase>) =>
        transact(() => knowledge.archiveCase(...args)),
      writeGuardrail: (...args: Parameters<typeof knowledge.writeGuardrail>) =>
        transact(() => knowledge.writeGuardrail(...args)),
      mergeNodeKnowledge: (
        ...args: Parameters<typeof knowledge.mergeNodeKnowledge>
      ) => transact(() => knowledge.mergeNodeKnowledge(...args)),
      hasObservedNode: observationsStore.hasObservedNode,
      hasObservedNodeAt: observationsStore.hasObservedNodeAt,
      hasSelfObservationAt: observationsStore.hasSelfObservationAt,
      lastSelfObservationAt: observationsStore.lastSelfObservationAt,
      activeNeighborObservedAt: observationsStore.activeNeighborObservedAt,
      readNodeAttributeAt: observationsStore.readNodeAttributeAt,
      readNodeAttributesAt: observationsStore.readNodeAttributesAt,
      readNodeOnlineStateAt: observationsStore.readNodeOnlineStateAt,
      lastObservedAt: observationsStore.lastObservedAt,
      sharedGatewayObservationTimes:
        observationsStore.sharedGatewayObservationTimes,
      lastAttributeConfirmationAt:
        observationsStore.lastAttributeConfirmationAt,
      transact,
      withReadSnapshot,
      /** True while inside an uncommitted top-level write transaction. */
      isWriting: (): boolean => writing,
      /** Returns the count of committed top-level write transactions on this instance. */
      writeGeneration: (): number => writeGenerationCount,
      /** Throws if the SQLite store cannot serve a query. */
      checkReady: () => void health.get(),
      close: () => sqlite.close(),
      issueEdgeToken(token: EdgeTokenHash): boolean {
        return transact(
          () =>
            db
              .insert(edgeTokens)
              .values(token)
              .onConflictDoNothing({ target: edgeTokens.observerId })
              .run().changes === 1,
        );
      },
      listEdgeTokens(): EdgeTokenSummary[] {
        return db
          .select({
            observerId: edgeTokens.observerId,
            createdAt: edgeTokens.createdAt,
          })
          .from(edgeTokens)
          .orderBy(edgeTokens.observerId)
          .all();
      },
      readEdgeToken(observerId: string): EdgeTokenSummary | undefined {
        return db
          .select({
            observerId: edgeTokens.observerId,
            createdAt: edgeTokens.createdAt,
          })
          .from(edgeTokens)
          .where(eq(edgeTokens.observerId, observerId))
          .get();
      },
      revokeEdgeToken(observerId: string): boolean {
        return transact(
          () =>
            db
              .delete(edgeTokens)
              .where(eq(edgeTokens.observerId, observerId))
              .run().changes === 1,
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
      /** Returns the active collector leases at `at`, at most one per `(observerId, collectorId)`. */
      readActiveCollectorLeases: (at: number) =>
        observationsStore.readActiveCollectorLeases(at),
      /** Returns the collector lease covering `[effectiveAt, at]` for `(observerId, collectorId)`, if any. */
      readCollectorLeaseCovering: (
        observerId: string,
        collectorId: string,
        effectiveAt: number,
        at: number,
      ) =>
        observationsStore.readCollectorLeaseCovering(
          observerId,
          collectorId,
          effectiveAt,
          at,
        ),
      /** Reports whether `(observerId, collectorId)` holds an active collector lease covering `[effectiveAt, at]`. */
      hasCollectorLeaseCovering: (
        observerId: string,
        collectorId: string,
        effectiveAt: number,
        at: number,
      ) =>
        observationsStore.hasCollectorLeaseCovering(
          observerId,
          collectorId,
          effectiveAt,
          at,
        ),
      queryTimeline,
      readTimelineEvent,
      readTopologyClaims: observationsStore.readTopologyClaims,
      readNodeIdentityMetadata: observationsStore.readNodeIdentityMetadata,
      readLanPortObservationCandidates:
        observationsStore.readLanPortObservationCandidates,
      readTimeline: (from: number, at: number, limit: number) =>
        queryTimeline({ from, at, limit }).events,
      readNodeBlame: observationsStore.readNodeBlame,
      listAttributeKeys: (nodeId: string, at?: number) =>
        observationsStore.listAttributeKeys(nodeId, at),
      firstAttributeObservationAt: (
        nodeId: string,
        key: string,
        knownBefore?: number,
      ) =>
        observationsStore.firstAttributeObservationAt(nodeId, key, knownBefore),
      readNodeAttributeRevisionWithRefAt: (
        nodeId: string,
        key: string,
        at: number,
      ) =>
        observationsStore.readNodeAttributeRevisionWithRefAt(nodeId, key, at),
      readAttributeObservations: (
        nodeId: string,
        key: string,
        options: {
          from: number;
          at: number;
          limit: number;
          cursor?: AttributeObservationCursor | undefined;
        },
      ) => observationsStore.readAttributeObservations(nodeId, key, options),
      readAttributeObservationByRef: (
        nodeId: string,
        key: string,
        ref: DecodedAttributeObservationRef,
      ) => observationsStore.readAttributeObservationByRef(nodeId, key, ref),
      readAttributeRevisions: (
        nodeId: string,
        key: string,
        options: {
          from: number;
          at: number;
          limit: number;
          cursor?: AttributeRevisionCursor | undefined;
        },
      ) => observationsStore.readAttributeRevisions(nodeId, key, options),
      readAttributeRevisionByRef: (
        nodeId: string,
        key: string,
        at: number,
        ref: DecodedAttributeRevisionRef,
      ) => observationsStore.readAttributeRevisionByRef(nodeId, key, at, ref),
      listMetricKeys: (nodeId: string, at?: number) =>
        metrics.listMetricKeys(nodeId, at),
      maintainMetrics,
      readLatestMetric(
        nodeId: string,
        key: string,
        at: number,
        current = now(),
      ) {
        return metrics.readLatestMetric(nodeId, key, at, current);
      },
      readLatestMetrics(nodeId: string, at: number, current = now()) {
        return metrics.readLatestMetrics(nodeId, at, current);
      },
      readLatestMetricsWithProvenance(
        nodeId: string,
        at: number,
        current = now(),
      ) {
        return metrics.readLatestMetricsWithProvenance(nodeId, at, current);
      },
      listMetricDescriptors(nodeId: string, at: number, current = now()) {
        return metrics.listMetricDescriptors(nodeId, at, current);
      },
      readMetricPoint(
        nodeId: string,
        key: string,
        at: number,
        current = now(),
        knownBefore?: number,
      ) {
        return metrics.readMetricPoint(nodeId, key, at, current, knownBefore);
      },
      readMetricSample(
        nodeId: string,
        key: string,
        sampleRef: string,
        current = now(),
      ) {
        return metrics.readMetricSample(nodeId, key, sampleRef, current);
      },
      readMetricWindow(
        nodeId: string,
        key: string,
        window: { from: number; at: number; now: number },
      ) {
        return metrics.readMetricWindow(nodeId, key, window);
      },
      readMetricWindowSummary(
        nodeId: string,
        key: string,
        window: { from: number; at: number; now: number },
      ) {
        return metrics.readMetricWindowSummary(nodeId, key, window);
      },
      readMetricSeries(
        nodeId: string,
        key: string,
        window: { from: number; at: number; now: number },
      ) {
        return metrics.readMetricSeries(nodeId, key, window);
      },
      readMetricBuckets(
        nodeId: string,
        key: string,
        options: {
          from: number;
          at: number;
          now: number;
          bucketSeconds: number;
          transform?: SeriesTransform;
          scale?: number;
        },
      ) {
        return metrics.readMetricBuckets(nodeId, key, options);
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

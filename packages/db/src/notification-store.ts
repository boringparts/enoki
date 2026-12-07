import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import {
  notificationPolicyPath,
  redactNotificationSink,
  type AlertSeverity,
  type NotificationAction,
  type NotificationSinkConfig,
  type NotificationSinkName,
  type NotificationSinkSummary,
  type RuleDependencies,
} from "@enoki/core";

export type StoredNotificationSink = {
  readonly name: NotificationSinkName;
  readonly config: NotificationSinkConfig;
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type NotificationPolicyActivation = {
  readonly path: typeof notificationPolicyPath;
  readonly source: string;
  readonly hash: string;
  readonly javascript: string;
  readonly dependencies: RuleDependencies;
  readonly updatedAt: number;
};

export type NotificationOutboxEntry = {
  readonly id: number;
  readonly sinkName: NotificationSinkName;
  readonly transitionId: string;
  readonly alertKey: string;
  readonly subjectNodeId: string;
  readonly action: NotificationAction;
  readonly payloadJson: string;
  readonly messageId?: string;
  readonly threadRootId?: string;
  readonly inReplyTo?: string;
  readonly threadReferences: readonly string[];
  readonly idempotencyKey: string;
  readonly attempts: number;
  readonly nextAttemptAt: number;
  readonly lastError?: string;
  readonly createdAt: number;
  readonly deliveredAt?: number;
};

export type NotificationRepeatRecord = {
  readonly alertKey: string;
  readonly subjectNodeId: string;
  readonly activeSince: number;
  readonly sinks: readonly NotificationSinkName[];
  readonly repeatMinutes: number;
  readonly nextRepeatAt: number;
  readonly repeatSeq: number;
  readonly lastEventJson: string;
  readonly updatedAt: number;
};

export type NotificationIncidentRecord = {
  readonly alertKey: string;
  readonly subjectNodeId: string;
  readonly activeSince: number;
  readonly lastActiveSeverity: AlertSeverity;
  readonly peakSeverity: AlertSeverity;
  readonly closedAt?: number;
  readonly updatedAt: number;
};

type SinkRow = {
  name: NotificationSinkName;
  kind: NotificationSinkConfig["kind"];
  config: string;
  createdAt: number;
  updatedAt: number;
};

type ThreadRow = {
  rootMessageId: string;
  lastMessageId: string;
  referencesJson: string;
};

type OutboxRow = {
  id: number;
  sinkName: NotificationSinkName;
  transitionId: string;
  alertKey: string;
  subjectNodeId: string;
  action: NotificationAction;
  payloadJson: string;
  messageId: string | null;
  threadRootId: string | null;
  inReplyTo: string | null;
  threadReferences: string | null;
  idempotencyKey: string;
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: number;
  deliveredAt: number | null;
};

type RepeatRow = {
  alertKey: string;
  subjectNodeId: string;
  activeSince: number;
  sinksJson: string;
  repeatMinutes: number;
  nextRepeatAt: number;
  repeatSeq: number;
  lastEventJson: string;
  updatedAt: number;
};

type PolicyRow = {
  source: string;
  hash: string;
  javascript: string;
  dependenciesJson: string;
  updatedAt: number;
};

type IncidentRow = {
  alertKey: string;
  subjectNodeId: string;
  activeSince: number;
  lastActiveSeverity: AlertSeverity;
  peakSeverity: AlertSeverity;
  closedAt: number | null;
  updatedAt: number;
};

const maxStoredThreadReferences = 21;

function sanitizeMessageIdDomain(domainHint?: string): string {
  const candidate = domainHint?.trim().toLowerCase() ?? "";
  const cleaned = candidate.replace(/[^a-z0-9.-]/gu, "");
  return cleaned.length > 0 &&
    !cleaned.startsWith(".") &&
    !cleaned.endsWith(".")
    ? cleaned
    : "enoki.local";
}

function createRfcMessageId(domainHint?: string): string {
  return `<enoki.${randomUUID()}@${sanitizeMessageIdDomain(domainHint)}>`;
}

function capThreadReferences(references: readonly string[]): string[] {
  if (references.length <= maxStoredThreadReferences) return [...references];
  return [
    references[0]!,
    ...references.slice(-(maxStoredThreadReferences - 1)),
  ];
}

function rowToSink(row: SinkRow): StoredNotificationSink {
  return {
    name: row.name,
    config: JSON.parse(row.config) as NotificationSinkConfig,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function rowToOutbox(row: OutboxRow): NotificationOutboxEntry {
  return {
    id: row.id,
    sinkName: row.sinkName,
    transitionId: row.transitionId,
    alertKey: row.alertKey,
    subjectNodeId: row.subjectNodeId,
    action: row.action,
    payloadJson: row.payloadJson,
    ...(row.messageId === null ? {} : { messageId: row.messageId }),
    ...(row.threadRootId === null ? {} : { threadRootId: row.threadRootId }),
    ...(row.inReplyTo === null ? {} : { inReplyTo: row.inReplyTo }),
    threadReferences:
      row.threadReferences === null
        ? []
        : (JSON.parse(row.threadReferences) as string[]),
    idempotencyKey: row.idempotencyKey,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt,
    ...(row.lastError === null ? {} : { lastError: row.lastError }),
    createdAt: row.createdAt,
    ...(row.deliveredAt === null ? {} : { deliveredAt: row.deliveredAt }),
  };
}

function rowToRepeat(row: RepeatRow): NotificationRepeatRecord {
  return {
    alertKey: row.alertKey,
    subjectNodeId: row.subjectNodeId,
    activeSince: row.activeSince,
    sinks: JSON.parse(row.sinksJson) as NotificationSinkName[],
    repeatMinutes: row.repeatMinutes,
    nextRepeatAt: row.nextRepeatAt,
    repeatSeq: row.repeatSeq,
    lastEventJson: row.lastEventJson,
    updatedAt: row.updatedAt,
  };
}

function rowToIncident(row: IncidentRow): NotificationIncidentRecord {
  return {
    alertKey: row.alertKey,
    subjectNodeId: row.subjectNodeId,
    activeSince: row.activeSince,
    lastActiveSeverity: row.lastActiveSeverity,
    peakSeverity: row.peakSeverity,
    ...(row.closedAt === null ? {} : { closedAt: row.closedAt }),
    updatedAt: row.updatedAt,
  };
}

/**
 * SQLite persistence for credential-isolated named notification sinks, incident
 * email threads, exponential-backoff alert outbox, repeat schedules, and the
 * current-only `notifications.ts` policy.
 */
export function createNotificationStore(sqlite: DatabaseSync) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS notification_sinks (
      name TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('smtp', 'webhook')),
      config TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS notification_threads (
      alert_key TEXT NOT NULL,
      subject_node_id TEXT NOT NULL,
      active_since INTEGER NOT NULL,
      sink_name TEXT NOT NULL,
      root_message_id TEXT NOT NULL,
      last_message_id TEXT NOT NULL,
      references_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (alert_key, subject_node_id, active_since, sink_name)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS notification_incidents (
      alert_key TEXT NOT NULL,
      subject_node_id TEXT NOT NULL,
      active_since INTEGER NOT NULL,
      last_active_severity TEXT NOT NULL CHECK (last_active_severity IN ('warning', 'critical')),
      peak_severity TEXT NOT NULL CHECK (peak_severity IN ('warning', 'critical')),
      closed_at INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (alert_key, subject_node_id, active_since)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS alert_notification_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sink_name TEXT NOT NULL,
      transition_id TEXT NOT NULL,
      alert_key TEXT NOT NULL,
      subject_node_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('open', 'escalate', 'deescalate', 'repeat', 'recover')),
      payload_json TEXT NOT NULL,
      message_id TEXT,
      thread_root_id TEXT,
      in_reply_to TEXT,
      thread_references TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      delivered_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS alert_notification_outbox_pending
      ON alert_notification_outbox(next_attempt_at, id)
      WHERE delivered_at IS NULL;

    CREATE TABLE IF NOT EXISTS notification_repeats (
      alert_key TEXT NOT NULL,
      subject_node_id TEXT NOT NULL,
      active_since INTEGER NOT NULL,
      sinks_json TEXT NOT NULL,
      repeat_minutes REAL NOT NULL,
      next_repeat_at INTEGER NOT NULL,
      repeat_seq INTEGER NOT NULL DEFAULT 0,
      last_event_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (alert_key, subject_node_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS notification_repeats_due
      ON notification_repeats(next_repeat_at);

    CREATE TABLE IF NOT EXISTS active_notification_policy (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      source TEXT NOT NULL,
      hash TEXT NOT NULL,
      javascript TEXT NOT NULL,
      dependencies_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `);

  const listSinksStmt = sqlite.prepare(
    "SELECT name, kind, config, created_at AS createdAt, updated_at AS updatedAt FROM notification_sinks ORDER BY name ASC",
  );
  const listSinkNamesStmt = sqlite.prepare(
    "SELECT name FROM notification_sinks ORDER BY name ASC",
  );
  const readSinkStmt = sqlite.prepare(
    "SELECT name, kind, config, created_at AS createdAt, updated_at AS updatedAt FROM notification_sinks WHERE name = ?",
  );
  const upsertSinkStmt = sqlite.prepare(`
    INSERT INTO notification_sinks (name, kind, config, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (name) DO UPDATE SET
      kind = excluded.kind,
      config = excluded.config,
      updated_at = excluded.updated_at
    RETURNING name, kind, config, created_at AS createdAt, updated_at AS updatedAt
  `);
  const deleteSinkStmt = sqlite.prepare(
    "DELETE FROM notification_sinks WHERE name = ?",
  );
  const deletePendingOutboxForSinkStmt = sqlite.prepare(
    "DELETE FROM alert_notification_outbox WHERE sink_name = ? AND delivered_at IS NULL",
  );
  const deleteThreadsForSinkStmt = sqlite.prepare(
    "DELETE FROM notification_threads WHERE sink_name = ?",
  );

  const readThreadStmt = sqlite.prepare(`
    SELECT root_message_id AS rootMessageId, last_message_id AS lastMessageId, references_json AS referencesJson
    FROM notification_threads
    WHERE alert_key = ? AND subject_node_id = ? AND active_since = ? AND sink_name = ?
  `);
  const insertThreadStmt = sqlite.prepare(`
    INSERT INTO notification_threads (
      alert_key, subject_node_id, active_since, sink_name, root_message_id, last_message_id, references_json, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateThreadStmt = sqlite.prepare(`
    UPDATE notification_threads
    SET last_message_id = ?, references_json = ?, updated_at = ?
    WHERE alert_key = ? AND subject_node_id = ? AND active_since = ? AND sink_name = ?
  `);

  const readIncidentStmt = sqlite.prepare(`
    SELECT
      alert_key AS alertKey,
      subject_node_id AS subjectNodeId,
      active_since AS activeSince,
      last_active_severity AS lastActiveSeverity,
      peak_severity AS peakSeverity,
      closed_at AS closedAt,
      updated_at AS updatedAt
    FROM notification_incidents
    WHERE alert_key = ? AND subject_node_id = ? AND active_since = ?
  `);
  const closeOtherIncidentsStmt = sqlite.prepare(`
    UPDATE notification_incidents
    SET closed_at = ?, updated_at = ?
    WHERE alert_key = ? AND subject_node_id = ? AND active_since <> ? AND closed_at IS NULL
  `);
  const openIncidentStmt = sqlite.prepare(`
    INSERT INTO notification_incidents (
      alert_key, subject_node_id, active_since, last_active_severity, peak_severity, closed_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, NULL, ?)
    ON CONFLICT (alert_key, subject_node_id, active_since) DO UPDATE SET
      last_active_severity = excluded.last_active_severity,
      peak_severity = CASE
        WHEN notification_incidents.peak_severity = 'critical' OR excluded.peak_severity = 'critical'
          THEN 'critical'
        ELSE 'warning'
      END,
      closed_at = NULL,
      updated_at = excluded.updated_at
    RETURNING
      alert_key AS alertKey,
      subject_node_id AS subjectNodeId,
      active_since AS activeSince,
      last_active_severity AS lastActiveSeverity,
      peak_severity AS peakSeverity,
      closed_at AS closedAt,
      updated_at AS updatedAt
  `);
  const updateIncidentSeverityStmt = sqlite.prepare(`
    UPDATE notification_incidents
    SET
      last_active_severity = ?,
      peak_severity = CASE
        WHEN peak_severity = 'critical' OR ? = 'critical' THEN 'critical'
        ELSE 'warning'
      END,
      updated_at = ?
    WHERE alert_key = ? AND subject_node_id = ? AND active_since = ? AND closed_at IS NULL
    RETURNING
      alert_key AS alertKey,
      subject_node_id AS subjectNodeId,
      active_since AS activeSince,
      last_active_severity AS lastActiveSeverity,
      peak_severity AS peakSeverity,
      closed_at AS closedAt,
      updated_at AS updatedAt
  `);
  const closeIncidentStmt = sqlite.prepare(`
    UPDATE notification_incidents
    SET closed_at = ?, updated_at = ?
    WHERE alert_key = ? AND subject_node_id = ? AND active_since = ? AND closed_at IS NULL
    RETURNING
      alert_key AS alertKey,
      subject_node_id AS subjectNodeId,
      active_since AS activeSince,
      last_active_severity AS lastActiveSeverity,
      peak_severity AS peakSeverity,
      closed_at AS closedAt,
      updated_at AS updatedAt
  `);

  const enqueueOutboxStmt = sqlite.prepare(`
    INSERT INTO alert_notification_outbox (
      sink_name, transition_id, alert_key, subject_node_id, action, payload_json,
      message_id, thread_root_id, in_reply_to, thread_references,
      idempotency_key, attempts, next_attempt_at, last_error, created_at, delivered_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, NULL)
    ON CONFLICT (idempotency_key) DO NOTHING
  `);
  const readDueOutboxStmt = sqlite.prepare(`
    SELECT
      id,
      sink_name AS sinkName,
      transition_id AS transitionId,
      alert_key AS alertKey,
      subject_node_id AS subjectNodeId,
      action,
      payload_json AS payloadJson,
      message_id AS messageId,
      thread_root_id AS threadRootId,
      in_reply_to AS inReplyTo,
      thread_references AS threadReferences,
      idempotency_key AS idempotencyKey,
      attempts,
      next_attempt_at AS nextAttemptAt,
      last_error AS lastError,
      created_at AS createdAt,
      delivered_at AS deliveredAt
    FROM alert_notification_outbox
    WHERE delivered_at IS NULL AND next_attempt_at <= ?
    ORDER BY next_attempt_at ASC, id ASC
    LIMIT ?
  `);
  const readOutboxStatsStmt = sqlite.prepare(`
    SELECT
      count(*) AS pendingCount,
      min(created_at) AS oldestCreatedAt,
      min(next_attempt_at) AS oldestNextAttemptAt
    FROM alert_notification_outbox
    WHERE delivered_at IS NULL
  `);
  const markDeliveredStmt = sqlite.prepare(`
    UPDATE alert_notification_outbox
    SET delivered_at = ?, last_error = NULL
    WHERE id = ? AND delivered_at IS NULL
  `);
  const markFailedStmt = sqlite.prepare(`
    UPDATE alert_notification_outbox
    SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?
    WHERE id = ? AND delivered_at IS NULL
  `);

  const listAllRepeatsStmt = sqlite.prepare(`
    SELECT
      alert_key AS alertKey,
      subject_node_id AS subjectNodeId,
      active_since AS activeSince,
      sinks_json AS sinksJson,
      repeat_minutes AS repeatMinutes,
      next_repeat_at AS nextRepeatAt,
      repeat_seq AS repeatSeq,
      last_event_json AS lastEventJson,
      updated_at AS updatedAt
    FROM notification_repeats
  `);
  const readDueRepeatsStmt = sqlite.prepare(`
    SELECT
      alert_key AS alertKey,
      subject_node_id AS subjectNodeId,
      active_since AS activeSince,
      sinks_json AS sinksJson,
      repeat_minutes AS repeatMinutes,
      next_repeat_at AS nextRepeatAt,
      repeat_seq AS repeatSeq,
      last_event_json AS lastEventJson,
      updated_at AS updatedAt
    FROM notification_repeats
    WHERE next_repeat_at <= ?
    ORDER BY next_repeat_at ASC, alert_key ASC, subject_node_id ASC
  `);
  const upsertRepeatStmt = sqlite.prepare(`
    INSERT INTO notification_repeats (
      alert_key, subject_node_id, active_since, sinks_json, repeat_minutes, next_repeat_at, repeat_seq, last_event_json, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
    ON CONFLICT (alert_key, subject_node_id) DO UPDATE SET
      active_since = excluded.active_since,
      sinks_json = excluded.sinks_json,
      repeat_minutes = excluded.repeat_minutes,
      next_repeat_at = excluded.next_repeat_at,
      repeat_seq = CASE
        WHEN notification_repeats.active_since = excluded.active_since THEN notification_repeats.repeat_seq
        ELSE 0
      END,
      last_event_json = excluded.last_event_json,
      updated_at = excluded.updated_at
  `);
  const updateRepeatSinksStmt = sqlite.prepare(
    "UPDATE notification_repeats SET sinks_json = ? WHERE alert_key = ? AND subject_node_id = ?",
  );
  const advanceRepeatStmt = sqlite.prepare(`
    UPDATE notification_repeats
    SET repeat_seq = repeat_seq + 1, next_repeat_at = ?, updated_at = ?
    WHERE alert_key = ? AND subject_node_id = ?
  `);
  const clearRepeatStmt = sqlite.prepare(
    "DELETE FROM notification_repeats WHERE alert_key = ? AND subject_node_id = ?",
  );
  const clearAllRepeatsStmt = sqlite.prepare(
    "DELETE FROM notification_repeats",
  );

  const readPolicyStmt = sqlite.prepare(`
    SELECT
      source,
      hash,
      javascript,
      dependencies_json AS dependenciesJson,
      updated_at AS updatedAt
    FROM active_notification_policy
    WHERE id = 1
  `);
  const savePolicyStmt = sqlite.prepare(`
    INSERT INTO active_notification_policy (id, source, hash, javascript, dependencies_json, updated_at)
    VALUES (1, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      source = excluded.source,
      hash = excluded.hash,
      javascript = excluded.javascript,
      dependencies_json = excluded.dependencies_json,
      updated_at = excluded.updated_at
  `);
  const deletePolicyStmt = sqlite.prepare(
    "DELETE FROM active_notification_policy WHERE id = 1",
  );

  return {
    /** Lists all registered sinks as redacted summaries without credentials or URL secrets. */
    listNotificationSinks(): NotificationSinkSummary[] {
      return (listSinksStmt.all() as SinkRow[]).map((row) =>
        redactNotificationSink(rowToSink(row)),
      );
    },
    /** Lists registered sink names in lexicographic order for SDK generation and default routing. */
    listNotificationSinkNames(): NotificationSinkName[] {
      return (listSinkNamesStmt.all() as { name: NotificationSinkName }[]).map(
        (row) => row.name,
      );
    },
    /** Reads a single redacted sink summary without credentials. */
    readNotificationSinkSummary(
      name: string,
    ): NotificationSinkSummary | undefined {
      const row = readSinkStmt.get(name) as SinkRow | undefined;
      return row === undefined
        ? undefined
        : redactNotificationSink(rowToSink(row));
    },
    /**
     * Reads full sink configuration including credentials.
     * Callers must restrict usage strictly to center delivery adapters.
     */
    readNotificationSinkForDelivery(
      name: string,
    ): StoredNotificationSink | undefined {
      const row = readSinkStmt.get(name) as SinkRow | undefined;
      return row === undefined ? undefined : rowToSink(row);
    },
    upsertNotificationSink(
      name: NotificationSinkName,
      config: NotificationSinkConfig,
      now: number,
    ): NotificationSinkSummary {
      const row = upsertSinkStmt.get(
        name,
        config.kind,
        JSON.stringify(config),
        now,
        now,
      ) as SinkRow;
      return redactNotificationSink(rowToSink(row));
    },
    deleteNotificationSink(name: string): boolean {
      const deleted = deleteSinkStmt.run(name).changes > 0;
      if (!deleted) return false;
      deletePendingOutboxForSinkStmt.run(name);
      deleteThreadsForSinkStmt.run(name);
      for (const row of listAllRepeatsStmt.all() as RepeatRow[]) {
        const sinks = JSON.parse(row.sinksJson) as NotificationSinkName[];
        if (!sinks.includes(name as NotificationSinkName)) continue;
        const remaining = sinks.filter((entry) => entry !== name);
        if (remaining.length === 0) {
          clearRepeatStmt.run(row.alertKey, row.subjectNodeId);
        } else {
          updateRepeatSinksStmt.run(
            JSON.stringify(remaining),
            row.alertKey,
            row.subjectNodeId,
          );
        }
      }
      return true;
    },
    /** Allocates or extends RFC 5322 thread headers isolated per `(alertKey, subjectNodeId, activeSince, sinkName)`. */
    allocateNotificationMessageHeaders({
      alertKey,
      subjectNodeId = "",
      activeSince,
      sinkName,
      domainHint,
      now,
      advanceSmtpThread,
    }: {
      alertKey: string;
      subjectNodeId?: string | undefined;
      activeSince: number;
      sinkName: NotificationSinkName;
      domainHint?: string | undefined;
      now: number;
      advanceSmtpThread: boolean;
    }): {
      threadRootId: string;
      messageId?: string;
      inReplyTo?: string;
      references: string[];
    } {
      const existing = readThreadStmt.get(
        alertKey,
        subjectNodeId,
        activeSince,
        sinkName,
      ) as ThreadRow | undefined;
      if (existing === undefined) {
        const rootMessageId = createRfcMessageId(domainHint);
        if (!advanceSmtpThread) {
          insertThreadStmt.run(
            alertKey,
            subjectNodeId,
            activeSince,
            sinkName,
            rootMessageId,
            "",
            "[]",
            now,
            now,
          );
          return { threadRootId: rootMessageId, references: [] };
        }
        insertThreadStmt.run(
          alertKey,
          subjectNodeId,
          activeSince,
          sinkName,
          rootMessageId,
          rootMessageId,
          JSON.stringify([rootMessageId]),
          now,
          now,
        );
        return {
          threadRootId: rootMessageId,
          messageId: rootMessageId,
          references: [],
        };
      }
      if (!advanceSmtpThread) {
        return { threadRootId: existing.rootMessageId, references: [] };
      }
      if (existing.lastMessageId === "") {
        const messageId = existing.rootMessageId;
        updateThreadStmt.run(
          messageId,
          JSON.stringify([messageId]),
          now,
          alertKey,
          subjectNodeId,
          activeSince,
          sinkName,
        );
        return {
          threadRootId: existing.rootMessageId,
          messageId,
          references: [],
        };
      }
      const previousRefs = JSON.parse(existing.referencesJson) as string[];
      const messageId = createRfcMessageId(domainHint);
      const nextRefs = capThreadReferences([...previousRefs, messageId]);
      updateThreadStmt.run(
        messageId,
        JSON.stringify(nextRefs),
        now,
        alertKey,
        subjectNodeId,
        activeSince,
        sinkName,
      );
      return {
        threadRootId: existing.rootMessageId,
        messageId,
        inReplyTo: existing.lastMessageId,
        references: previousRefs,
      };
    },
    readNotificationIncident(
      alertKey: string,
      subjectNodeId: string | undefined,
      activeSince: number,
    ): NotificationIncidentRecord | undefined {
      const row = readIncidentStmt.get(
        alertKey,
        subjectNodeId ?? "",
        activeSince,
      ) as IncidentRow | undefined;
      return row === undefined ? undefined : rowToIncident(row);
    },
    openNotificationIncident(input: {
      alertKey: string;
      subjectNodeId?: string | undefined;
      activeSince: number;
      severity: AlertSeverity;
      updatedAt: number;
    }): NotificationIncidentRecord {
      const subjectKey = input.subjectNodeId ?? "";
      closeOtherIncidentsStmt.run(
        input.updatedAt,
        input.updatedAt,
        input.alertKey,
        subjectKey,
        input.activeSince,
      );
      const row = openIncidentStmt.get(
        input.alertKey,
        subjectKey,
        input.activeSince,
        input.severity,
        input.severity,
        input.updatedAt,
      ) as IncidentRow;
      return rowToIncident(row);
    },
    updateNotificationIncidentSeverity(input: {
      alertKey: string;
      subjectNodeId?: string | undefined;
      activeSince: number;
      severity: AlertSeverity;
      updatedAt: number;
    }): NotificationIncidentRecord | undefined {
      const row = updateIncidentSeverityStmt.get(
        input.severity,
        input.severity,
        input.updatedAt,
        input.alertKey,
        input.subjectNodeId ?? "",
        input.activeSince,
      ) as IncidentRow | undefined;
      return row === undefined ? undefined : rowToIncident(row);
    },
    closeNotificationIncident(input: {
      alertKey: string;
      subjectNodeId?: string | undefined;
      activeSince: number;
      closedAt: number;
    }): NotificationIncidentRecord | undefined {
      const row = closeIncidentStmt.get(
        input.closedAt,
        input.closedAt,
        input.alertKey,
        input.subjectNodeId ?? "",
        input.activeSince,
      ) as IncidentRow | undefined;
      return row === undefined ? undefined : rowToIncident(row);
    },
    enqueueNotificationOutbox(input: {
      sinkName: NotificationSinkName;
      transitionId: string;
      alertKey: string;
      subjectNodeId?: string | undefined;
      action: NotificationAction;
      payloadJson: string;
      messageId?: string | undefined;
      threadRootId?: string | undefined;
      inReplyTo?: string | undefined;
      threadReferences?: readonly string[] | undefined;
      idempotencyKey: string;
      nextAttemptAt: number;
      createdAt: number;
    }): { inserted: boolean; id?: number } {
      const result = enqueueOutboxStmt.run(
        input.sinkName,
        input.transitionId,
        input.alertKey,
        input.subjectNodeId ?? "",
        input.action,
        input.payloadJson,
        input.messageId ?? null,
        input.threadRootId ?? null,
        input.inReplyTo ?? null,
        input.threadReferences === undefined
          ? null
          : JSON.stringify(input.threadReferences),
        input.idempotencyKey,
        input.nextAttemptAt,
        input.createdAt,
      );
      if (result.changes === 0) return { inserted: false };
      return { inserted: true, id: Number(result.lastInsertRowid) };
    },
    readDueNotificationOutbox(
      now: number,
      limit = 50,
    ): NotificationOutboxEntry[] {
      return (readDueOutboxStmt.all(now, limit) as OutboxRow[]).map(
        rowToOutbox,
      );
    },
    readNotificationOutboxStats(): {
      pendingCount: number;
      oldestCreatedAt?: number;
      oldestNextAttemptAt?: number;
    } {
      const row = readOutboxStatsStmt.get() as {
        pendingCount: number;
        oldestCreatedAt: number | null;
        oldestNextAttemptAt: number | null;
      };
      return {
        pendingCount: row.pendingCount,
        ...(row.oldestCreatedAt === null
          ? {}
          : { oldestCreatedAt: row.oldestCreatedAt }),
        ...(row.oldestNextAttemptAt === null
          ? {}
          : { oldestNextAttemptAt: row.oldestNextAttemptAt }),
      };
    },
    markNotificationOutboxDelivered(id: number, deliveredAt: number): boolean {
      return markDeliveredStmt.run(deliveredAt, id).changes > 0;
    },
    markNotificationOutboxFailed(
      id: number,
      error: string,
      nextAttemptAt: number,
    ): boolean {
      return markFailedStmt.run(nextAttemptAt, error, id).changes > 0;
    },
    upsertNotificationRepeat(input: {
      alertKey: string;
      subjectNodeId?: string | undefined;
      activeSince: number;
      sinks: readonly NotificationSinkName[];
      repeatMinutes: number;
      nextRepeatAt: number;
      lastEventJson: string;
      updatedAt: number;
    }): void {
      upsertRepeatStmt.run(
        input.alertKey,
        input.subjectNodeId ?? "",
        input.activeSince,
        JSON.stringify(input.sinks),
        input.repeatMinutes,
        input.nextRepeatAt,
        input.lastEventJson,
        input.updatedAt,
      );
    },
    readDueNotificationRepeats(now: number): NotificationRepeatRecord[] {
      return (readDueRepeatsStmt.all(now) as RepeatRow[]).map(rowToRepeat);
    },
    advanceNotificationRepeat(
      alertKey: string,
      subjectNodeId = "",
      nextRepeatAt: number,
      updatedAt: number,
    ): boolean {
      return (
        advanceRepeatStmt.run(nextRepeatAt, updatedAt, alertKey, subjectNodeId)
          .changes > 0
      );
    },
    clearNotificationRepeat(alertKey: string, subjectNodeId = ""): void {
      clearRepeatStmt.run(alertKey, subjectNodeId);
    },
    readNotificationPolicy(): NotificationPolicyActivation | undefined {
      const row = readPolicyStmt.get() as PolicyRow | undefined;
      if (row === undefined) return undefined;
      return {
        path: notificationPolicyPath,
        source: row.source,
        hash: row.hash,
        javascript: row.javascript,
        dependencies: JSON.parse(row.dependenciesJson) as RuleDependencies,
        updatedAt: row.updatedAt,
      };
    },
    setNotificationPolicy(
      entry:
        | Omit<NotificationPolicyActivation, "path" | "updatedAt">
        | undefined,
      updatedAt: number,
    ): void {
      if (entry === undefined) {
        deletePolicyStmt.run();
        clearAllRepeatsStmt.run();
        return;
      }
      savePolicyStmt.run(
        entry.source,
        entry.hash,
        entry.javascript,
        JSON.stringify(entry.dependencies),
        updatedAt,
      );
    },
  };
}

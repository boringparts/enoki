import type { DatabaseSync } from "node:sqlite";

import {
  alertIdFromKey,
  type ActiveAlert,
  type AlertKind,
  type AlertRuntime,
  type AlertScope,
  type AlertSeverity,
  type AlertState,
  type AlertTransitionCause,
  type AlertTransitionEvent,
  type AlertVerdict,
  type ProgrammaticReading,
  type TimelineCursor,
  type TimelineEventEntry,
} from "@enoki/core";

import { collectTimelineSlice } from "./timeline-cursor.ts";

export type AlertSignal = {
  nodeId: string;
  kind: "attr" | "metric" | "health" | "probe" | "*";
  key: string;
};

export type StoredAlertRuntimeRecord = {
  alertKey: string;
  subjectNodeId: string;
  alertId: string;
  alertKind: AlertKind;
  scope: AlertScope;
  title: string;
  description?: string;
  revisionId: number;
  activatedAt?: number;
  runtime: AlertRuntime;
  updatedAt: number;
};

export type WriteAlertRuntimeInput = {
  alertKey: string;
  subjectNodeId?: string;
  alertId?: string;
  alertKind: AlertKind;
  scope: AlertScope;
  title: string;
  description?: string;
  revisionId: number;
  runtime: AlertRuntime;
  updatedAt?: number;
};

export type RecordAlertTransitionInput = {
  observedAt: number;
  alertKey: string;
  alertId?: string;
  alertKind: AlertKind;
  scope: AlertScope;
  title: string;
  subjectNodeId?: string;
  previousRevisionId: number;
  revisionId: number;
  fromState: AlertState;
  toState: AlertState;
  cause: AlertTransitionCause;
  reading?: ProgrammaticReading;
  activeSince?: number;
  suppressedReason?: string;
};

type AlertRuntimeRow = {
  alertKey: string;
  subjectNodeId: string;
  alertId: string;
  alertKind: AlertKind;
  scope: AlertScope;
  title: string;
  description: string | null;
  revisionId: number;
  activatedAt: number | null;
  confirmedState: AlertState | null;
  confirmedReadingJson: string | null;
  confirmedAt: number | null;
  latestState: AlertState | "failed";
  latestReadingJson: string | null;
  latestErrorCode: string | null;
  latestError: string | null;
  pendingState: AlertState | null;
  pendingCount: number;
  activeSince: number | null;
  lastObservationAt: number | null;
  inputStateJson: string | null;
  lastEvaluatedAt: number;
  updatedAt: number;
};

type AlertTransitionRow = {
  id: number;
  observedAt: number;
  alertKey: string;
  alertId: string;
  alertKind: AlertKind;
  scope: AlertScope;
  title: string;
  subjectNodeId: string;
  previousRevisionId: number;
  revisionId: number;
  fromState: AlertState;
  toState: AlertState;
  cause: AlertTransitionCause;
  readingJson: string | null;
  activeSince: number | null;
  suppressedReason: string | null;
};

function parseReading(json: string | null): ProgrammaticReading | undefined {
  return json === null ? undefined : (JSON.parse(json) as ProgrammaticReading);
}

function serializeReading(verdict: AlertVerdict): string | null {
  return (verdict.state === "warning" || verdict.state === "critical") &&
    verdict.reading !== undefined
    ? JSON.stringify(verdict.reading)
    : null;
}

function buildVerdict(
  state: AlertState,
  readingJson: string | null,
): AlertVerdict {
  if (state === "warning" || state === "critical") {
    const reading = parseReading(readingJson);
    return reading === undefined ? { state } : { state, reading };
  }
  return { state };
}

function rowToRuntime(row: AlertRuntimeRow): AlertRuntime {
  const confirmed =
    row.confirmedState !== null && row.confirmedAt !== null
      ? {
          revisionId: row.revisionId,
          verdict: buildVerdict(row.confirmedState, row.confirmedReadingJson),
          confirmedAt: row.confirmedAt,
        }
      : undefined;
  const latest: AlertRuntime["latest"] =
    row.latestState === "failed"
      ? {
          state: "failed",
          errorCode: row.latestErrorCode ?? "rule_failed",
          error: row.latestError ?? "Alert evaluation failed.",
        }
      : buildVerdict(row.latestState, row.latestReadingJson);
  return {
    ...(confirmed === undefined ? {} : { confirmed }),
    latest,
    ...(row.pendingState === null ? {} : { pendingState: row.pendingState }),
    pendingCount: row.pendingCount,
    ...(row.activeSince === null ? {} : { activeSince: row.activeSince }),
    ...(row.lastObservationAt === null
      ? {}
      : { lastObservationAt: row.lastObservationAt }),
    ...(row.inputStateJson === null
      ? {}
      : (JSON.parse(row.inputStateJson) as Pick<
          AlertRuntime,
          "inputProgress" | "inputsStale"
        >)),
    lastEvaluatedAt: row.lastEvaluatedAt,
  };
}

function rowToRecord(row: AlertRuntimeRow): StoredAlertRuntimeRecord {
  return {
    alertKey: row.alertKey,
    subjectNodeId: row.subjectNodeId,
    alertId: row.alertId,
    alertKind: row.alertKind,
    scope: row.scope,
    title: row.title,
    ...(row.description === null ? {} : { description: row.description }),
    revisionId: row.revisionId,
    ...(row.activatedAt === null ? {} : { activatedAt: row.activatedAt }),
    runtime: rowToRuntime(row),
    updatedAt: row.updatedAt,
  };
}

function rowToTransitionEvent(row: AlertTransitionRow): AlertTransitionEvent {
  const reading = parseReading(row.readingJson);
  return {
    kind: "transitionEvent",
    eventId: `alert-transition-${row.id}`,
    observedAt: row.observedAt,
    alertKey: row.alertKey,
    alertId: row.alertId,
    alertKind: row.alertKind,
    scope: row.scope,
    title: row.title,
    ...(row.subjectNodeId === "" ? {} : { subjectNodeId: row.subjectNodeId }),
    previousRevisionId: row.previousRevisionId,
    revisionId: row.revisionId,
    fromState: row.fromState,
    toState: row.toState,
    cause: row.cause,
    ...(reading === undefined ? {} : { reading }),
    ...(row.activeSince === null ? {} : { activeSince: row.activeSince }),
    ...(row.suppressedReason === null
      ? {}
      : { suppressedReason: row.suppressedReason }),
  };
}

function parseTransitionId(idOrEventId: number | string): number | undefined {
  if (typeof idOrEventId === "number") {
    return Number.isSafeInteger(idOrEventId) && idOrEventId > 0
      ? idOrEventId
      : undefined;
  }
  const match = /^alert-transition-([1-9]\d*)$/u.exec(idOrEventId);
  if (match === null) return undefined;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

const runtimeColumns = `
  a.alert_key AS alertKey,
  a.subject_node_id AS subjectNodeId,
  a.alert_id AS alertId,
  a.alert_kind AS alertKind,
  a.scope AS scope,
  a.title AS title,
  a.description AS description,
  a.revision_id AS revisionId,
  r.activated_at AS activatedAt,
  a.confirmed_state AS confirmedState,
  a.confirmed_reading_json AS confirmedReadingJson,
  a.confirmed_at AS confirmedAt,
  a.latest_state AS latestState,
  a.latest_reading_json AS latestReadingJson,
  a.latest_error_code AS latestErrorCode,
  a.latest_error AS latestError,
  a.pending_state AS pendingState,
  a.pending_count AS pendingCount,
  a.active_since AS activeSince,
  a.last_observation_at AS lastObservationAt,
  a.input_state_json AS inputStateJson,
  a.last_evaluated_at AS lastEvaluatedAt,
  a.updated_at AS updatedAt
`;

const transitionColumns = `
  id,
  observed_at AS observedAt,
  alert_key AS alertKey,
  alert_id AS alertId,
  alert_kind AS alertKind,
  scope,
  title,
  subject_node_id AS subjectNodeId,
  previous_revision_id AS previousRevisionId,
  revision_id AS revisionId,
  from_state AS fromState,
  to_state AS toState,
  cause,
  reading_json AS readingJson,
  active_since AS activeSince,
  suppressed_reason AS suppressedReason
`;

/** SQLite persistence for alert debounce runtimes, dependency reverse indexes, and transition timeline events. */
export function createAlertStore(sqlite: DatabaseSync) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS alert_dependencies (
      node_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      alert_path TEXT NOT NULL,
      PRIMARY KEY (node_id, kind, key, alert_path)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS alert_dependencies_by_path
      ON alert_dependencies(alert_path);
    CREATE INDEX IF NOT EXISTS alert_dependencies_by_signal
      ON alert_dependencies(kind, key, node_id);

    CREATE TABLE IF NOT EXISTS alert_runtime (
      alert_key TEXT NOT NULL,
      subject_node_id TEXT NOT NULL,
      alert_id TEXT NOT NULL,
      alert_kind TEXT NOT NULL CHECK (alert_kind IN ('custom', 'builtin')),
      scope TEXT NOT NULL CHECK (scope IN ('node', 'global')),
      title TEXT NOT NULL,
      description TEXT,
      revision_id INTEGER NOT NULL,
      confirmed_state TEXT CHECK (confirmed_state IN ('not_applicable', 'ok', 'warning', 'critical', 'unknown')),
      confirmed_reading_json TEXT,
      confirmed_at INTEGER,
      latest_state TEXT NOT NULL CHECK (latest_state IN ('not_applicable', 'ok', 'warning', 'critical', 'unknown', 'failed')),
      latest_reading_json TEXT,
      latest_error_code TEXT,
      latest_error TEXT,
      pending_state TEXT CHECK (pending_state IN ('not_applicable', 'ok', 'warning', 'critical', 'unknown')),
      pending_count INTEGER NOT NULL DEFAULT 0,
      active_since INTEGER,
      last_observation_at INTEGER,
      input_state_json TEXT,
      last_evaluated_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (alert_key, subject_node_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS alert_runtime_by_active
      ON alert_runtime(confirmed_state, subject_node_id)
      WHERE confirmed_state IN ('warning', 'critical');

    CREATE TABLE IF NOT EXISTS alert_transitions (
      id INTEGER PRIMARY KEY,
      observed_at INTEGER NOT NULL,
      alert_key TEXT NOT NULL,
      alert_id TEXT NOT NULL,
      alert_kind TEXT NOT NULL CHECK (alert_kind IN ('custom', 'builtin')),
      scope TEXT NOT NULL CHECK (scope IN ('node', 'global')),
      title TEXT NOT NULL,
      subject_node_id TEXT NOT NULL,
      previous_revision_id INTEGER NOT NULL,
      revision_id INTEGER NOT NULL,
      from_state TEXT NOT NULL CHECK (from_state IN ('not_applicable', 'ok', 'warning', 'critical', 'unknown')),
      to_state TEXT NOT NULL CHECK (to_state IN ('not_applicable', 'ok', 'warning', 'critical', 'unknown')),
      cause TEXT NOT NULL CHECK (cause IN ('realityChange', 'standardChange', 'both')),
      reading_json TEXT,
      active_since INTEGER,
      suppressed_reason TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS alert_transitions_by_time
      ON alert_transitions(observed_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS alert_transitions_by_alert_time
      ON alert_transitions(alert_id, observed_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS alert_transitions_by_key_time
      ON alert_transitions(alert_key, observed_at DESC, id DESC);
  `);

  const storedRuntimeColumns = sqlite
    .prepare("PRAGMA table_info(alert_runtime)")
    .all();
  if (
    !storedRuntimeColumns.some((column) => column.name === "input_state_json")
  ) {
    sqlite.exec("ALTER TABLE alert_runtime ADD COLUMN input_state_json TEXT");
  }

  const clearDeps = sqlite.prepare(
    "DELETE FROM alert_dependencies WHERE alert_path = ?",
  );
  const addDep = sqlite.prepare(
    "INSERT OR IGNORE INTO alert_dependencies(node_id, kind, key, alert_path) VALUES (?, ?, ?, ?)",
  );
  const findDepsForSignal = sqlite.prepare(`
    SELECT DISTINCT alert_path AS alertPath
    FROM alert_dependencies
    WHERE (node_id = ? OR node_id = '*')
      AND (kind = ? OR kind = '*')
      AND (key = ? OR key = '*')
  `);
  const readDepsForPath = sqlite.prepare(
    "SELECT node_id AS nodeId, kind, key FROM alert_dependencies WHERE alert_path = ? ORDER BY node_id, kind, key",
  );

  const readRuntimeStmt = sqlite.prepare(`
    SELECT ${runtimeColumns}
    FROM alert_runtime a
    LEFT JOIN rule_revisions r ON r.revision_id = a.revision_id AND a.revision_id > 0
    WHERE a.alert_key = ? AND a.subject_node_id = ?
  `);
  const listRuntimesStmt = sqlite.prepare(`
    SELECT ${runtimeColumns}
    FROM alert_runtime a
    LEFT JOIN rule_revisions r ON r.revision_id = a.revision_id AND a.revision_id > 0
    WHERE (? IS NULL OR a.alert_key = ?)
    ORDER BY a.alert_key, a.subject_node_id
  `);
  const readActiveStmt = sqlite.prepare(`
    SELECT ${runtimeColumns}
    FROM alert_runtime a
    LEFT JOIN rule_revisions r ON r.revision_id = a.revision_id AND a.revision_id > 0
    WHERE a.confirmed_state IN ('warning', 'critical')
      AND (? IS NULL OR a.confirmed_state = ?)
      AND (? IS NULL OR a.subject_node_id = ?)
    ORDER BY
      CASE a.confirmed_state WHEN 'critical' THEN 0 ELSE 1 END,
      coalesce(a.active_since, a.last_evaluated_at) DESC,
      a.alert_id ASC,
      a.subject_node_id ASC
  `);
  const upsertRuntimeStmt = sqlite.prepare(`
    INSERT INTO alert_runtime(
      alert_key,
      subject_node_id,
      alert_id,
      alert_kind,
      scope,
      title,
      description,
      revision_id,
      confirmed_state,
      confirmed_reading_json,
      confirmed_at,
      latest_state,
      latest_reading_json,
      latest_error_code,
      latest_error,
      pending_state,
      pending_count,
      active_since,
      last_observation_at,
      input_state_json,
      last_evaluated_at,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(alert_key, subject_node_id) DO UPDATE SET
      alert_id = excluded.alert_id,
      alert_kind = excluded.alert_kind,
      scope = excluded.scope,
      title = excluded.title,
      description = excluded.description,
      revision_id = excluded.revision_id,
      confirmed_state = excluded.confirmed_state,
      confirmed_reading_json = excluded.confirmed_reading_json,
      confirmed_at = excluded.confirmed_at,
      latest_state = excluded.latest_state,
      latest_reading_json = excluded.latest_reading_json,
      latest_error_code = excluded.latest_error_code,
      latest_error = excluded.latest_error,
      pending_state = excluded.pending_state,
      pending_count = excluded.pending_count,
      active_since = excluded.active_since,
      last_observation_at = excluded.last_observation_at,
      input_state_json = excluded.input_state_json,
      last_evaluated_at = excluded.last_evaluated_at,
      updated_at = excluded.updated_at
  `);
  const deleteRuntimeOneStmt = sqlite.prepare(
    "DELETE FROM alert_runtime WHERE alert_key = ? AND subject_node_id = ?",
  );
  const deleteRuntimeKeyStmt = sqlite.prepare(
    "DELETE FROM alert_runtime WHERE alert_key = ?",
  );
  const deleteRuntimeSubjectStmt = sqlite.prepare(
    "DELETE FROM alert_runtime WHERE subject_node_id = ?",
  );

  const insertTransitionStmt = sqlite.prepare(`
    INSERT INTO alert_transitions(
      observed_at,
      alert_key,
      alert_id,
      alert_kind,
      scope,
      title,
      subject_node_id,
      previous_revision_id,
      revision_id,
      from_state,
      to_state,
      cause,
      reading_json,
      active_since,
      suppressed_reason
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING ${transitionColumns}
  `);
  const updateSuppressedReasonStmt = sqlite.prepare(
    "UPDATE alert_transitions SET suppressed_reason = ? WHERE id = ?",
  );
  const readTransitionsStmt = sqlite.prepare(`
    SELECT ${transitionColumns}
    FROM alert_transitions
    WHERE alert_key = ? AND observed_at <= ?
    ORDER BY observed_at DESC, id DESC
    LIMIT ?
  `);
  const readTransitionsForInstanceStmt = sqlite.prepare(`
    SELECT ${transitionColumns}
    FROM alert_transitions
    WHERE alert_key = ?
      AND subject_node_id = ?
      AND observed_at >= ?
      AND observed_at <= ?
    ORDER BY observed_at ASC, id ASC
  `);
  const readLatestTransitionBeforeStmt = sqlite.prepare(`
    SELECT ${transitionColumns}
    FROM alert_transitions
    WHERE alert_key = ?
      AND subject_node_id = ?
      AND observed_at < ?
    ORDER BY observed_at DESC, id DESC
    LIMIT 1
  `);
  const transitionTimelineStmt = sqlite.prepare(`
    SELECT ${transitionColumns}
    FROM alert_transitions
    WHERE observed_at >= ?
      AND observed_at <= ?
      AND (? IS NULL OR alert_id = ? OR alert_key = ?)
    ORDER BY observed_at DESC, id DESC
  `);
  const transitionByIdStmt = sqlite.prepare(`
    SELECT ${transitionColumns}
    FROM alert_transitions
    WHERE id = ? AND observed_at <= ?
  `);

  return {
    setAlertDependencies(
      alertPath: string,
      signals: readonly AlertSignal[],
    ): void {
      clearDeps.run(alertPath);
      for (const signal of signals) {
        addDep.run(signal.nodeId, signal.kind, signal.key, alertPath);
      }
    },
    removeAlertDependencies(alertPath: string): void {
      clearDeps.run(alertPath);
    },
    alertDependencies(alertPath: string): AlertSignal[] {
      return readDepsForPath.all(alertPath) as AlertSignal[];
    },
    alertsForSignals(signals: readonly AlertSignal[]): Set<string> {
      const matched = new Set<string>();
      for (const signal of signals) {
        for (const row of findDepsForSignal.all(
          signal.nodeId,
          signal.kind,
          signal.key,
        ) as { alertPath: string }[]) {
          matched.add(row.alertPath);
        }
      }
      return matched;
    },
    readAlertRuntime(
      alertKey: string,
      subjectNodeId = "",
    ): AlertRuntime | undefined {
      const row = readRuntimeStmt.get(alertKey, subjectNodeId) as
        | AlertRuntimeRow
        | undefined;
      return row === undefined ? undefined : rowToRuntime(row);
    },
    readAlertRuntimeRecord(
      alertKey: string,
      subjectNodeId = "",
    ): StoredAlertRuntimeRecord | undefined {
      const row = readRuntimeStmt.get(alertKey, subjectNodeId) as
        | AlertRuntimeRow
        | undefined;
      return row === undefined ? undefined : rowToRecord(row);
    },
    listAlertRuntimes(alertKey?: string): StoredAlertRuntimeRecord[] {
      return (
        listRuntimesStmt.all(
          alertKey ?? null,
          alertKey ?? null,
        ) as AlertRuntimeRow[]
      ).map(rowToRecord);
    },
    writeAlertRuntime(input: WriteAlertRuntimeInput): void {
      const { runtime } = input;
      const confirmed = runtime.confirmed;
      const latest = runtime.latest;
      upsertRuntimeStmt.run(
        input.alertKey,
        input.subjectNodeId ?? "",
        input.alertId ?? alertIdFromKey(input.alertKey),
        input.alertKind,
        input.scope,
        input.title,
        input.description ?? null,
        input.revisionId,
        confirmed?.verdict.state ?? null,
        confirmed === undefined ? null : serializeReading(confirmed.verdict),
        confirmed?.confirmedAt ?? null,
        latest.state,
        latest.state === "failed" ? null : serializeReading(latest),
        latest.state === "failed" ? latest.errorCode : null,
        latest.state === "failed" ? latest.error : null,
        runtime.pendingState ?? null,
        runtime.pendingCount,
        runtime.activeSince ?? null,
        runtime.lastObservationAt ?? null,
        runtime.inputProgress === undefined && runtime.inputsStale === undefined
          ? null
          : JSON.stringify({
              inputProgress: runtime.inputProgress,
              inputsStale: runtime.inputsStale,
            }),
        runtime.lastEvaluatedAt,
        input.updatedAt ?? runtime.lastEvaluatedAt,
      );
    },
    removeAlertRuntime(alertKey: string, subjectNodeId = ""): void {
      deleteRuntimeOneStmt.run(alertKey, subjectNodeId);
    },
    removeAlertRuntimesForKey(alertKey: string): void {
      deleteRuntimeKeyStmt.run(alertKey);
    },
    removeAlertRuntimesForSubject(subjectNodeId: string): void {
      deleteRuntimeSubjectStmt.run(subjectNodeId);
    },
    readActiveAlerts(options?: {
      severity?: AlertSeverity | undefined;
      nodeId?: string | undefined;
    }): ActiveAlert[] {
      const rows = readActiveStmt.all(
        options?.severity ?? null,
        options?.severity ?? null,
        options?.nodeId ?? null,
        options?.nodeId ?? null,
      ) as AlertRuntimeRow[];
      return rows.flatMap((row): ActiveAlert[] => {
        if (
          row.confirmedState !== "warning" &&
          row.confirmedState !== "critical"
        ) {
          return [];
        }
        const reading = parseReading(row.confirmedReadingJson);
        return [
          {
            alertKey: row.alertKey,
            alertId: row.alertId,
            kind: row.alertKind,
            scope: row.scope,
            title: row.title,
            ...(row.description === null
              ? {}
              : { description: row.description }),
            revisionId: row.revisionId,
            ...(row.activatedAt === null
              ? {}
              : { activatedAt: row.activatedAt }),
            severity: row.confirmedState,
            ...(row.subjectNodeId === ""
              ? {}
              : { subjectNodeId: row.subjectNodeId }),
            ...(reading === undefined ? {} : { reading }),
            activeSince:
              row.activeSince ?? row.confirmedAt ?? row.lastEvaluatedAt,
            lastEvaluatedAt: row.lastEvaluatedAt,
          },
        ];
      });
    },
    recordAlertTransition(
      input: RecordAlertTransitionInput,
    ): AlertTransitionEvent {
      const row = insertTransitionStmt.get(
        input.observedAt,
        input.alertKey,
        input.alertId ?? alertIdFromKey(input.alertKey),
        input.alertKind,
        input.scope,
        input.title,
        input.subjectNodeId ?? "",
        input.previousRevisionId,
        input.revisionId,
        input.fromState,
        input.toState,
        input.cause,
        input.reading === undefined ? null : JSON.stringify(input.reading),
        input.activeSince ?? null,
        input.suppressedReason ?? null,
      ) as AlertTransitionRow;
      return rowToTransitionEvent(row);
    },
    /** Persists a suppression explanation recorded by `notifications.ts` for timeline inspection. */
    updateAlertTransitionSuppressedReason(
      idOrEventId: number | string,
      reason: string | null,
    ): boolean {
      const id = parseTransitionId(idOrEventId);
      if (id === undefined) return false;
      return updateSuppressedReasonStmt.run(reason, id).changes > 0;
    },
    readAlertTransitions(
      alertKey: string,
      at: number,
      limit = 50,
    ): AlertTransitionEvent[] {
      return (
        readTransitionsStmt.all(alertKey, at, limit) as AlertTransitionRow[]
      ).map(rowToTransitionEvent);
    },
    readAlertTransitionsForInstance(
      alertKey: string,
      subjectNodeId: string,
      fromAt: number,
      toAt: number,
    ): AlertTransitionEvent[] {
      return (
        readTransitionsForInstanceStmt.all(
          alertKey,
          subjectNodeId,
          fromAt,
          toAt,
        ) as AlertTransitionRow[]
      ).map(rowToTransitionEvent);
    },
    readLatestAlertTransitionBefore(
      alertKey: string,
      subjectNodeId: string,
      beforeAt: number,
    ): AlertTransitionEvent | undefined {
      const row = readLatestTransitionBeforeStmt.get(
        alertKey,
        subjectNodeId,
        beforeAt,
      ) as AlertTransitionRow | undefined;
      return row === undefined ? undefined : rowToTransitionEvent(row);
    },
    readTransitionTimelineEntries(
      from: number,
      at: number,
      limit: number,
      options?: {
        cursor?: TimelineCursor | undefined;
        nodeId?: string | undefined;
        alertId?: string | undefined;
        resolveNodeId?: ((id: string) => string) | undefined;
      },
    ): Extract<TimelineEventEntry, { kind: "transitionEvent" }>[] {
      const upperAt =
        options?.cursor === undefined
          ? at
          : Math.min(at, options.cursor.observedAt);
      if (upperAt < from) return [];
      const rows = transitionTimelineStmt.iterate(
        from,
        upperAt,
        options?.alertId ?? null,
        options?.alertId ?? null,
        options?.alertId ?? null,
      ) as Iterable<AlertTransitionRow>;
      return collectTimelineSlice(
        rows,
        (row) => {
          const event = rowToTransitionEvent(row);
          if (options?.nodeId !== undefined) {
            if (event.subjectNodeId === undefined) return undefined;
            const resolved = options.resolveNodeId
              ? options.resolveNodeId(event.subjectNodeId)
              : event.subjectNodeId;
            if (resolved !== options.nodeId) return undefined;
          }
          return { ...event, eventRef: event.eventId };
        },
        limit,
        options?.cursor,
      );
    },
    readTransitionTimelineEvent(
      id: number,
      at: number,
    ): TimelineEventEntry | undefined {
      const row = transitionByIdStmt.get(id, at) as
        | AlertTransitionRow
        | undefined;
      if (row === undefined) return undefined;
      const event = rowToTransitionEvent(row);
      return { ...event, eventRef: event.eventId };
    },
  };
}

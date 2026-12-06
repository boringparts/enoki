import type { DatabaseSync } from "node:sqlite";

import {
  calculateCheckAvailability,
  decodeCheckEvaluationId,
  encodeCheckEvaluationCursor,
  encodeCheckEvaluationId,
  recentCheckEvaluationLimit,
  type CheckCounts,
  type CheckEvaluationGap,
  type CheckEvaluationsResponse,
  type CheckState,
  type CheckUptimeGap,
  type CheckUptimeStatus,
  type CheckUptimeSummary,
  type CheckVerdict,
  type DecodedCheckEvaluationKey,
  type LastConfirmedVerdict,
  type RecentCheckEvaluations,
  type RecordedCheckEvaluation,
  type TimelineCursor,
  type TimelineEventEntry,
  type TransitionEvent,
} from "@enoki/core";

import { collectTimelineSlice } from "./timeline-cursor.ts";
const hourMs = 3_600_000;
const dayMs = 86_400_000;
export const checkRawRetentionMs = 365 * dayMs;
export const checkHourRetentionMs = 365 * dayMs;

/** Returns the earliest observation timestamp still within the 365-day raw evaluation retention window. */
export function checkRawRetainedFrom(now: number): number {
  return now <= Number.MIN_SAFE_INTEGER + checkRawRetentionMs
    ? Number.MIN_SAFE_INTEGER
    : now - checkRawRetentionMs;
}

function firstRetainedHour(now: number): number {
  return now <= Number.MIN_SAFE_INTEGER + checkHourRetentionMs
    ? Number.MIN_SAFE_INTEGER
    : Math.ceil((now - checkHourRetentionMs) / hourMs) * hourMs;
}

export type CheckSignal = {
  nodeId: string;
  kind: "attr" | "metric" | "health";
  key: string;
};

export type CheckRuntime = {
  stable?: { revisionId: number; verdict: CheckVerdict; confirmedAt?: number };
  latest: CheckVerdict | { state: "failed"; detail: string };
  needsRefresh?: true;
  pendingCount: number;
  lastObservationAt?: number;
  targetId?: string;
  incidentOpen: boolean;
};

export type CheckEvaluation = {
  path: string;
  trigger: string;
  observedAt: number;
  revisionId: number;
  outcome: RecordedCheckEvaluation["outcome"];
  signals: CheckSignal[];
};

export type Notification = {
  type: "alert" | "recovery";
  event: TransitionEvent;
};

/** On-disk events and queued webhook payloads may predate the public attribution field. */
function storedTransition(
  event: TransitionEvent & { cause?: TransitionEvent["transitionCause"] },
): TransitionEvent {
  const { cause, ...current } = event;
  return cause === undefined
    ? current
    : { ...current, transitionCause: current.transitionCause ?? cause };
}

type EvaluationRow = {
  path: string;
  trigger: string;
  observedAt: number;
  revisionId: number;
  state: CheckState | "failed";
  detail: string;
  signals: string;
  lastConfirmedState: CheckState | null;
  lastConfirmedDetail: string | null;
  lastConfirmedAt: number | null;
};

function decodeOutcome(
  state: EvaluationRow["state"],
  detail: string,
  lastConfirmedState: EvaluationRow["lastConfirmedState"],
  lastConfirmedDetail: EvaluationRow["lastConfirmedDetail"],
  lastConfirmedAt: EvaluationRow["lastConfirmedAt"],
): RecordedCheckEvaluation["outcome"] {
  if (state === "failed") {
    const lastConfirmed =
      lastConfirmedState !== null &&
      lastConfirmedDetail !== null &&
      lastConfirmedAt !== null
        ? {
            verdict: {
              state: lastConfirmedState,
              detail: lastConfirmedDetail,
            },
            confirmedAt: lastConfirmedAt,
          }
        : undefined;
    return {
      status: "failed",
      errorCode: "check_evaluation_failed",
      error: detail,
      ...(lastConfirmed === undefined ? {} : { lastConfirmed }),
    };
  }
  return { status: "evaluated", verdict: { state, detail } };
}

function decodeEvaluation({
  state,
  detail,
  signals,
  lastConfirmedState,
  lastConfirmedDetail,
  lastConfirmedAt,
  ...entry
}: EvaluationRow): CheckEvaluation {
  return {
    ...entry,
    outcome: decodeOutcome(
      state,
      detail,
      lastConfirmedState,
      lastConfirmedDetail,
      lastConfirmedAt,
    ),
    signals: JSON.parse(signals) as CheckSignal[],
  };
}

function toRecordedEvaluation(
  checkId: string,
  row: EvaluationRow,
): RecordedCheckEvaluation {
  return {
    evaluationId: encodeCheckEvaluationId(row.observedAt, row.trigger),
    checkId,
    observedAt: row.observedAt,
    revisionId: row.revisionId,
    outcome: decodeOutcome(
      row.state,
      row.detail,
      row.lastConfirmedState,
      row.lastConfirmedDetail,
      row.lastConfirmedAt,
    ),
  };
}

function checkIdFromPath(path: string): string {
  return path.slice("checks/".length, -".ts".length);
}

function blankCounts(): CheckCounts {
  return { up: 0, degraded: 0, down: 0, unknown: 0 };
}

function mergeTimeGap<T extends { from: number; to: number }>(
  gaps: T[],
  next: T,
  canMerge: (previous: T, candidate: T) => boolean = () => true,
): void {
  const previous = gaps.at(-1);
  if (
    previous !== undefined &&
    canMerge(previous, next) &&
    previous.to >= next.from
  ) {
    previous.to = Math.max(previous.to, next.to);
    return;
  }
  gaps.push(next);
}

function mergeGap(gaps: CheckEvaluationGap[], next: CheckEvaluationGap): void {
  mergeTimeGap(
    gaps,
    next,
    (previous, candidate) => previous.reason === candidate.reason,
  );
}

const evaluationColumns = `path, trigger, observed_at AS observedAt, revision_id AS revisionId, state, detail, signals, last_confirmed_state AS lastConfirmedState, last_confirmed_detail AS lastConfirmedDetail, last_confirmed_at AS lastConfirmedAt`;

export function createCheckStore(sqlite: DatabaseSync) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS check_runtime (
      path TEXT PRIMARY KEY NOT NULL,
      data TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS check_dependencies (
      node_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      path TEXT NOT NULL,
      PRIMARY KEY (node_id, kind, key, path)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS check_dependencies_by_path ON check_dependencies(path);
    CREATE TABLE IF NOT EXISTS check_evaluations (
      path TEXT NOT NULL,
      trigger TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      revision_id INTEGER NOT NULL REFERENCES rule_revisions(revision_id),
      state TEXT NOT NULL,
      detail TEXT NOT NULL,
      signals TEXT NOT NULL,
      last_confirmed_state TEXT,
      last_confirmed_detail TEXT,
      last_confirmed_at INTEGER,
      PRIMARY KEY (path, trigger)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS check_evaluations_by_age ON check_evaluations(observed_at);
    CREATE INDEX IF NOT EXISTS check_evaluations_by_path_age ON check_evaluations(path, observed_at);
    CREATE INDEX IF NOT EXISTS check_evaluations_by_path_order ON check_evaluations(path, observed_at DESC, trigger DESC);
    CREATE TABLE IF NOT EXISTS check_hours (
      path TEXT NOT NULL,
      hour_at INTEGER NOT NULL,
      state TEXT NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (path, hour_at, state)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS check_hours_by_age ON check_hours(hour_at);
    CREATE TABLE IF NOT EXISTS check_transitions (
      id INTEGER PRIMARY KEY,
      observed_at INTEGER NOT NULL,
      event TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS check_transitions_by_age ON check_transitions(observed_at);
    CREATE TABLE IF NOT EXISTS notification_sink (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      url TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS notification_outbox (
      id INTEGER PRIMARY KEY,
      url TEXT NOT NULL,
      payload TEXT NOT NULL
    ) STRICT;
  `);

  const evaluationCols = new Set(
    (
      sqlite
        .prepare("SELECT name FROM pragma_table_info('check_evaluations')")
        .all() as { name: string }[]
    ).map(({ name }) => name),
  );
  if (
    !evaluationCols.has("last_confirmed_state") ||
    !evaluationCols.has("last_confirmed_detail") ||
    !evaluationCols.has("last_confirmed_at")
  ) {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      if (!evaluationCols.has("last_confirmed_state"))
        sqlite.exec(
          "ALTER TABLE check_evaluations ADD COLUMN last_confirmed_state TEXT",
        );
      if (!evaluationCols.has("last_confirmed_detail"))
        sqlite.exec(
          "ALTER TABLE check_evaluations ADD COLUMN last_confirmed_detail TEXT",
        );
      if (!evaluationCols.has("last_confirmed_at"))
        sqlite.exec(
          "ALTER TABLE check_evaluations ADD COLUMN last_confirmed_at INTEGER",
        );
      sqlite.exec("COMMIT");
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  const runtime = sqlite.prepare(
    "SELECT data FROM check_runtime WHERE path = ?",
  );
  const setRuntime = sqlite.prepare(
    "INSERT INTO check_runtime VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET data = excluded.data",
  );
  const clearRuntime = sqlite.prepare(
    "DELETE FROM check_runtime WHERE path = ?",
  );
  const clearSignals = sqlite.prepare(
    "DELETE FROM check_dependencies WHERE path = ?",
  );
  const addSignal = sqlite.prepare(
    "INSERT INTO check_dependencies VALUES (?, ?, ?, ?)",
  );
  const findSignals = sqlite.prepare(
    "SELECT path FROM check_dependencies WHERE node_id = ? AND kind = ? AND key = ?",
  );
  const invalidateAttribute = sqlite.prepare(`
    UPDATE check_runtime SET data = json_set(data, '$.needsRefresh', json('true'))
    WHERE path IN (SELECT path FROM check_dependencies WHERE node_id = ? AND kind = 'attr' AND key = ?)
  `);
  const setEvaluation = sqlite.prepare(`
    INSERT INTO check_evaluations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(path, trigger) DO NOTHING
  `);
  const findEvaluation = sqlite.prepare(
    "SELECT 1 FROM check_evaluations WHERE path = ? AND trigger = ?",
  );
  const rawAfter =
    sqlite.prepare(`SELECT ${evaluationColumns} FROM check_evaluations
    WHERE observed_at >= ? ORDER BY observed_at, path, trigger`);
  const evaluationByKey = sqlite.prepare(`
    SELECT ${evaluationColumns} FROM check_evaluations
    WHERE path = ? AND trigger = ? AND observed_at = ? AND observed_at >= ?
  `);
  const pageEvaluations = sqlite.prepare(`
    SELECT ${evaluationColumns} FROM check_evaluations
    WHERE path = ? AND observed_at BETWEEN ? AND ?
    ORDER BY observed_at DESC, trigger DESC
    LIMIT ?
  `);
  const pageEvaluationsAfterCursor = sqlite.prepare(`
    SELECT ${evaluationColumns} FROM check_evaluations
    WHERE path = ? AND observed_at BETWEEN ? AND ?
      AND (observed_at < ? OR (observed_at = ? AND trigger < ?))
    ORDER BY observed_at DESC, trigger DESC
    LIMIT ?
  `);
  const existsRawInWindow = sqlite.prepare(`
    SELECT 1 FROM check_evaluations
    WHERE path = ? AND observed_at BETWEEN ? AND ?
    LIMIT 1
  `);
  const hoursForPathWindow = sqlite.prepare(`
    SELECT DISTINCT hour_at AS hourAt FROM check_hours
    WHERE path = ? AND hour_at >= ? AND hour_at <= ? AND hour_at + ${hourMs} > ?
    ORDER BY hour_at ASC
  `);
  const minRawInHour = sqlite.prepare(`
    SELECT min(observed_at) AS minObservedAt FROM check_evaluations
    WHERE path = ? AND observed_at >= ? AND observed_at < ?
  `);
  const hasRawAtExact = sqlite.prepare(`
    SELECT 1 FROM check_evaluations
    WHERE path = ? AND observed_at = ?
    LIMIT 1
  `);
  const removeRaw = sqlite.prepare(
    "DELETE FROM check_evaluations WHERE observed_at < ?",
  );
  const removeHours = sqlite.prepare(
    "DELETE FROM check_hours WHERE hour_at < ?",
  );
  const dailyCounts = sqlite.prepare(`
    WITH samples AS (
      SELECT observed_at AS time, state, 1 AS count FROM check_evaluations
      WHERE path = ? AND observed_at BETWEEN ? AND ?
        AND state IN ('up', 'degraded', 'down', 'unknown')
      UNION ALL
      SELECT hour_at, state, count FROM check_hours
      WHERE path = ? AND hour_at >= ? AND hour_at + ${hourMs} <= ?
        AND state IN ('up', 'degraded', 'down', 'unknown')
    )
    SELECT CAST(floor(time / ${dayMs}.0) AS INTEGER) * ${dayMs} AS day, state, sum(count) AS count
    FROM samples GROUP BY day, state ORDER BY day
  `);
  const addTransition = sqlite.prepare(
    "INSERT INTO check_transitions(observed_at, event) VALUES (?, ?) RETURNING id",
  );
  const finishTransition = sqlite.prepare(
    "UPDATE check_transitions SET event = ? WHERE id = ?",
  );
  const timeline = sqlite.prepare(
    "SELECT event FROM check_transitions WHERE observed_at BETWEEN ? AND ? ORDER BY observed_at DESC, id DESC LIMIT ?",
  );
  const transitionTimeline = sqlite.prepare(`
    SELECT event FROM check_transitions
    WHERE observed_at BETWEEN ? AND ?
      AND (? IS NULL OR json_extract(event, '$.checkId') = ?)
    ORDER BY observed_at DESC
  `);
  const transitionById = sqlite.prepare(
    "SELECT event FROM check_transitions WHERE id = ? AND observed_at <= ?",
  );
  const latestTransitionForCheck = sqlite.prepare(`
    SELECT event FROM check_transitions
    WHERE observed_at <= ? AND json_extract(event, '$.checkId') = ?
    ORDER BY observed_at DESC, id DESC
    LIMIT 1
  `);
  const earliestTransitionAfter = sqlite.prepare(`
    SELECT event FROM check_transitions
    WHERE observed_at > ? AND json_extract(event, '$.checkId') = ?
    ORDER BY observed_at ASC, id ASC
    LIMIT 1
  `);
  const latestConfirmedEvalInRange = sqlite.prepare(`
    SELECT observed_at AS observedAt, revision_id AS revisionId, detail
    FROM check_evaluations
    WHERE path = ? AND observed_at >= ? AND observed_at <= ? AND state = ?
    ORDER BY observed_at DESC, trigger DESC
    LIMIT 1
  `);
  const firstEvaluatedRow = sqlite.prepare(`
    SELECT observed_at AS observedAt, revision_id AS revisionId, state
    FROM check_evaluations
    WHERE path = ? AND state IN ('up', 'degraded', 'down', 'unknown')
    ORDER BY observed_at ASC, trigger ASC
    LIMIT 1
  `);
  const latestFailedWithLastConfirmed = sqlite.prepare(`
    SELECT revision_id AS revisionId,
      last_confirmed_state AS state,
      last_confirmed_detail AS detail,
      last_confirmed_at AS confirmedAt
    FROM check_evaluations
    WHERE path = ? AND observed_at <= ? AND state = 'failed'
      AND last_confirmed_at IS NOT NULL AND last_confirmed_at <= ?
    ORDER BY observed_at DESC, trigger DESC
    LIMIT 1
  `);
  const readSink = sqlite.prepare(
    "SELECT url FROM notification_sink WHERE id = 1",
  );
  const setSink = sqlite.prepare(
    "INSERT INTO notification_sink VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET url = excluded.url",
  );
  const clearSink = sqlite.prepare(
    "DELETE FROM notification_sink WHERE id = 1",
  );
  const queue = sqlite.prepare(
    "INSERT INTO notification_outbox VALUES (?, ?, ?)",
  );
  const pending = sqlite.prepare(
    "SELECT id, url, payload FROM notification_outbox ORDER BY id",
  );
  const done = sqlite.prepare("DELETE FROM notification_outbox WHERE id = ?");

  function evaluationGaps(
    path: string,
    from: number,
    at: number,
    now: number,
    retainedFrom: number,
  ): CheckEvaluationGap[] {
    const gaps: CheckEvaluationGap[] = [];
    if (from < retainedFrom) {
      mergeGap(gaps, { from, to: retainedFrom, reason: "retention" });
    }
    const rawFrom = Math.max(from, retainedFrom);
    const hours = hoursForPathWindow.all(
      path,
      firstRetainedHour(now),
      rawFrom < at ? at - 1 : at,
      rawFrom,
    ) as { hourAt: number }[];
    for (const { hourAt } of hours) {
      if (rawFrom === at) {
        if (hasRawAtExact.get(path, at) === undefined) {
          mergeGap(gaps, { from: at, to: at, reason: "hourly_only" });
        }
        continue;
      }
      const clippedFrom = Math.max(rawFrom, hourAt);
      const clippedTo = Math.min(at, hourAt + hourMs);
      const { minObservedAt } = minRawInHour.get(
        path,
        clippedFrom,
        clippedTo,
      ) as { minObservedAt: number | null };
      const gapTo =
        minObservedAt === null ? clippedTo : Math.min(clippedTo, minObservedAt);
      if (clippedFrom < gapTo) {
        mergeGap(gaps, {
          from: clippedFrom,
          to: gapTo,
          reason: "hourly_only",
        });
      }
    }
    return gaps;
  }

  return {
    invalidateAttributeChecks: (nodeId: string, key: string): void => {
      invalidateAttribute.run(nodeId, key);
    },
    readCheckRuntime(path: string): CheckRuntime | undefined {
      const row = runtime.get(path) as { data: string } | undefined;
      return row === undefined
        ? undefined
        : (JSON.parse(row.data) as CheckRuntime);
    },
    /** Reconstructs the most recent confirmed check verdict at or before `at`. */
    readLastConfirmedVerdict(
      path: string,
      at: number,
    ): LastConfirmedVerdict | undefined {
      const current = this.readCheckRuntime(path);
      const stable = current?.stable;
      const runtimeConfirmedAt =
        stable === undefined
          ? undefined
          : (stable.confirmedAt ?? current?.lastObservationAt);
      if (
        stable !== undefined &&
        runtimeConfirmedAt !== undefined &&
        runtimeConfirmedAt <= at
      ) {
        return {
          verdict: stable.verdict,
          revisionId: stable.revisionId,
          confirmedAt: runtimeConfirmedAt,
        };
      }

      const checkId = checkIdFromPath(path);
      const prevRow = latestTransitionForCheck.get(at, checkId) as
        | { event: string }
        | undefined;
      if (prevRow !== undefined) {
        const prev = storedTransition(
          JSON.parse(prevRow.event) as TransitionEvent,
        );
        const sameState = latestConfirmedEvalInRange.get(
          path,
          prev.observedAt,
          at,
          prev.after.state,
        ) as
          | { observedAt: number; revisionId: number; detail: string }
          | undefined;
        if (sameState !== undefined && sameState.observedAt > prev.observedAt) {
          return {
            verdict: { state: prev.after.state, detail: sameState.detail },
            revisionId: sameState.revisionId,
            confirmedAt: sameState.observedAt,
          };
        }
        return {
          verdict: prev.after,
          revisionId: prev.revisionId,
          confirmedAt: prev.observedAt,
        };
      }

      // Without a prior transition, confirmed verdict state cannot change before any future transition.
      const nextRow = earliestTransitionAfter.get(at, checkId) as
        | { event: string }
        | undefined;
      let confirmedState: CheckState | undefined;
      let fallbackRevisionId: number | undefined;
      if (nextRow !== undefined) {
        const next = storedTransition(
          JSON.parse(nextRow.event) as TransitionEvent,
        );
        confirmedState = next.before.state;
        fallbackRevisionId = next.previousRevisionId;
      } else if (stable !== undefined) {
        confirmedState = stable.verdict.state;
        fallbackRevisionId = stable.revisionId;
      } else {
        const first = firstEvaluatedRow.get(path) as
          | { observedAt: number; revisionId: number; state: CheckState }
          | undefined;
        if (first !== undefined && first.observedAt <= at) {
          confirmedState = first.state;
          fallbackRevisionId = first.revisionId;
        }
      }

      if (confirmedState !== undefined) {
        const latestConfirmed = latestConfirmedEvalInRange.get(
          path,
          Number.MIN_SAFE_INTEGER,
          at,
          confirmedState,
        ) as
          | { observedAt: number; revisionId: number; detail: string }
          | undefined;
        if (latestConfirmed !== undefined) {
          return {
            verdict: { state: confirmedState, detail: latestConfirmed.detail },
            revisionId: latestConfirmed.revisionId,
            confirmedAt: latestConfirmed.observedAt,
          };
        }
      }

      const recordedFailure = latestFailedWithLastConfirmed.get(
        path,
        at,
        at,
      ) as
        | {
            revisionId: number;
            state: CheckState;
            detail: string;
            confirmedAt: number;
          }
        | undefined;
      if (
        recordedFailure !== undefined &&
        (confirmedState === undefined ||
          recordedFailure.state === confirmedState)
      ) {
        return {
          verdict: {
            state: recordedFailure.state,
            detail: recordedFailure.detail,
          },
          revisionId: fallbackRevisionId ?? recordedFailure.revisionId,
          confirmedAt: recordedFailure.confirmedAt,
        };
      }
      return undefined;
    },
    writeCheckRuntime(
      path: string,
      state: CheckRuntime,
      signals?: readonly CheckSignal[],
    ): void {
      setRuntime.run(path, JSON.stringify(state));
      if (signals === undefined) return;
      clearSignals.run(path);
      for (const { nodeId, kind, key } of signals)
        addSignal.run(nodeId, kind, key, path);
    },
    removeCheckRuntime(path: string): void {
      clearRuntime.run(path);
      clearSignals.run(path);
    },
    checksForSignals(signals: readonly CheckSignal[]): Set<string> {
      const paths = new Set<string>();
      for (const { nodeId, kind, key } of signals)
        for (const { path } of findSignals.all(nodeId, kind, key) as {
          path: string;
        }[])
          paths.add(path);
      return paths;
    },
    recordCheckEvaluation({
      path,
      trigger,
      observedAt,
      revisionId,
      outcome,
      signals,
    }: CheckEvaluation): void {
      if (outcome.status === "failed") {
        setEvaluation.run(
          path,
          trigger,
          observedAt,
          revisionId,
          "failed",
          outcome.error,
          JSON.stringify(signals),
          outcome.lastConfirmed?.verdict.state ?? null,
          outcome.lastConfirmed?.verdict.detail ?? null,
          outcome.lastConfirmed?.confirmedAt ?? null,
        );
        return;
      }
      setEvaluation.run(
        path,
        trigger,
        observedAt,
        revisionId,
        outcome.verdict.state,
        outcome.verdict.detail,
        JSON.stringify(signals),
        null,
        null,
        null,
      );
    },
    hasCheckEvaluation(path: string, trigger: string): boolean {
      return findEvaluation.get(path, trigger) !== undefined;
    },
    readCheckEvaluationsSince(at: number): CheckEvaluation[] {
      return (rawAfter.all(at) as EvaluationRow[]).map(decodeEvaluation);
    },
    readCheckEvaluation(
      path: string,
      evaluationId: string,
      now: number,
    ): RecordedCheckEvaluation | undefined {
      const decoded = decodeCheckEvaluationId(evaluationId);
      if (decoded === undefined) return undefined;
      const row = evaluationByKey.get(
        path,
        decoded.trigger,
        decoded.observedAt,
        checkRawRetainedFrom(now),
      ) as EvaluationRow | undefined;
      return row === undefined
        ? undefined
        : toRecordedEvaluation(checkIdFromPath(path), row);
    },
    readCheckEvaluations(
      path: string,
      {
        from,
        at,
        now,
        limit,
        cursor,
      }: {
        from: number;
        at: number;
        now: number;
        limit: number;
        cursor?: DecodedCheckEvaluationKey;
      },
    ): CheckEvaluationsResponse {
      const checkId = checkIdFromPath(path);
      const retainedFrom = checkRawRetainedFrom(now);
      if (at < retainedFrom) {
        return {
          at,
          from,
          checkId,
          status: "insufficient",
          evaluations: [],
          gaps: [{ from, to: at, reason: "retention" }],
        };
      }
      const rawFrom = Math.max(from, retainedFrom);
      const gaps = evaluationGaps(path, from, at, now, retainedFrom);
      const rows = (
        cursor === undefined
          ? pageEvaluations.all(path, rawFrom, at, limit + 1)
          : pageEvaluationsAfterCursor.all(
              path,
              rawFrom,
              at,
              cursor.observedAt,
              cursor.observedAt,
              cursor.trigger,
              limit + 1,
            )
      ) as EvaluationRow[];
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const last = pageRows.at(-1);
      const nextCursor =
        hasMore && last !== undefined
          ? encodeCheckEvaluationCursor(last.observedAt, last.trigger)
          : undefined;
      const hasRaw =
        pageRows.length > 0 ||
        existsRawInWindow.get(path, rawFrom, at) !== undefined;
      const hourlyDuration = gaps.reduce(
        (sum, gap) =>
          gap.reason === "hourly_only" ? sum + (gap.to - gap.from) : sum,
        0,
      );
      const hasRawCoverage =
        hasRaw || (at > rawFrom && hourlyDuration < at - rawFrom);
      const status =
        gaps.length === 0
          ? "available"
          : hasRawCoverage
            ? "partial"
            : "insufficient";
      return {
        at,
        from,
        checkId,
        status,
        evaluations: pageRows.map((row) => toRecordedEvaluation(checkId, row)),
        gaps,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      };
    },
    maintainEvaluations(now: number): void {
      removeRaw.run(checkRawRetainedFrom(now));
      removeHours.run(firstRetainedHour(now));
    },
    /** Returns up to `limit` (default `recentCheckEvaluationLimit`) recent evaluations in ascending order `(observedAt ASC, trigger ASC)`. */
    readRecentCheckEvaluations(
      path: string,
      at: number,
      now = at,
      limit = recentCheckEvaluationLimit,
    ): RecentCheckEvaluations {
      const retainedFrom = checkRawRetainedFrom(now);
      if (at < retainedFrom) {
        return { evaluations: [], hasLegacyGap: false, outOfRetention: true };
      }
      const rows = (
        pageEvaluations.all(path, retainedFrom, at, limit) as EvaluationRow[]
      ).reverse();
      const hourlyGaps = evaluationGaps(
        path,
        retainedFrom,
        at,
        now,
        retainedFrom,
      ).filter((gap) => gap.reason === "hourly_only");
      const oldestShown = rows[0];
      const hasLegacyGap =
        hourlyGaps.length > 0 &&
        (rows.length < limit ||
          (oldestShown !== undefined &&
            hourlyGaps.some((gap) => gap.to > oldestShown.observedAt)));
      const checkId = checkIdFromPath(path);
      return {
        evaluations: rows.map((row) => toRecordedEvaluation(checkId, row)),
        hasLegacyGap,
      };
    },
    readCheckUptime(path: string, at: number, now = at): CheckUptimeSummary {
      const start = (Math.floor(at / dayMs) - 89) * dayMs;
      const days = Array.from({ length: 90 }, (_day, index) => ({
        from: start + index * dayMs,
        counts: blankCounts(),
      }));
      const counts = blankCounts();
      const retainedFrom = checkRawRetainedFrom(now);
      const rawStart = Math.max(start, retainedFrom);
      const hourStart = Math.max(start, firstRetainedHour(now));
      if (at >= rawStart) {
        for (const row of dailyCounts.all(
          path,
          rawStart,
          at,
          path,
          hourStart,
          at,
        ) as {
          day: number;
          state: CheckState;
          count: number;
        }[]) {
          const idx = Math.round((row.day - start) / dayMs);
          if (idx >= 0 && idx < 90) {
            days[idx]!.counts[row.state] += row.count;
            counts[row.state] += row.count;
          }
        }
      }
      const gaps: CheckUptimeGap[] = [];
      let status: CheckUptimeStatus;
      if (at < retainedFrom) {
        gaps.push({ from: start, to: at });
        status = "insufficient";
      } else {
        if (start < retainedFrom) {
          gaps.push({ from: start, to: retainedFrom });
        }
        const trailingHours = hoursForPathWindow.all(
          path,
          hourStart,
          at,
          at,
        ) as { hourAt: number }[];
        for (const { hourAt } of trailingHours) {
          const clippedFrom = Math.max(rawStart, hourAt);
          if (clippedFrom >= at) continue;
          const { minObservedAt } = minRawInHour.get(path, clippedFrom, at) as {
            minObservedAt: number | null;
          };
          const gapTo =
            minObservedAt === null ? at : Math.min(at, minObservedAt);
          if (clippedFrom < gapTo) {
            mergeTimeGap(gaps, { from: clippedFrom, to: gapTo });
          }
        }
        status =
          gaps.length === 0
            ? "available"
            : gaps.some((gap) => gap.from <= start && gap.to >= at)
              ? "insufficient"
              : "partial";
      }
      return {
        from: start,
        to: at,
        status,
        availability: calculateCheckAvailability(counts),
        counts,
        days,
        gaps,
      };
    },
    recordTransition(
      input: Omit<TransitionEvent, "eventId">,
      notification?: Notification["type"],
    ): void {
      const { id } = addTransition.get(input.observedAt, "") as { id: number };
      const event: TransitionEvent = { ...input, eventId: `transition-${id}` };
      finishTransition.run(JSON.stringify(event), id);
      const sink =
        notification === undefined
          ? undefined
          : (readSink.get() as { url: string } | undefined);
      if (sink !== undefined && notification !== undefined)
        queue.run(
          id,
          sink.url,
          JSON.stringify({ type: notification, event } satisfies Notification),
        );
    },
    readTransitions(
      from: number,
      at: number,
      limit: number,
    ): TransitionEvent[] {
      return (timeline.all(from, at, limit) as { event: string }[]).map(
        ({ event }) => storedTransition(JSON.parse(event) as TransitionEvent),
      );
    },
    readTransitionTimelineEntries(
      from: number,
      at: number,
      limit: number,
      options?: {
        cursor?: TimelineCursor | undefined;
        nodeId?: string | undefined;
        checkId?: string | undefined;
        resolveNodeId?: ((id: string) => string) | undefined;
      },
    ): TimelineEventEntry[] {
      const upperAt =
        options?.cursor === undefined
          ? at
          : Math.min(at, options.cursor.observedAt);
      if (upperAt < from) return [];
      const rows = transitionTimeline.iterate(
        from,
        upperAt,
        options?.checkId ?? null,
        options?.checkId ?? null,
      ) as Iterable<{ event: string }>;
      return collectTimelineSlice(
        rows,
        ({ event: raw }) => {
          const parsed = storedTransition(JSON.parse(raw) as TransitionEvent);
          if (
            options?.nodeId !== undefined &&
            (options.resolveNodeId
              ? options.resolveNodeId(parsed.nodeId)
              : parsed.nodeId) !== options.nodeId
          ) {
            return undefined;
          }
          return { ...parsed, eventRef: parsed.eventId };
        },
        limit,
        options?.cursor,
      );
    },
    readTransitionTimelineEvent(
      id: number,
      at: number,
    ): TimelineEventEntry | undefined {
      const row = transitionById.get(id, at) as { event: string } | undefined;
      if (row === undefined) return undefined;
      const parsed = storedTransition(JSON.parse(row.event) as TransitionEvent);
      return { ...parsed, eventRef: parsed.eventId };
    },
    readNotificationSink(): string | null {
      const row = readSink.get() as { url: string } | undefined;
      return row?.url ?? null;
    },
    setNotificationSink(url: string | null): void {
      if (url === null) clearSink.run();
      else setSink.run(url);
    },
    notificationsToDeliver(): { id: number; url: string; payload: string }[] {
      return (
        pending.all() as { id: number; url: string; payload: string }[]
      ).map((row) => {
        const notification = JSON.parse(row.payload) as Notification;
        return {
          ...row,
          payload: JSON.stringify({
            ...notification,
            event: storedTransition(notification.event),
          }),
        };
      });
    },
    completeNotification(id: number): void {
      done.run(id);
    },
  };
}

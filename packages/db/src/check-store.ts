import type { DatabaseSync } from "node:sqlite";

import type {
  CheckCounts,
  CheckState,
  CheckVerdict,
  TimelineCursor,
  TimelineEventEntry,
  TransitionEvent,
} from "@enoki/core";

import { collectTimelineSlice } from "./timeline-cursor.ts";

export const checkRawRetentionMs = 7 * 86_400_000;
const hourMs = 3_600_000;
const dayMs = 86_400_000;
export const checkHourRetentionMs = 365 * dayMs;

function firstRetainedHour(now: number): number {
  return Math.ceil((now - checkHourRetentionMs) / hourMs) * hourMs;
}

export type CheckSignal = {
  nodeId: string;
  kind: "attr" | "metric" | "health";
  key: string;
};

export type CheckRuntime = {
  stable: { revisionId: number; verdict: CheckVerdict; confirmedAt?: number };
  latest: CheckVerdict;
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
  verdict: CheckVerdict;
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

type EvaluationRow = Omit<CheckEvaluation, "verdict" | "signals"> & {
  state: CheckState;
  detail: string;
  signals: string;
};

function decodeEvaluation({
  state,
  detail,
  signals,
  ...entry
}: EvaluationRow): CheckEvaluation {
  return {
    ...entry,
    verdict: { state, detail },
    signals: JSON.parse(signals) as CheckSignal[],
  };
}

function blankCounts(): CheckCounts {
  return { up: 0, degraded: 0, down: 0, unknown: 0 };
}

const evaluationColumns = `path, trigger, observed_at AS observedAt, revision_id AS revisionId, state, detail, signals`;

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
      PRIMARY KEY (path, trigger)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS check_evaluations_by_age ON check_evaluations(observed_at);
    CREATE INDEX IF NOT EXISTS check_evaluations_by_path_age ON check_evaluations(path, observed_at);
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
    INSERT INTO check_evaluations VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(path, trigger) DO UPDATE SET state = excluded.state, detail = excluded.detail, signals = excluded.signals
  `);
  const findEvaluation = sqlite.prepare(
    "SELECT 1 FROM check_evaluations WHERE path = ? AND trigger = ?",
  );
  const rawAfter =
    sqlite.prepare(`SELECT ${evaluationColumns} FROM check_evaluations
    WHERE observed_at >= ? ORDER BY observed_at, path, trigger`);
  const retainHours = sqlite.prepare(`
    INSERT INTO check_hours
    SELECT path, CAST(floor(observed_at / ${hourMs}.0) AS INTEGER) * ${hourMs}, state, count(*)
    FROM check_evaluations WHERE observed_at >= ? AND observed_at < ?
    GROUP BY path, floor(observed_at / ${hourMs}.0), state
    ON CONFLICT(path, hour_at, state) DO UPDATE SET count = count + excluded.count
  `);
  const addHourCount = sqlite.prepare(`
    INSERT INTO check_hours VALUES (?, ?, ?, 1)
    ON CONFLICT(path, hour_at, state) DO UPDATE SET count = count + 1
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
      UNION ALL
      SELECT hour_at, state, count FROM check_hours
      WHERE path = ? AND hour_at >= ? AND hour_at + ${hourMs} <= ?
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
    writeCheckRuntime(
      path: string,
      state: CheckRuntime,
      signals: readonly CheckSignal[],
    ): void {
      setRuntime.run(path, JSON.stringify(state));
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
      verdict,
      signals,
    }: CheckEvaluation): void {
      setEvaluation.run(
        path,
        trigger,
        observedAt,
        revisionId,
        verdict.state,
        verdict.detail,
        JSON.stringify(signals),
      );
    },
    hasCheckEvaluation(path: string, trigger: string): boolean {
      return findEvaluation.get(path, trigger) !== undefined;
    },
    readCheckEvaluationsSince(at: number): CheckEvaluation[] {
      return (rawAfter.all(at) as EvaluationRow[]).map(decodeEvaluation);
    },
    /** Adds an exact old evaluation inside the transaction that first accepts its envelope. */
    recordBackfilledCheckHour(
      path: string,
      observedAt: number,
      now: number,
      state: CheckState,
    ): boolean {
      const hour = Math.floor(observedAt / hourMs) * hourMs;
      if (hour < firstRetainedHour(now)) return false;
      addHourCount.run(path, hour, state);
      return true;
    },
    maintainEvaluations(now: number): void {
      const rawFrom = now - checkRawRetentionMs;
      const hoursFrom = firstRetainedHour(now);
      retainHours.run(hoursFrom, rawFrom);
      removeRaw.run(rawFrom);
      removeHours.run(hoursFrom);
    },
    readCheckUptime(path: string, at: number) {
      const start = (Math.floor(at / dayMs) - 89) * dayMs;
      const days = Array.from({ length: 90 }, (_day, index) => ({
        from: start + index * dayMs,
        counts: blankCounts(),
      }));
      const counts = blankCounts();
      for (const row of dailyCounts.all(path, start, at, path, start, at) as {
        day: number;
        state: CheckState;
        count: number;
      }[]) {
        days[(row.day - start) / dayMs]!.counts[row.state] += row.count;
        counts[row.state] += row.count;
      }
      return { counts, days };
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

import type { DatabaseSync } from "node:sqlite";

import {
  calculateProbeAvailability,
  decodeProbeEvaluationId,
  encodeProbeEvaluationCursor,
  encodeProbeEvaluationId,
  recentProbeEvaluationLimit,
  type DecodedProbeEvaluationKey,
  type ProbeAvailabilityGap,
  type ProbeAvailabilityStatus,
  type ProbeAvailabilitySummary,
  type ProbeCounts,
  type ProbeEvaluationGap,
  type ProbeEvaluationsResponse,
  type ProbeState,
  type ProgrammaticReading,
  type RecentProbeEvaluations,
  type RecordedProbeEvaluation,
  type RecordedProbeEvaluationOutcome,
} from "@enoki/core";

import { ceilHour, floorHour, hourMs } from "./metric-hours.ts";

const dayMs = 86_400_000;
export const probeRawRetentionMs = 365 * dayMs;
export const probeHourRetentionMs = 365 * dayMs;

/** Returns the earliest observation timestamp still within the 365-day probe retention window. */
export function probeRawRetainedFrom(now: number): number {
  return now <= Number.MIN_SAFE_INTEGER + probeRawRetentionMs
    ? Number.MIN_SAFE_INTEGER
    : now - probeRawRetentionMs;
}

function firstRetainedHour(now: number): number {
  return now <= Number.MIN_SAFE_INTEGER + probeHourRetentionMs
    ? Number.MIN_SAFE_INTEGER
    : ceilHour(now - probeHourRetentionMs);
}

export type ProbeSignal = {
  nodeId: string;
  kind: "attr" | "metric" | "health";
  key: string;
};

export type ProbeEvaluationInput = {
  probePath: string;
  trigger: string;
  observedAt: number;
  revisionId: number;
  outcome: RecordedProbeEvaluationOutcome;
  replace?: boolean;
};

type ProbeEvaluationRow = {
  probePath: string;
  trigger: string;
  observedAt: number;
  revisionId: number;
  state: ProbeState | "failed";
  readingJson: string | null;
  error: string | null;
};

function probeIdFromPath(path: string): string {
  return path.slice("probes/".length, -".ts".length);
}

function blankCounts(): ProbeCounts {
  return { up: 0, down: 0, unknown: 0 };
}

function decodeOutcome(
  state: ProbeEvaluationRow["state"],
  readingJson: string | null,
  error: string | null,
): RecordedProbeEvaluationOutcome {
  if (state === "failed") {
    return {
      status: "failed",
      errorCode: "probe_evaluation_failed",
      error: error ?? "Probe evaluation failed.",
    };
  }
  if (state === "unknown") {
    return { status: "evaluated", verdict: { state: "unknown" } };
  }
  const reading =
    readingJson === null
      ? undefined
      : (JSON.parse(readingJson) as ProgrammaticReading);
  return {
    status: "evaluated",
    verdict: reading === undefined ? { state } : { state, reading },
  };
}

function toRecordedEvaluation(
  probeId: string,
  row: ProbeEvaluationRow,
): RecordedProbeEvaluation {
  return {
    evaluationId: encodeProbeEvaluationId(row.observedAt, row.trigger),
    probeId,
    observedAt: row.observedAt,
    revisionId: row.revisionId,
    outcome: decodeOutcome(row.state, row.readingJson, row.error),
  };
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

function mergeEvaluationGap(
  gaps: ProbeEvaluationGap[],
  next: ProbeEvaluationGap,
): void {
  mergeTimeGap(
    gaps,
    next,
    (previous, candidate) => previous.reason === candidate.reason,
  );
}

const evaluationColumns = `probe_path AS probePath, trigger, observed_at AS observedAt,
  revision_id AS revisionId, state, reading_json AS readingJson, error`;

/** SQLite persistence for probe evaluations, 365-day hourly availability buckets, and signal dependencies. */
export function createProbeStore(sqlite: DatabaseSync) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS probe_dependencies (
      node_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      probe_path TEXT NOT NULL,
      PRIMARY KEY (node_id, kind, key, probe_path)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS probe_dependencies_by_path
      ON probe_dependencies(probe_path);

    CREATE TABLE IF NOT EXISTS probe_evaluations (
      probe_path TEXT NOT NULL,
      trigger TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      revision_id INTEGER NOT NULL REFERENCES rule_revisions(revision_id),
      state TEXT NOT NULL CHECK (state IN ('up', 'down', 'unknown', 'failed')),
      reading_json TEXT,
      error TEXT,
      PRIMARY KEY (probe_path, trigger)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS probe_evaluations_by_age
      ON probe_evaluations(observed_at);
    CREATE INDEX IF NOT EXISTS probe_evaluations_by_path_order
      ON probe_evaluations(probe_path, observed_at DESC, trigger DESC);

    CREATE TABLE IF NOT EXISTS probe_hours (
      probe_path TEXT NOT NULL,
      hour_start INTEGER NOT NULL,
      up_count INTEGER NOT NULL DEFAULT 0,
      down_count INTEGER NOT NULL DEFAULT 0,
      unknown_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (probe_path, hour_start)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS probe_hours_by_age
      ON probe_hours(hour_start);
  `);

  const clearSignals = sqlite.prepare(
    "DELETE FROM probe_dependencies WHERE probe_path = ?",
  );
  const addSignal = sqlite.prepare(
    "INSERT OR IGNORE INTO probe_dependencies(node_id, kind, key, probe_path) VALUES (?, ?, ?, ?)",
  );
  const findSignals = sqlite.prepare(
    "SELECT probe_path AS probePath FROM probe_dependencies WHERE node_id = ? AND kind = ? AND key = ?",
  );
  const readSignalsForPath = sqlite.prepare(
    "SELECT node_id AS nodeId, kind, key FROM probe_dependencies WHERE probe_path = ? AND kind <> 'target' ORDER BY node_id, kind, key",
  );
  const readTargetForPath = sqlite.prepare(
    "SELECT node_id AS nodeId FROM probe_dependencies WHERE probe_path = ? AND kind = 'target' AND key = '' LIMIT 1",
  );
  const insertEvaluation = sqlite.prepare(`
    INSERT INTO probe_evaluations(
      probe_path, trigger, observed_at, revision_id, state, reading_json, error
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(probe_path, trigger) DO NOTHING
  `);
  const selectExistingEvaluation = sqlite.prepare(`
    SELECT observed_at AS observedAt, state FROM probe_evaluations
    WHERE probe_path = ? AND trigger = ?
  `);
  const upsertEvaluation = sqlite.prepare(`
    INSERT INTO probe_evaluations(
      probe_path, trigger, observed_at, revision_id, state, reading_json, error
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(probe_path, trigger) DO UPDATE SET
      observed_at = excluded.observed_at,
      revision_id = excluded.revision_id,
      state = excluded.state,
      reading_json = excluded.reading_json,
      error = excluded.error
  `);
  const upsertHour = sqlite.prepare(`
    INSERT INTO probe_hours(probe_path, hour_start, up_count, down_count, unknown_count)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(probe_path, hour_start) DO UPDATE SET
      up_count = up_count + excluded.up_count,
      down_count = down_count + excluded.down_count,
      unknown_count = unknown_count + excluded.unknown_count
  `);
  const decrementHour = sqlite.prepare(`
    UPDATE probe_hours SET
      up_count = max(0, up_count - ?),
      down_count = max(0, down_count - ?),
      unknown_count = max(0, unknown_count - ?)
    WHERE probe_path = ? AND hour_start = ?
  `);
  const findEvaluation = sqlite.prepare(
    "SELECT 1 FROM probe_evaluations WHERE probe_path = ? AND trigger = ?",
  );
  const latestEvaluationAt = sqlite.prepare(`
    SELECT ${evaluationColumns} FROM probe_evaluations
    WHERE probe_path = ? AND observed_at <= ?
    ORDER BY observed_at DESC, trigger DESC
    LIMIT 1
  `);
  const latestNonDown = sqlite.prepare(`
    SELECT observed_at AS observedAt, trigger FROM probe_evaluations
    WHERE probe_path = ? AND observed_at <= ? AND state <> 'down'
    ORDER BY observed_at DESC, trigger DESC
    LIMIT 1
  `);
  const countDownAll = sqlite.prepare(`
    SELECT count(*) AS count FROM probe_evaluations
    WHERE probe_path = ? AND observed_at <= ? AND state = 'down'
  `);
  const countDownAfter = sqlite.prepare(`
    SELECT count(*) AS count FROM probe_evaluations
    WHERE probe_path = ? AND observed_at <= ? AND state = 'down'
      AND (observed_at > ? OR (observed_at = ? AND trigger > ?))
  `);
  const evaluationByKey = sqlite.prepare(`
    SELECT ${evaluationColumns} FROM probe_evaluations
    WHERE probe_path = ? AND trigger = ? AND observed_at = ? AND observed_at >= ?
  `);
  const pageEvaluations = sqlite.prepare(`
    SELECT ${evaluationColumns} FROM probe_evaluations
    WHERE probe_path = ? AND observed_at BETWEEN ? AND ?
    ORDER BY observed_at DESC, trigger DESC
    LIMIT ?
  `);
  const pageEvaluationsAfterCursor = sqlite.prepare(`
    SELECT ${evaluationColumns} FROM probe_evaluations
    WHERE probe_path = ? AND observed_at BETWEEN ? AND ?
      AND (observed_at < ? OR (observed_at = ? AND trigger < ?))
    ORDER BY observed_at DESC, trigger DESC
    LIMIT ?
  `);
  const existsRawInWindow = sqlite.prepare(`
    SELECT 1 FROM probe_evaluations
    WHERE probe_path = ? AND observed_at BETWEEN ? AND ?
    LIMIT 1
  `);
  const hoursForPathWindow = sqlite.prepare(`
    SELECT hour_start AS hourStart FROM probe_hours
    WHERE probe_path = ? AND hour_start >= ? AND hour_start <= ? AND hour_start + ${hourMs} > ?
    ORDER BY hour_start ASC
  `);
  const minRawInHour = sqlite.prepare(`
    SELECT min(observed_at) AS minObservedAt FROM probe_evaluations
    WHERE probe_path = ? AND observed_at >= ? AND observed_at < ?
  `);
  const hasRawAtExact = sqlite.prepare(`
    SELECT 1 FROM probe_evaluations
    WHERE probe_path = ? AND observed_at = ?
    LIMIT 1
  `);
  const dailyHourCounts = sqlite.prepare(`
    SELECT CAST(floor(hour_start / ${dayMs}.0) AS INTEGER) * ${dayMs} AS day,
      sum(up_count) AS up,
      sum(down_count) AS down,
      sum(unknown_count) AS unknown
    FROM probe_hours
    WHERE probe_path = ? AND hour_start >= ? AND hour_start + ${hourMs} <= ?
    GROUP BY day
    ORDER BY day
  `);
  const dailyRawCounts = sqlite.prepare(`
    SELECT CAST(floor(observed_at / ${dayMs}.0) AS INTEGER) * ${dayMs} AS day,
      state,
      count(*) AS count
    FROM probe_evaluations
    WHERE probe_path = ? AND observed_at >= ? AND observed_at < ?
      AND state IN ('up', 'down', 'unknown')
    GROUP BY day, state
    ORDER BY day
  `);
  const dailyRawCountsInclusive = sqlite.prepare(`
    SELECT CAST(floor(observed_at / ${dayMs}.0) AS INTEGER) * ${dayMs} AS day,
      state,
      count(*) AS count
    FROM probe_evaluations
    WHERE probe_path = ? AND observed_at >= ? AND observed_at <= ?
      AND state IN ('up', 'down', 'unknown')
    GROUP BY day, state
    ORDER BY day
  `);
  const removeRaw = sqlite.prepare(
    "DELETE FROM probe_evaluations WHERE observed_at < ?",
  );
  const removeHours = sqlite.prepare(
    "DELETE FROM probe_hours WHERE hour_start < ?",
  );

  function evaluationGaps(
    probePath: string,
    from: number,
    at: number,
    now: number,
    retainedFrom: number,
  ): ProbeEvaluationGap[] {
    const gaps: ProbeEvaluationGap[] = [];
    if (from < retainedFrom) {
      mergeEvaluationGap(gaps, { from, to: retainedFrom, reason: "retention" });
    }
    const rawFrom = Math.max(from, retainedFrom);
    const hours = hoursForPathWindow.all(
      probePath,
      firstRetainedHour(now),
      rawFrom < at ? at - 1 : at,
      rawFrom,
    ) as { hourStart: number }[];
    for (const { hourStart } of hours) {
      if (rawFrom === at) {
        if (hasRawAtExact.get(probePath, at) === undefined) {
          mergeEvaluationGap(gaps, {
            from: at,
            to: at,
            reason: "hourly_only",
          });
        }
        continue;
      }
      const clippedFrom = Math.max(rawFrom, hourStart);
      const clippedTo = Math.min(at, hourStart + hourMs);
      const { minObservedAt } = minRawInHour.get(
        probePath,
        clippedFrom,
        clippedTo,
      ) as { minObservedAt: number | null };
      const gapTo =
        minObservedAt === null ? clippedTo : Math.min(clippedTo, minObservedAt);
      if (clippedFrom < gapTo) {
        mergeEvaluationGap(gaps, {
          from: clippedFrom,
          to: gapTo,
          reason: "hourly_only",
        });
      }
    }
    return gaps;
  }

  return {
    setProbeDependencies(
      probePath: string,
      signals: readonly ProbeSignal[],
      targetId?: string,
    ): void {
      clearSignals.run(probePath);
      for (const { nodeId, kind, key } of signals) {
        addSignal.run(nodeId, kind, key, probePath);
      }
      if (targetId !== undefined) {
        addSignal.run(targetId, "target", "", probePath);
      }
    },
    readProbeTargetId(probePath: string): string | undefined {
      const row = readTargetForPath.get(probePath) as
        | { nodeId: string }
        | undefined;
      return row?.nodeId;
    },
    removeProbeDependencies(probePath: string): void {
      clearSignals.run(probePath);
    },
    probesForSignals(signals: readonly ProbeSignal[]): Set<string> {
      const paths = new Set<string>();
      for (const { nodeId, kind, key } of signals) {
        for (const { probePath } of findSignals.all(nodeId, kind, key) as {
          probePath: string;
        }[]) {
          paths.add(probePath);
        }
      }
      return paths;
    },
    readProbeDependencies(probePath: string): ProbeSignal[] {
      return readSignalsForPath.all(probePath) as ProbeSignal[];
    },
    hasProbeEvaluation(probePath: string, trigger: string): boolean {
      return findEvaluation.get(probePath, trigger) !== undefined;
    },
    recordProbeEvaluation({
      probePath,
      trigger,
      observedAt,
      revisionId,
      outcome,
      replace = false,
    }: ProbeEvaluationInput): boolean {
      const nextState: ProbeEvaluationRow["state"] =
        outcome.status === "failed" ? "failed" : outcome.verdict.state;
      const readingJson =
        outcome.status === "evaluated" &&
        outcome.verdict.state !== "unknown" &&
        outcome.verdict.reading !== undefined
          ? JSON.stringify(outcome.verdict.reading)
          : null;
      const error = outcome.status === "failed" ? outcome.error : null;

      if (!replace) {
        const result = insertEvaluation.run(
          probePath,
          trigger,
          observedAt,
          revisionId,
          nextState,
          readingJson,
          error,
        );
        if (result.changes !== 1) return false;
        if (nextState !== "failed") {
          upsertHour.run(
            probePath,
            floorHour(observedAt),
            nextState === "up" ? 1 : 0,
            nextState === "down" ? 1 : 0,
            nextState === "unknown" ? 1 : 0,
          );
        }
        return true;
      }

      const existing = selectExistingEvaluation.get(probePath, trigger) as
        | { observedAt: number; state: ProbeEvaluationRow["state"] }
        | undefined;
      upsertEvaluation.run(
        probePath,
        trigger,
        observedAt,
        revisionId,
        nextState,
        readingJson,
        error,
      );
      const nextHour = floorHour(observedAt);
      if (
        existing !== undefined &&
        existing.state === nextState &&
        floorHour(existing.observedAt) === nextHour
      ) {
        return true;
      }
      if (existing !== undefined && existing.state !== "failed") {
        decrementHour.run(
          existing.state === "up" ? 1 : 0,
          existing.state === "down" ? 1 : 0,
          existing.state === "unknown" ? 1 : 0,
          probePath,
          floorHour(existing.observedAt),
        );
      }
      if (nextState !== "failed") {
        upsertHour.run(
          probePath,
          nextHour,
          nextState === "up" ? 1 : 0,
          nextState === "down" ? 1 : 0,
          nextState === "unknown" ? 1 : 0,
        );
      }
      return true;
    },
    readLatestProbeEvaluation(
      probePath: string,
      at: number,
    ): RecordedProbeEvaluation | undefined {
      const row = latestEvaluationAt.get(probePath, at) as
        | ProbeEvaluationRow
        | undefined;
      return row === undefined
        ? undefined
        : toRecordedEvaluation(probeIdFromPath(probePath), row);
    },
    /** Counts trailing consecutive `down` evaluations at or before `at`. */
    readConsecutiveProbeFailures(probePath: string, at: number): number {
      const boundary = latestNonDown.get(probePath, at) as
        | { observedAt: number; trigger: string }
        | undefined;
      if (boundary === undefined) {
        return (countDownAll.get(probePath, at) as { count: number }).count;
      }
      return (
        countDownAfter.get(
          probePath,
          at,
          boundary.observedAt,
          boundary.observedAt,
          boundary.trigger,
        ) as { count: number }
      ).count;
    },
    readProbeEvaluation(
      probePath: string,
      evaluationId: string,
      now: number,
    ): RecordedProbeEvaluation | undefined {
      const decoded = decodeProbeEvaluationId(evaluationId);
      if (decoded === undefined) return undefined;
      const row = evaluationByKey.get(
        probePath,
        decoded.trigger,
        decoded.observedAt,
        probeRawRetainedFrom(now),
      ) as ProbeEvaluationRow | undefined;
      return row === undefined
        ? undefined
        : toRecordedEvaluation(probeIdFromPath(probePath), row);
    },
    readProbeEvaluations(
      probePath: string,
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
        cursor?: DecodedProbeEvaluationKey;
      },
    ): ProbeEvaluationsResponse {
      const probeId = probeIdFromPath(probePath);
      const retainedFrom = probeRawRetainedFrom(now);
      if (at < retainedFrom) {
        return {
          at,
          from,
          probeId,
          status: "insufficient",
          evaluations: [],
          gaps: [{ from, to: at, reason: "retention" }],
        };
      }
      const rawFrom = Math.max(from, retainedFrom);
      const gaps = evaluationGaps(probePath, from, at, now, retainedFrom);
      const rows = (
        cursor === undefined
          ? pageEvaluations.all(probePath, rawFrom, at, limit + 1)
          : pageEvaluationsAfterCursor.all(
              probePath,
              rawFrom,
              at,
              cursor.observedAt,
              cursor.observedAt,
              cursor.trigger,
              limit + 1,
            )
      ) as ProbeEvaluationRow[];
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const last = pageRows.at(-1);
      const nextCursor =
        hasMore && last !== undefined
          ? encodeProbeEvaluationCursor(last.observedAt, last.trigger)
          : undefined;
      const hasRaw =
        pageRows.length > 0 ||
        existsRawInWindow.get(probePath, rawFrom, at) !== undefined;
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
        probeId,
        status,
        evaluations: pageRows.map((row) => toRecordedEvaluation(probeId, row)),
        gaps,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      };
    },
    /** Returns up to `limit` (default `recentProbeEvaluationLimit`) recent evaluations in ascending order `(observedAt ASC, trigger ASC)`. */
    readRecentProbeEvaluations(
      probePath: string,
      at: number,
      now = at,
      limit = recentProbeEvaluationLimit,
    ): RecentProbeEvaluations {
      const retainedFrom = probeRawRetainedFrom(now);
      if (at < retainedFrom) {
        return { evaluations: [], hasLegacyGap: false, outOfRetention: true };
      }
      const rows = (
        pageEvaluations.all(
          probePath,
          retainedFrom,
          at,
          limit,
        ) as ProbeEvaluationRow[]
      ).reverse();
      const hourlyGaps = evaluationGaps(
        probePath,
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
      const probeId = probeIdFromPath(probePath);
      return {
        evaluations: rows.map((row) => toRecordedEvaluation(probeId, row)),
        hasLegacyGap,
      };
    },
    /** Computes 90-day `up / (up + down)` availability using `probe_hours` for complete retained hours and `probe_evaluations` for partial edges. */
    readProbeAvailability(
      probePath: string,
      at: number,
      now = at,
    ): ProbeAvailabilitySummary {
      const start = (Math.floor(at / dayMs) - 89) * dayMs;
      const days = Array.from({ length: 90 }, (_day, index) => ({
        from: start + index * dayMs,
        counts: blankCounts(),
      }));
      const counts = blankCounts();
      const retainedFrom = probeRawRetainedFrom(now);
      const rawStart = Math.max(start, retainedFrom);
      const hourStart = Math.max(start, firstRetainedHour(now));

      function addDayCount(day: number, state: ProbeState, count: number) {
        if (count === 0) return;
        const idx = Math.round((day - start) / dayMs);
        if (idx >= 0 && idx < 90) {
          days[idx]!.counts[state] += count;
          counts[state] += count;
        }
      }

      if (at >= rawStart) {
        const trailingStart = Math.max(rawStart, floorHour(at));
        if (trailingStart <= hourStart) {
          for (const row of dailyRawCountsInclusive.all(
            probePath,
            rawStart,
            at,
          ) as Array<{ day: number; state: ProbeState; count: number }>) {
            addDayCount(row.day, row.state, row.count);
          }
        } else {
          if (rawStart < hourStart) {
            for (const row of dailyRawCounts.all(
              probePath,
              rawStart,
              hourStart,
            ) as Array<{ day: number; state: ProbeState; count: number }>) {
              addDayCount(row.day, row.state, row.count);
            }
          }
          for (const row of dailyHourCounts.all(
            probePath,
            hourStart,
            at,
          ) as Array<{
            day: number;
            up: number;
            down: number;
            unknown: number;
          }>) {
            addDayCount(row.day, "up", row.up);
            addDayCount(row.day, "down", row.down);
            addDayCount(row.day, "unknown", row.unknown);
          }
          for (const row of dailyRawCountsInclusive.all(
            probePath,
            trailingStart,
            at,
          ) as Array<{ day: number; state: ProbeState; count: number }>) {
            addDayCount(row.day, row.state, row.count);
          }
        }
      }

      const gaps: ProbeAvailabilityGap[] = [];
      let status: ProbeAvailabilityStatus;
      if (at < retainedFrom) {
        gaps.push({ from: start, to: at });
        status = "insufficient";
      } else {
        if (start < retainedFrom) {
          gaps.push({ from: start, to: retainedFrom });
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
        availability: calculateProbeAvailability(counts),
        counts,
        days,
        gaps,
      };
    },
    maintainProbeEvaluations(now: number): void {
      removeRaw.run(probeRawRetainedFrom(now));
      removeHours.run(firstRetainedHour(now));
    },
  };
}

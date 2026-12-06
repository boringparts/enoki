import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import {
  checkEvaluationsResponseSchema,
  checkAvailabilitySummarySchema,
  decodeCheckEvaluationCursor,
  encodeCheckEvaluationId,
  recentCheckEvaluationLimit,
  recentCheckEvaluationsSchema,
  recordedCheckEvaluationSchema,
} from "@enoki/core";
import { checkRawRetentionMs, openDatabase } from "@enoki/db";

const day = 86_400_000;
const hour = 3_600_000;

function registerCheck(
  db: ReturnType<typeof openDatabase>,
  path: string,
  activatedAt: number,
  hash = "v1",
) {
  const revision = db.activateRule(path, activatedAt, {
    path,
    source: "export default {}",
    hash,
    javascript: "exports.default = {}",
    binding: {
      kind: "check",
      header: { name: "Health", source: "router", ttlSeconds: 30 },
      sourceId: "router",
      refs: {},
    },
  });
  assert.ok(revision);
  return revision;
}

void it("retains raw evaluations for 365 days without writing check_hours and excludes failed attempts from availability", (t) => {
  assert.equal(checkRawRetentionMs, 365 * day);
  const first = Date.UTC(2025, 0, 1);
  const last = first + 89 * day;
  const at = last + day / 2;
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const path = "checks/health.ts";
  const revision = registerCheck(db, path, first - day);

  for (const [observedAt, state] of [
    [first - 1, "down"],
    [first, "up"],
    [first + 1, "up"],
    [first + day - 1, "degraded"],
    [first + day, "unknown"],
    [last, "down"],
    [at, "up"],
    [at + 1, "unknown"],
  ] as const) {
    db.recordCheckEvaluation({
      path,
      trigger: String(observedAt),
      observedAt,
      revisionId: revision.revisionId,
      outcome: { status: "evaluated", verdict: { state, detail: state } },
      signals: [],
    });
  }

  // Duplicate trigger is ignored rather than overwriting the original attempt.
  db.recordCheckEvaluation({
    path,
    trigger: String(first),
    observedAt: first,
    revisionId: revision.revisionId,
    outcome: {
      status: "evaluated",
      verdict: { state: "down", detail: "overwritten" },
    },
    signals: [],
  });

  // Failed attempts do not enter four-state availability counts.
  db.recordCheckEvaluation({
    path,
    trigger: "sweep:fail-initial",
    observedAt: first + 2 * day,
    revisionId: revision.revisionId,
    outcome: {
      status: "failed",
      errorCode: "check_evaluation_failed",
      error: "boom",
    },
    signals: [],
  });
  db.recordCheckEvaluation({
    path,
    trigger: "sweep:fail-after-confirm",
    observedAt: last + 1,
    revisionId: revision.revisionId,
    outcome: {
      status: "failed",
      errorCode: "check_evaluation_failed",
      error: "Rule did not complete within the 50ms limit.",
      lastConfirmed: {
        verdict: { state: "up", detail: "up" },
        confirmedAt: at,
      },
    },
    signals: [],
  });

  db.maintainEvaluations(at);
  assert.equal(
    (
      db.sqlite.prepare("SELECT count(*) AS count FROM check_hours").get() as {
        count: number;
      }
    ).count,
    0,
  );

  const retained = db.readCheckEvaluationsSince(first - day);
  assert.deepEqual(
    retained.map((evaluation) => evaluation.observedAt),
    [
      first - 1,
      first,
      first + 1,
      first + day - 1,
      first + day,
      first + 2 * day,
      last,
      last + 1,
      at,
      at + 1,
    ],
  );
  const firstRecorded = retained.find((e) => e.observedAt === first);
  assert.deepEqual(firstRecorded?.outcome, {
    status: "evaluated",
    verdict: { state: "up", detail: "up" },
  });

  const availability = checkAvailabilitySummarySchema.parse(
    db.readCheckAvailability(path, at),
  );
  assert.equal(availability.from, first);
  assert.equal(availability.to, at);
  assert.equal(availability.status, "available");
  assert.equal(availability.availability, 3 / 5);
  assert.deepEqual(availability.gaps, []);
  assert.deepEqual(availability.counts, {
    up: 3,
    degraded: 1,
    down: 1,
    unknown: 1,
  });
  assert.equal(availability.days.length, 90);
  assert.deepEqual(availability.days[0], {
    from: first,
    counts: { up: 2, degraded: 1, down: 0, unknown: 0 },
  });
  assert.deepEqual(availability.days[1], {
    from: first + day,
    counts: { up: 0, degraded: 0, down: 0, unknown: 1 },
  });
  assert.deepEqual(availability.days[2], {
    from: first + 2 * day,
    counts: { up: 0, degraded: 0, down: 0, unknown: 0 },
  });
  assert.deepEqual(availability.days[89], {
    from: last,
    counts: { up: 1, degraded: 0, down: 1, unknown: 0 },
  });

  // Recent evaluations return ascending order (oldest -> newest) including failures.
  const recent = recentCheckEvaluationsSchema.parse(
    db.readRecentCheckEvaluations(path, at, at, 60),
  );
  assert.equal(recent.hasLegacyGap, false);
  assert.deepEqual(
    recent.evaluations.map((e) => e.observedAt),
    [
      first - 1,
      first,
      first + 1,
      first + day - 1,
      first + day,
      first + 2 * day,
      last,
      last + 1,
      at,
    ],
  );
  assert.equal(recent.evaluations.at(-2)?.outcome.status, "failed");

  // 365-day boundary expires raw rows without migrating them into check_hours.
  const exactExpiry = first - 1 + checkRawRetentionMs;
  db.maintainEvaluations(exactExpiry);
  assert.equal(
    db.readCheckEvaluationsSince(first - 1)[0]?.observedAt,
    first - 1,
  );

  db.maintainEvaluations(exactExpiry + 1);
  assert.equal(db.readCheckEvaluationsSince(first - 1)[0]?.observedAt, first);
  assert.equal(
    (
      db.sqlite.prepare("SELECT count(*) AS count FROM check_hours").get() as {
        count: number;
      }
    ).count,
    0,
  );
});

void it("migrates legacy check_evaluations without touching user_version and keeps legacy unknown and check_hours", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-legacy-evals-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "center.db");
  const start = Date.UTC(2025, 0, 1);

  const old = new DatabaseSync(dbPath);
  old.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE rule_revisions (
      revision_id INTEGER PRIMARY KEY,
      path TEXT NOT NULL,
      source TEXT NOT NULL,
      hash TEXT NOT NULL,
      javascript TEXT NOT NULL,
      binding TEXT NOT NULL,
      activated_at INTEGER NOT NULL,
      ended_at INTEGER
    ) STRICT;
    CREATE TABLE check_evaluations (
      path TEXT NOT NULL,
      trigger TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      revision_id INTEGER NOT NULL REFERENCES rule_revisions(revision_id),
      state TEXT NOT NULL,
      detail TEXT NOT NULL,
      signals TEXT NOT NULL,
      PRIMARY KEY (path, trigger)
    ) STRICT;
    CREATE TABLE check_hours (
      path TEXT NOT NULL,
      hour_at INTEGER NOT NULL,
      state TEXT NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (path, hour_at, state)
    ) STRICT;
    INSERT INTO rule_revisions VALUES (1, 'checks/health.ts', 'src', 'h1', 'js', '{"kind":"check","header":{"name":"Health","source":"router","ttlSeconds":30},"sourceId":"n00000001","refs":{}}', ${start}, NULL);
    INSERT INTO check_hours VALUES ('checks/health.ts', ${start + hour}, 'up', 3);
    INSERT INTO check_hours VALUES ('checks/health.ts', ${start + hour}, 'unknown', 2);
    INSERT INTO check_evaluations VALUES ('checks/health.ts', 'sweep:${start + 10 * day}', ${start + 10 * day}, 1, 'unknown', 'stale reading', '[]');
  `);
  old.close();

  for (let boot = 0; boot < 2; boot++) {
    const db = openDatabase(dbPath);
    try {
      assert.equal(
        (
          db.sqlite.prepare("PRAGMA user_version").get() as {
            user_version: number;
          }
        ).user_version,
        1,
      );
      const cols = new Set(
        (
          db.sqlite
            .prepare("SELECT name FROM pragma_table_info('check_evaluations')")
            .all() as { name: string }[]
        ).map(({ name }) => name),
      );
      assert.ok(cols.has("last_confirmed_state"));
      assert.ok(cols.has("last_confirmed_detail"));
      assert.ok(cols.has("last_confirmed_at"));

      const rows = db.readCheckEvaluationsSince(start);
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0]?.outcome, {
        status: "evaluated",
        verdict: { state: "unknown", detail: "stale reading" },
      });

      const availability = db.readCheckAvailability(
        "checks/health.ts",
        start + 10 * day + hour,
      );
      assert.deepEqual(availability.counts, {
        up: 3,
        degraded: 0,
        down: 0,
        unknown: 3,
      });
    } finally {
      db.close();
    }
  }

  // Legacy check_hours expire on their original 365-day schedule.
  const db = openDatabase(dbPath);
  t.after(() => db.close());
  const hourBoundary = start + hour + 365 * day;
  assert.deepEqual(
    db.readCheckAvailability("checks/health.ts", start + 2 * hour, hourBoundary)
      .counts,
    { up: 3, degraded: 0, down: 0, unknown: 2 },
  );
  assert.deepEqual(
    db.readCheckAvailability(
      "checks/health.ts",
      start + 2 * hour,
      hourBoundary + 1,
    ).counts,
    { up: 0, degraded: 0, down: 0, unknown: 0 },
  );
  db.maintainEvaluations(hourBoundary + 1);
  assert.equal(
    (
      db.sqlite.prepare("SELECT count(*) AS count FROM check_hours").get() as {
        count: number;
      }
    ).count,
    0,
  );
});

void it("paginates check evaluations stably across same-millisecond triggers, reads by ID, and reports retention and hourly gaps", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-eval-pages-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "center.db");
  const start = Date.UTC(2025, 0, 1);

  const old = new DatabaseSync(dbPath);
  old.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE rule_revisions (
      revision_id INTEGER PRIMARY KEY,
      path TEXT NOT NULL,
      source TEXT NOT NULL,
      hash TEXT NOT NULL,
      javascript TEXT NOT NULL,
      binding TEXT NOT NULL,
      activated_at INTEGER NOT NULL,
      ended_at INTEGER
    ) STRICT;
    CREATE TABLE check_evaluations (
      path TEXT NOT NULL,
      trigger TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      revision_id INTEGER NOT NULL REFERENCES rule_revisions(revision_id),
      state TEXT NOT NULL,
      detail TEXT NOT NULL,
      signals TEXT NOT NULL,
      PRIMARY KEY (path, trigger)
    ) STRICT;
    CREATE TABLE check_hours (
      path TEXT NOT NULL,
      hour_at INTEGER NOT NULL,
      state TEXT NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (path, hour_at, state)
    ) STRICT;
    INSERT INTO rule_revisions VALUES (1, 'checks/health.ts', 'src', 'h1', 'js', '{"kind":"check","header":{"name":"Health","source":"router","ttlSeconds":30},"sourceId":"n00000001","refs":{}}', ${start}, NULL);
    INSERT INTO check_hours VALUES ('checks/health.ts', ${start + hour}, 'up', 2);
    INSERT INTO check_hours VALUES ('checks/health.ts', ${start + 2 * hour}, 'down', 1);
  `);
  old.close();

  const db = openDatabase(dbPath);
  t.after(() => db.close());
  const path = "checks/health.ts";
  const sameMs = start + 4 * hour;
  const triggers = [
    JSON.stringify(["envelope", "router", "e1"]),
    "revision:1",
    `sweep:${sameMs}`,
  ];
  for (const [index, trigger] of triggers.entries()) {
    db.recordCheckEvaluation({
      path,
      trigger,
      observedAt: sameMs,
      revisionId: 1,
      outcome: {
        status: "evaluated",
        verdict: { state: index === 0 ? "down" : "up", detail: `t-${index}` },
      },
      signals: [],
    });
  }
  const failTime = sameMs + 1000;
  const failTrigger = `sweep:${failTime}`;
  db.recordCheckEvaluation({
    path,
    trigger: failTrigger,
    observedAt: failTime,
    revisionId: 1,
    outcome: {
      status: "failed",
      errorCode: "check_evaluation_failed",
      error: "boom",
      lastConfirmed: {
        verdict: { state: "up", detail: "t-2" },
        confirmedAt: sameMs,
      },
    },
    signals: [],
  });

  // Paginate across same-millisecond records in (observedAt DESC, trigger DESC) order.
  const now = failTime;
  const page1 = checkEvaluationsResponseSchema.parse(
    db.readCheckEvaluations(path, {
      from: sameMs,
      at: failTime,
      now,
      limit: 2,
    }),
  );
  assert.equal(page1.status, "available");
  assert.deepEqual(page1.gaps, []);
  assert.equal(page1.evaluations.length, 2);
  assert.ok(page1.nextCursor);
  assert.deepEqual(
    page1.evaluations.map((e) => e.evaluationId),
    [
      encodeCheckEvaluationId(failTime, failTrigger),
      encodeCheckEvaluationId(sameMs, `sweep:${sameMs}`),
    ],
  );
  const cursor1 = decodeCheckEvaluationCursor(page1.nextCursor);
  assert.ok(cursor1);

  const page2 = checkEvaluationsResponseSchema.parse(
    db.readCheckEvaluations(path, {
      from: sameMs,
      at: failTime,
      now,
      limit: 2,
      cursor: cursor1,
    }),
  );
  assert.equal(page2.status, "available");
  assert.equal(page2.nextCursor, undefined);
  assert.deepEqual(
    page2.evaluations.map((e) => e.evaluationId),
    [
      encodeCheckEvaluationId(sameMs, "revision:1"),
      encodeCheckEvaluationId(sameMs, triggers[0]!),
    ],
  );

  // Single lookup by evaluationId returns the exact record and enforces 365-day retention.
  const singleFail = recordedCheckEvaluationSchema.parse(
    db.readCheckEvaluation(
      path,
      encodeCheckEvaluationId(failTime, failTrigger),
      now,
    ),
  );
  assert.deepEqual(singleFail.outcome, {
    status: "failed",
    errorCode: "check_evaluation_failed",
    error: "boom",
    lastConfirmed: {
      verdict: { state: "up", detail: "t-2" },
      confirmedAt: sameMs,
    },
  });
  assert.equal(
    db.readCheckEvaluation(
      path,
      encodeCheckEvaluationId(failTime, failTrigger),
      failTime + checkRawRetentionMs + 1,
    ),
    undefined,
  );

  // Legacy hourly-only range returns insufficient with merged hourly_only gap.
  const hourlyOnly = checkEvaluationsResponseSchema.parse(
    db.readCheckEvaluations(path, {
      from: start + hour,
      at: start + 3 * hour,
      now,
      limit: 100,
    }),
  );
  assert.equal(hourlyOnly.status, "insufficient");
  assert.deepEqual(hourlyOnly.evaluations, []);
  assert.deepEqual(hourlyOnly.gaps, [
    { from: start + hour, to: start + 3 * hour, reason: "hourly_only" },
  ]);

  // Mixed hourly + raw range returns partial with hourly_only gap.
  const mixed = checkEvaluationsResponseSchema.parse(
    db.readCheckEvaluations(path, {
      from: start + hour,
      at: failTime,
      now,
      limit: 100,
    }),
  );
  assert.equal(mixed.status, "partial");
  assert.equal(mixed.evaluations.length, 4);
  assert.deepEqual(mixed.gaps, [
    { from: start + hour, to: start + 3 * hour, reason: "hourly_only" },
  ]);

  // Retention boundary: partially expired -> partial; fully expired -> insufficient.
  const pastRaw = failTime + checkRawRetentionMs - 500;
  const partialRetention = checkEvaluationsResponseSchema.parse(
    db.readCheckEvaluations(path, {
      from: sameMs,
      at: failTime,
      now: pastRaw,
      limit: 100,
    }),
  );
  assert.equal(partialRetention.status, "partial");
  assert.equal(partialRetention.evaluations.length, 1);
  assert.deepEqual(partialRetention.gaps, [
    { from: sameMs, to: pastRaw - checkRawRetentionMs, reason: "retention" },
  ]);

  const fullyExpiredNow = failTime + checkRawRetentionMs + 1;
  const fullyExpired = checkEvaluationsResponseSchema.parse(
    db.readCheckEvaluations(path, {
      from: sameMs,
      at: failTime,
      now: fullyExpiredNow,
      limit: 100,
    }),
  );
  assert.equal(fullyExpired.status, "insufficient");
  assert.deepEqual(fullyExpired.evaluations, []);
  assert.deepEqual(fullyExpired.gaps, [
    { from: sameMs, to: failTime, reason: "retention" },
  ]);
});

void it("computes availability boundaries, retention gaps, and recent ascending order with legacy gaps", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-availability-summary-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "center.db");
  const start = Date.UTC(2025, 0, 1);

  const old = new DatabaseSync(dbPath);
  old.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE rule_revisions (
      revision_id INTEGER PRIMARY KEY,
      path TEXT NOT NULL,
      source TEXT NOT NULL,
      hash TEXT NOT NULL,
      javascript TEXT NOT NULL,
      binding TEXT NOT NULL,
      activated_at INTEGER NOT NULL,
      ended_at INTEGER
    ) STRICT;
    CREATE TABLE check_evaluations (
      path TEXT NOT NULL,
      trigger TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      revision_id INTEGER NOT NULL REFERENCES rule_revisions(revision_id),
      state TEXT NOT NULL,
      detail TEXT NOT NULL,
      signals TEXT NOT NULL,
      PRIMARY KEY (path, trigger)
    ) STRICT;
    CREATE TABLE check_hours (
      path TEXT NOT NULL,
      hour_at INTEGER NOT NULL,
      state TEXT NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (path, hour_at, state)
    ) STRICT;
    INSERT INTO rule_revisions VALUES (1, 'checks/unknown-only.ts', 'src', 'h1', 'js', '{"kind":"check","header":{"name":"Unknown only","source":"router","ttlSeconds":30},"sourceId":"n00000001","refs":{}}', ${start}, NULL);
    INSERT INTO rule_revisions VALUES (2, 'checks/legacy.ts', 'src', 'h2', 'js', '{"kind":"check","header":{"name":"Legacy","source":"router","ttlSeconds":30},"sourceId":"n00000001","refs":{}}', ${start}, NULL);
    INSERT INTO rule_revisions VALUES (3, 'checks/busy.ts', 'src', 'h3', 'js', '{"kind":"check","header":{"name":"Busy","source":"router","ttlSeconds":30},"sourceId":"n00000001","refs":{}}', ${start}, NULL);
    INSERT INTO check_hours VALUES ('checks/legacy.ts', ${start + hour}, 'up', 3);
    INSERT INTO check_hours VALUES ('checks/legacy.ts', ${start + hour}, 'down', 1);
    INSERT INTO check_hours VALUES ('checks/legacy.ts', ${start + 2 * hour}, 'up', 2);
  `);
  old.close();

  const db = openDatabase(dbPath);
  t.after(() => db.close());

  // Unknown-only check + failed attempts yield null availability.
  db.recordCheckEvaluation({
    path: "checks/unknown-only.ts",
    trigger: "sweep:1",
    observedAt: start + 1000,
    revisionId: 1,
    outcome: {
      status: "evaluated",
      verdict: { state: "unknown", detail: "missing" },
    },
    signals: [],
  });
  db.recordCheckEvaluation({
    path: "checks/unknown-only.ts",
    trigger: "sweep:2",
    observedAt: start + 2000,
    revisionId: 1,
    outcome: {
      status: "failed",
      errorCode: "check_evaluation_failed",
      error: "boom",
    },
    signals: [],
  });
  const unknownAvailability = checkAvailabilitySummarySchema.parse(
    db.readCheckAvailability(
      "checks/unknown-only.ts",
      start + 3000,
      start + 3000,
    ),
  );
  assert.equal(unknownAvailability.availability, null);
  assert.deepEqual(unknownAvailability.counts, {
    up: 0,
    degraded: 0,
    down: 0,
    unknown: 1,
  });
  assert.equal(unknownAvailability.status, "available");
  assert.deepEqual(unknownAvailability.gaps, []);

  // Legacy check queried at mid-hour reports completed hours in counts and partial-hour gap.
  const midHour = start + 2.5 * hour;
  const legacyMid = checkAvailabilitySummarySchema.parse(
    db.readCheckAvailability("checks/legacy.ts", midHour, midHour),
  );
  assert.deepEqual(legacyMid.counts, {
    up: 3,
    degraded: 0,
    down: 1,
    unknown: 0,
  });
  assert.equal(legacyMid.availability, 0.75);
  assert.equal(legacyMid.status, "partial");
  assert.deepEqual(legacyMid.gaps, [{ from: start + 2 * hour, to: midHour }]);
  const legacyRecent = recentCheckEvaluationsSchema.parse(
    db.readRecentCheckEvaluations("checks/legacy.ts", midHour, midHour, 60),
  );
  assert.equal(legacyRecent.hasLegacyGap, true);
  assert.deepEqual(legacyRecent.evaluations, []);

  // More than recentCheckEvaluationLimit evaluations truncate to the latest window in ascending order.
  const busyRunCount = recentCheckEvaluationLimit + 5;
  for (let index = 0; index < busyRunCount; index++) {
    db.recordCheckEvaluation({
      path: "checks/busy.ts",
      trigger: `sweep:${index}`,
      observedAt: start + index * 1000,
      revisionId: 3,
      outcome: {
        status: "evaluated",
        verdict: { state: "up", detail: `run-${index}` },
      },
      signals: [],
    });
  }
  const busyAt = start + (busyRunCount - 1) * 1000;
  const busyRecent = recentCheckEvaluationsSchema.parse(
    db.readRecentCheckEvaluations("checks/busy.ts", busyAt, busyAt),
  );
  assert.equal(busyRecent.hasLegacyGap, false);
  assert.equal(busyRecent.evaluations.length, recentCheckEvaluationLimit);
  assert.equal(busyRecent.evaluations[0]?.observedAt, start + 5 * 1000);
  assert.equal(
    busyRecent.evaluations[recentCheckEvaluationLimit - 1]?.observedAt,
    busyAt,
  );

  // Retention boundary across the 90-day availability window: partial then insufficient.
  const windowFrom = (Math.floor(busyAt / day) - 89) * day;
  const partialNow = windowFrom + 10 * day + checkRawRetentionMs;
  const partialAvailability = checkAvailabilitySummarySchema.parse(
    db.readCheckAvailability("checks/busy.ts", busyAt, partialNow),
  );
  assert.equal(partialAvailability.status, "partial");
  assert.deepEqual(partialAvailability.gaps, [
    { from: windowFrom, to: partialNow - checkRawRetentionMs },
  ]);
  assert.equal(partialAvailability.counts.up, busyRunCount);

  const expiredNow = busyAt + checkRawRetentionMs + 1;
  const expiredAvailability = checkAvailabilitySummarySchema.parse(
    db.readCheckAvailability("checks/busy.ts", busyAt, expiredNow),
  );
  assert.equal(expiredAvailability.status, "insufficient");
  assert.deepEqual(expiredAvailability.gaps, [
    { from: windowFrom, to: busyAt },
  ]);
  assert.equal(expiredAvailability.availability, null);
  assert.deepEqual(expiredAvailability.counts, {
    up: 0,
    degraded: 0,
    down: 0,
    unknown: 0,
  });
  const expiredRecent = recentCheckEvaluationsSchema.parse(
    db.readRecentCheckEvaluations("checks/busy.ts", busyAt, expiredNow),
  );
  assert.equal(expiredRecent.outOfRetention, true);
  assert.deepEqual(expiredRecent.evaluations, []);
});

void it("reconstructs historical lastConfirmed across subsequent transitions, pending debounces, and runtime removal", () => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-check-confirmed-"));
  const db = openDatabase(join(dir, "center.db"));
  try {
    const t0 = Date.UTC(2025, 4, 1, 0, 0, 0);
    const r1 = registerCheck(db, "checks/alpha.ts", t0);
    const r2 = registerCheck(db, "checks/alpha.ts", t0 + 5000, "v2");

    db.recordCheckEvaluation({
      path: "checks/alpha.ts",
      trigger: "sweep:1",
      observedAt: t0 + 1000,
      revisionId: r1.revisionId,
      outcome: {
        status: "evaluated",
        verdict: { state: "up", detail: "ok-1" },
      },
      signals: [],
    });
    db.recordCheckEvaluation({
      path: "checks/alpha.ts",
      trigger: "sweep:2",
      observedAt: t0 + 2000,
      revisionId: r1.revisionId,
      outcome: {
        status: "evaluated",
        verdict: { state: "down", detail: "pending-down" },
      },
      signals: [],
    });
    db.recordCheckEvaluation({
      path: "checks/alpha.ts",
      trigger: "sweep:3",
      observedAt: t0 + 3000,
      revisionId: r1.revisionId,
      outcome: {
        status: "failed",
        errorCode: "check_evaluation_failed",
        error: "boom",
        lastConfirmed: {
          verdict: { state: "up", detail: "ok-1" },
          confirmedAt: t0 + 1000,
        },
      },
      signals: [],
    });
    db.writeCheckRuntime("checks/alpha.ts", {
      stable: {
        revisionId: r2.revisionId,
        verdict: { state: "down", detail: "down-later" },
        confirmedAt: t0 + 6000,
      },
      latest: { state: "down", detail: "down-later" },
      pendingCount: 0,
      lastObservationAt: t0 + 6000,
      incidentOpen: true,
    });
    db.recordTransition({
      kind: "transitionEvent",
      observedAt: t0 + 6000,
      checkId: "alpha",
      name: "Alpha",
      nodeId: "n00000001",
      previousRevisionId: r1.revisionId,
      revisionId: r2.revisionId,
      before: { state: "up", detail: "ok-1" },
      after: { state: "down", detail: "down-later" },
      transitionCause: "both",
    });

    assert.deepEqual(
      db.readLastConfirmedVerdict("checks/alpha.ts", t0 + 3000),
      {
        verdict: { state: "up", detail: "ok-1" },
        revisionId: r1.revisionId,
        confirmedAt: t0 + 1000,
      },
    );

    // Deleting check_runtime does not erase historical lastConfirmed.
    db.removeCheckRuntime("checks/alpha.ts");
    assert.deepEqual(
      db.readLastConfirmedVerdict("checks/alpha.ts", t0 + 3000),
      {
        verdict: { state: "up", detail: "ok-1" },
        revisionId: r1.revisionId,
        confirmedAt: t0 + 1000,
      },
    );
    assert.deepEqual(
      db.readLastConfirmedVerdict("checks/alpha.ts", t0 + 7000),
      {
        verdict: { state: "down", detail: "down-later" },
        revisionId: r2.revisionId,
        confirmedAt: t0 + 6000,
      },
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

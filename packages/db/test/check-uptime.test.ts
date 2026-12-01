import assert from "node:assert/strict";
import { it } from "node:test";

import { openDatabase } from "@enoki/db";

void it("buckets retained hourly and raw check evaluations into the last 90 UTC days", (t) => {
  const day = 86_400_000;
  const first = Date.UTC(2025, 0, 1);
  const last = first + 89 * day;
  const at = last + day / 2;
  const db = openDatabase(":memory:");
  t.after(() => db.close());
  const path = "checks/health.ts";
  const revision = db.activateRule(path, first - day, {
    path,
    source: "export default {}",
    hash: "v1",
    javascript: "exports.default = {}",
    binding: {
      kind: "check",
      header: { name: "Health", source: "router", ttlSeconds: 30 },
      sourceId: "router",
      refs: {},
    },
  });
  assert.ok(revision);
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
      verdict: { state, detail: "" },
      signals: [],
    });
  }
  db.maintainEvaluations(at);
  assert.deepEqual(
    db
      .readCheckEvaluationsSince(first - day)
      .map((evaluation) => evaluation.observedAt),
    [last, at, at + 1],
  );
  const uptime = db.readCheckUptime(path, at);
  assert.deepEqual(uptime.counts, { up: 3, degraded: 1, down: 1, unknown: 1 });
  assert.equal(uptime.days.length, 90);
  assert.deepEqual(uptime.days[0], {
    from: first,
    counts: { up: 2, degraded: 1, down: 0, unknown: 0 },
  });
  assert.deepEqual(uptime.days[1], {
    from: first + day,
    counts: { up: 0, degraded: 0, down: 0, unknown: 1 },
  });
  for (let index = 2; index < 89; index++) {
    assert.deepEqual(uptime.days[index], {
      from: first + index * day,
      counts: { up: 0, degraded: 0, down: 0, unknown: 0 },
    });
  }
  assert.deepEqual(uptime.days[89], {
    from: last,
    counts: { up: 1, degraded: 0, down: 1, unknown: 0 },
  });
});

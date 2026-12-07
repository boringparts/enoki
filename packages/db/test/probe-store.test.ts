import assert from "node:assert/strict";
import { it } from "node:test";

import {
  calculateProbeAvailability,
  decodeProbeEvaluationCursor,
  encodeProbeEvaluationId,
  probeAvailabilitySummarySchema,
  probeEvaluationsResponseSchema,
  recentProbeEvaluationLimit,
  recentProbeEvaluationsSchema,
} from "@enoki/core";
import { openDatabase, probeRawRetentionMs } from "@enoki/db";

const day = 86_400_000;
const hour = 3_600_000;

function registerProbe(
  db: ReturnType<typeof openDatabase>,
  path: string,
  activatedAt: number,
  options: {
    hash?: string;
    targetId?: string;
    targetAddress?: { address: string; scopeKey: string; scopeResolved?: true };
    ttlSeconds?: number;
  } = {},
) {
  const revision = db.activateRule(path, activatedAt, {
    path,
    source: "export default {}",
    hash: options.hash ?? "v1",
    javascript: "exports.default = {}",
    binding: {
      kind: "probe",
      header: {
        name: "Probe",
        source: "forest",
        ...(options.targetAddress !== undefined
          ? { target: { address: options.targetAddress.address } }
          : options.targetId !== undefined
            ? { target: { node: options.targetId } }
            : {}),
        ...(options.ttlSeconds === undefined
          ? {}
          : { ttlSeconds: options.ttlSeconds }),
      },
      sourceId: "forest",
      ...(options.targetId === undefined ? {} : { targetId: options.targetId }),
      ...(options.targetAddress === undefined
        ? {}
        : { targetAddress: options.targetAddress }),
      refs: {},
    },
  });
  assert.ok(revision);
  return revision;
}

void it("supports ProbeBinding in rule_revisions, readRules filtering, and address target references", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());

  const t0 = Date.UTC(2025, 0, 1);
  const genBefore = db.writeGeneration();
  const localRev = registerProbe(db, "probes/local.ts", t0);
  const targetRev = registerProbe(db, "probes/blackbox.ts", t0 + 50, {
    targetId: "address-probe-1",
    targetAddress: {
      address: "203.0.113.10",
      scopeKey: "global",
      scopeResolved: true,
    },
    ttlSeconds: 60,
  });
  db.activateRule("checks/legacy.ts", t0 + 60, {
    path: "checks/legacy.ts",
    source: "export default {}",
    hash: "c1",
    javascript: "exports.default = {}",
    binding: {
      kind: "check",
      header: { name: "Legacy", source: "forest", ttlSeconds: 30 },
      sourceId: "forest",
      refs: {},
    },
  });

  assert.ok(db.writeGeneration() > genBefore);
  assert.equal(db.readRules(t0 + 100, "probe").length, 2);
  assert.equal(db.readRules(t0 + 100, "check").length, 1);
  assert.equal(db.readRules(t0 + 100).length, 3);
  assert.equal(localRev.binding.kind, "probe");
  assert.equal(targetRev.binding.kind, "probe");

  assert.equal(db.hasRuleReferenceToNode("address-probe-1", t0 + 49), false);
  assert.equal(db.hasRuleReferenceToNode("address-probe-1", t0 + 50), true);
  assert.equal(
    db.readAddressTarget("address-probe-1", t0 + 50)?.binding.targetAddress
      ?.address,
    "203.0.113.10",
  );

  // Deactivating the blackbox probe closes its active reference window.
  db.activateRule("probes/blackbox.ts", t0 + 150);
  assert.equal(db.hasRuleReferenceToNode("address-probe-1", t0 + 150), false);
  assert.equal(db.readRules(t0 + 150, "probe").length, 1);
});

void it("records probe_evaluations and probe_hours honestly, excludes unknown and failed from availability, and respects exact at cutoff", (t) => {
  assert.equal(probeRawRetentionMs, 365 * day);
  const first = Date.UTC(2025, 0, 1);
  const last = first + 89 * day;
  const at = last + day / 2 + 15 * 60_000;
  const db = openDatabase(":memory:");
  t.after(() => db.close());

  const path = "probes/dns.ts";
  const revision = registerProbe(db, path, first - day);

  const gen0 = db.writeGeneration();
  const samples = [
    [first - 1, "down", undefined],
    [first, "up", { value: 10, unit: { kind: "duration" as const } }],
    [first + 1, "up", { value: "ok" }],
    [first + day - 1, "down", { value: "timeout" }],
    [first + day, "unknown", undefined],
    [last, "down", undefined],
    [last + day / 2 + 5 * 60_000, "up", { value: 12 }],
    // Same UTC hour as `at`, strictly after `at`: must NOT leak into availability at `at`!
    [at + 5 * 60_000, "down", undefined],
  ] as const;

  for (const [observedAt, state, reading] of samples) {
    const inserted = db.recordProbeEvaluation({
      probePath: path,
      trigger: `t:${observedAt}`,
      observedAt,
      revisionId: revision.revisionId,
      outcome: {
        status: "evaluated",
        verdict:
          state === "unknown"
            ? { state: "unknown" }
            : reading === undefined
              ? { state }
              : { state, reading },
      },
    });
    assert.equal(inserted, true);
  }
  assert.equal(db.writeGeneration(), gen0 + samples.length);

  // Duplicate trigger is ignored without double-counting probe_hours.
  const duplicate = db.recordProbeEvaluation({
    probePath: path,
    trigger: `t:${first}`,
    observedAt: first,
    revisionId: revision.revisionId,
    outcome: { status: "evaluated", verdict: { state: "down" } },
  });
  assert.equal(duplicate, false);

  // Failed evaluation is recorded in probe_evaluations but excluded from probe_hours / availability.
  db.recordProbeEvaluation({
    probePath: path,
    trigger: "sweep:fail",
    observedAt: first + 2 * day,
    revisionId: revision.revisionId,
    outcome: {
      status: "failed",
      errorCode: "probe_evaluation_failed",
      error: "boom",
    },
  });

  // Verify probe_hours buckets were populated!
  const hourRows = db.sqlite
    .prepare(
      "SELECT hour_start AS hourStart, up_count AS up, down_count AS down, unknown_count AS unknown FROM probe_hours WHERE probe_path = ? ORDER BY hour_start",
    )
    .all(path) as Array<{
    hourStart: number;
    up: number;
    down: number;
    unknown: number;
  }>;
  assert.ok(hourRows.length >= 4);
  assert.deepEqual(
    { ...hourRows[1] },
    {
      hourStart: first,
      up: 2,
      down: 0,
      unknown: 0,
    },
  );

  const availability = probeAvailabilitySummarySchema.parse(
    db.readProbeAvailability(path, at),
  );
  assert.equal(availability.from, first);
  assert.equal(availability.to, at);
  assert.equal(availability.status, "available");
  assert.deepEqual(availability.counts, { up: 3, down: 2, unknown: 1 });
  assert.equal(
    availability.availability,
    calculateProbeAvailability({ up: 3, down: 2, unknown: 1 }),
  );
  assert.equal(availability.availability, 3 / 5);
  assert.equal(availability.days.length, 90);
  assert.deepEqual(availability.days[0], {
    from: first,
    counts: { up: 2, down: 1, unknown: 0 },
  });
  assert.deepEqual(availability.days[1], {
    from: first + day,
    counts: { up: 0, down: 0, unknown: 1 },
  });
  assert.deepEqual(availability.days[2], {
    from: first + 2 * day,
    counts: { up: 0, down: 0, unknown: 0 },
  });
  assert.deepEqual(availability.days[89], {
    from: last,
    counts: { up: 1, down: 1, unknown: 0 },
  });

  // Unknown-only window yields null availability.
  const unknownOnlyPath = "probes/unknown-only.ts";
  const uRev = registerProbe(db, unknownOnlyPath, first);
  db.recordProbeEvaluation({
    probePath: unknownOnlyPath,
    trigger: "u1",
    observedAt: first + 1000,
    revisionId: uRev.revisionId,
    outcome: { status: "evaluated", verdict: { state: "unknown" } },
  });
  const unknownAvail = db.readProbeAvailability(unknownOnlyPath, first + 2000);
  assert.equal(unknownAvail.availability, null);
  assert.deepEqual(unknownAvail.counts, { up: 0, down: 0, unknown: 1 });

  // Advance past 365-day retention -> old raw evaluations and probe_hours are pruned.
  const future = first + 370 * day;
  db.maintainProbeEvaluations(future);
  const oldPage = probeEvaluationsResponseSchema.parse(
    db.readProbeEvaluations(path, {
      from: first,
      at: first + day,
      now: future,
      limit: 50,
    }),
  );
  assert.equal(oldPage.status, "insufficient");
  assert.equal(oldPage.evaluations.length, 0);
});

void it("supports recent-180 queries, cursor pagination, consecutive failures, and probe_dependencies reverse index", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());

  const t0 = Date.UTC(2025, 0, 1);
  const path = "probes/burst.ts";
  const rev = registerProbe(db, path, t0);

  for (let i = 0; i < 190; i++) {
    const state = i < 185 ? "up" : "down";
    db.recordProbeEvaluation({
      probePath: path,
      trigger: `tick:${String(i).padStart(3, "0")}`,
      observedAt: t0 + i * 1000,
      revisionId: rev.revisionId,
      outcome: {
        status: "evaluated",
        verdict: { state, reading: { value: i } },
      },
    });
  }

  const recent = recentProbeEvaluationsSchema.parse(
    db.readRecentProbeEvaluations(path, t0 + 189_000),
  );
  assert.equal(recent.evaluations.length, recentProbeEvaluationLimit);
  assert.equal(recent.evaluations[0]?.observedAt, t0 + 10_000);
  assert.equal(recent.evaluations.at(-1)?.observedAt, t0 + 189_000);

  assert.equal(db.readConsecutiveProbeFailures(path, t0 + 184_000), 0);
  assert.equal(db.readConsecutiveProbeFailures(path, t0 + 189_000), 5);
  assert.equal(db.readConsecutiveProbeFailures(path, t0 + 187_000), 3);

  const page1 = probeEvaluationsResponseSchema.parse(
    db.readProbeEvaluations(path, {
      from: t0,
      at: t0 + 189_000,
      now: t0 + 189_000,
      limit: 2,
    }),
  );
  assert.equal(page1.evaluations.length, 2);
  assert.equal(page1.evaluations[0]?.observedAt, t0 + 189_000);
  assert.ok(page1.nextCursor);

  const decodedCursor = decodeProbeEvaluationCursor(page1.nextCursor);
  assert.ok(decodedCursor);
  const page2 = probeEvaluationsResponseSchema.parse(
    db.readProbeEvaluations(path, {
      from: t0,
      at: t0 + 189_000,
      now: t0 + 189_000,
      limit: 2,
      cursor: decodedCursor,
    }),
  );
  assert.equal(page2.evaluations[0]?.observedAt, t0 + 187_000);

  const evalId = encodeProbeEvaluationId(t0 + 189_000, "tick:189");
  const single = db.readProbeEvaluation(path, evalId, t0 + 189_000);
  assert.equal(single?.observedAt, t0 + 189_000);
  assert.deepEqual(single?.outcome, {
    status: "evaluated",
    verdict: { state: "down", reading: { value: 189 } },
  });

  // Reverse dependency index and resolved target tracking update writeGeneration and query cleanly.
  const genDeps = db.writeGeneration();
  db.setProbeDependencies(
    path,
    [
      { nodeId: "n00000001", kind: "attr", key: "dns.ok" },
      { nodeId: "n00000001", kind: "metric", key: "dns.rtt_ms" },
    ],
    "n00000002",
  );
  assert.equal(db.writeGeneration(), genDeps + 1);
  assert.equal(db.readProbeTargetId(path), "n00000002");
  assert.equal(db.readProbeDependencies(path).length, 2);
  assert.deepEqual(
    [
      ...db.probesForSignals([
        { nodeId: "n00000001", kind: "attr", key: "dns.ok" },
      ]),
    ],
    [path],
  );
  assert.equal(
    db.probesForSignals([{ nodeId: "n00000002", kind: "attr", key: "dns.ok" }])
      .size,
    0,
  );
  db.removeProbeDependencies(path);
  assert.equal(db.writeGeneration(), genDeps + 2);
  assert.equal(db.readProbeTargetId(path), undefined);
  assert.equal(
    db.probesForSignals([{ nodeId: "n00000001", kind: "attr", key: "dns.ok" }])
      .size,
    0,
  );

  // Mid-hour boundary checks (slice 1/2/3 overlap safety around rawRetainedFrom).
  const path2 = "probes/boundary.ts";
  const rev2 = registerProbe(db, path2, t0);
  const boundaryAt = t0 + 100 * day + 20 * 60_000;
  const nowBoundary = t0 + 365 * day + 10 * day + 45 * 60_000;
  const retainedFrom = nowBoundary - probeRawRetentionMs;
  assert.ok(retainedFrom > t0 + 10 * day);
  db.recordProbeEvaluation({
    probePath: path2,
    trigger: "b1",
    observedAt: retainedFrom + 1000,
    revisionId: rev2.revisionId,
    outcome: { status: "evaluated", verdict: { state: "up" } },
  });
  db.recordProbeEvaluation({
    probePath: path2,
    trigger: "b2",
    observedAt: boundaryAt - hour,
    revisionId: rev2.revisionId,
    outcome: { status: "evaluated", verdict: { state: "down" } },
  });
  const availBoundary = db.readProbeAvailability(
    path2,
    boundaryAt,
    nowBoundary,
  );
  assert.deepEqual(availBoundary.counts, { up: 0, down: 1, unknown: 0 });
});

void it("replaces existing evaluations in-place when replace is true and reverses probe_hours accurately", (t) => {
  const db = openDatabase(":memory:");
  t.after(() => db.close());

  const t0 = Date.UTC(2025, 0, 1);
  const path = "probes/repair.ts";
  const rev = registerProbe(db, path, t0);
  const trigger = JSON.stringify(["envelope", "obs-peer", "env-1"]);

  assert.equal(
    db.recordProbeEvaluation({
      probePath: path,
      trigger,
      observedAt: t0 + 10_000,
      revisionId: rev.revisionId,
      outcome: {
        status: "evaluated",
        verdict: { state: "down", reading: { value: "bad" } },
      },
    }),
    true,
  );
  assert.equal(db.readConsecutiveProbeFailures(path, t0 + 10_000), 1);

  // Without replace, duplicate trigger is ignored.
  assert.equal(
    db.recordProbeEvaluation({
      probePath: path,
      trigger,
      observedAt: t0 + 10_000,
      revisionId: rev.revisionId,
      outcome: {
        status: "evaluated",
        verdict: { state: "up", reading: { value: "ok" } },
      },
    }),
    false,
  );

  // With replace: true, the evaluation updates in-place and reverses probe_hours counts.
  const genBefore = db.writeGeneration();
  assert.equal(
    db.recordProbeEvaluation({
      probePath: path,
      trigger,
      observedAt: t0 + 10_000,
      revisionId: rev.revisionId,
      outcome: {
        status: "evaluated",
        verdict: { state: "up", reading: { value: "ok" } },
      },
      replace: true,
    }),
    true,
  );
  assert.equal(db.writeGeneration(), genBefore + 1);

  const count = db.sqlite
    .prepare(
      "SELECT count(*) AS count FROM probe_evaluations WHERE probe_path = ?",
    )
    .get(path) as { count: number };
  assert.equal(count.count, 1);
  assert.equal(db.readConsecutiveProbeFailures(path, t0 + 10_000), 0);

  const hours = db.sqlite
    .prepare(
      "SELECT up_count AS up, down_count AS down, unknown_count AS unknown FROM probe_hours WHERE probe_path = ?",
    )
    .get(path) as { up: number; down: number; unknown: number };
  assert.deepEqual({ ...hours }, { up: 1, down: 0, unknown: 0 });

  // Evaluate two hours later so hourly bucket reversal across hours is also verified cleanly.
  const avail = db.readProbeAvailability(path, t0 + 2 * 3_600_000);
  assert.deepEqual(avail.counts, { up: 1, down: 0, unknown: 0 });
  assert.equal(avail.availability, 1);

  // Replacing up -> failed decrements up_count cleanly without adding failed to probe_hours.
  db.recordProbeEvaluation({
    probePath: path,
    trigger,
    observedAt: t0 + 10_000,
    revisionId: rev.revisionId,
    outcome: {
      status: "failed",
      errorCode: "probe_evaluation_failed",
      error: "boom",
    },
    replace: true,
  });
  const afterFail = db.readProbeAvailability(path, t0 + 2 * 3_600_000);
  assert.deepEqual(afterFail.counts, { up: 0, down: 0, unknown: 0 });
  assert.equal(afterFail.availability, null);
});

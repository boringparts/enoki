import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { decodeTimelineEventRef, noRuleDependencies } from "@enoki/core";
import { openDatabase, type AlertBinding } from "@enoki/db";

void it("stores alert revisions, dependencies, runtime activeSince state, and transitions integrated into timeline", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-alert-store-"));
  const dbPath = join(dir, "center.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const db = openDatabase(dbPath);
  t.after(() => db.close());

  const gen0 = db.writeGeneration();
  const binding: AlertBinding = {
    kind: "alert",
    header: {
      scope: "node",
      title: "High temperature",
      description: "CPU temp over threshold",
      debounce: 2,
      ttlSeconds: 300,
    },
    dependencies: { ...noRuleDependencies, probes: true },
  };
  const rev1 = db.activateRule("alerts/cpu-temp.ts", 1_000, {
    path: "alerts/cpu-temp.ts",
    source: "export default {}",
    hash: "h1",
    javascript: "export default {}",
    binding,
  })!;
  assert.equal(db.writeGeneration(), gen0 + 1);
  assert.equal(db.readRules(1_000, "alert").length, 1);
  assert.equal(
    db.readRuleAt("alerts/cpu-temp.ts", 1_000, "alert")?.revisionId,
    rev1.revisionId,
  );
  assert.equal(
    db.readRuleRevision(rev1.revisionId, "alert")?.binding.dependencies?.probes,
    true,
  );
  assert.equal(db.readRuleRevision(rev1.revisionId, "probe"), undefined);

  const genBeforeDeps = db.writeGeneration();
  db.setAlertDependencies("alerts/cpu-temp.ts", [
    { nodeId: "*", kind: "metric", key: "sys.temp_c" },
    { nodeId: "", kind: "probe", key: "dns-vip" },
  ]);
  assert.equal(db.writeGeneration(), genBeforeDeps + 1);
  assert.deepEqual(
    [
      ...db.alertsForSignals([
        { nodeId: "n00000001", kind: "metric", key: "sys.temp_c" },
      ]),
    ],
    ["alerts/cpu-temp.ts"],
  );
  assert.deepEqual(
    [...db.alertsForSignals([{ nodeId: "", kind: "probe", key: "dns-vip" }])],
    ["alerts/cpu-temp.ts"],
  );

  // Write runtime + active alert and check ordering & writeGeneration increment.
  const genBeforeRuntime = db.writeGeneration();
  db.writeAlertRuntime({
    alertKey: "alerts/cpu-temp.ts",
    subjectNodeId: "n00000001",
    alertKind: "custom",
    scope: "node",
    title: "High temperature",
    description: "CPU temp over threshold",
    revisionId: rev1.revisionId,
    runtime: {
      confirmed: {
        revisionId: rev1.revisionId,
        verdict: {
          state: "warning",
          reading: { value: 82, unit: { kind: "celsius" } },
        },
        confirmedAt: 2_000,
      },
      latest: {
        state: "warning",
        reading: { value: 82, unit: { kind: "celsius" } },
      },
      pendingCount: 0,
      activeSince: 2_000,
      lastObservationAt: 2_000,
      lastEvaluatedAt: 2_000,
    },
  });
  db.writeAlertRuntime({
    alertKey: "builtin:node-offline",
    subjectNodeId: "n00000002",
    alertKind: "builtin",
    scope: "node",
    title: "节点失联",
    description: "offline",
    revisionId: 0,
    runtime: {
      confirmed: {
        revisionId: 0,
        verdict: { state: "critical", reading: { value: "offline" } },
        confirmedAt: 1_500,
      },
      latest: { state: "critical", reading: { value: "offline" } },
      pendingCount: 0,
      activeSince: 1_500,
      lastObservationAt: 1_500,
      lastEvaluatedAt: 2_000,
    },
  });
  assert.equal(db.writeGeneration(), genBeforeRuntime + 2);

  const activeAll = db.readActiveAlerts();
  assert.equal(activeAll.length, 2);
  assert.equal(activeAll[0]!.alertId, "builtin:node-offline");
  assert.equal(activeAll[0]!.severity, "critical");
  assert.equal(activeAll[1]!.alertId, "cpu-temp");
  assert.equal(activeAll[1]!.activatedAt, 1_000);
  assert.equal(activeAll[1]!.activeSince, 2_000);

  assert.equal(db.readActiveAlerts({ severity: "warning" }).length, 1);
  assert.equal(db.readActiveAlerts({ nodeId: "n00000002" }).length, 1);

  const stored = db.readAlertRuntime("alerts/cpu-temp.ts", "n00000001");
  assert.equal(stored?.activeSince, 2_000);
  assert.equal(stored?.confirmed?.verdict.state, "warning");

  // Record transition events & suppressedReason update, then query timeline & readTimelineEvent.
  const genBeforeTransition = db.writeGeneration();
  const ev = db.recordAlertTransition({
    observedAt: 2_000,
    alertKey: "alerts/cpu-temp.ts",
    alertKind: "custom",
    scope: "node",
    title: "High temperature",
    subjectNodeId: "n00000001",
    previousRevisionId: rev1.revisionId,
    revisionId: rev1.revisionId,
    fromState: "ok",
    toState: "warning",
    cause: "realityChange",
    reading: { value: 82, unit: { kind: "celsius" } },
    activeSince: 2_000,
  });
  assert.match(ev.eventId, /^alert-transition-1$/u);
  assert.equal(db.writeGeneration(), genBeforeTransition + 1);

  assert.equal(
    db.updateAlertTransitionSuppressedReason(ev.eventId, "quiet hours"),
    true,
  );
  assert.equal(db.writeGeneration(), genBeforeTransition + 2);

  const timeline = db.queryTimeline({
    from: 0,
    at: 3_000,
    limit: 10,
    kind: "transitionEvent",
    alertId: "cpu-temp",
  });
  assert.equal(timeline.events.length, 1);
  const entry = timeline.events[0]!;
  assert.equal(entry.kind, "transitionEvent");
  if (entry.kind === "transitionEvent" && "alertKey" in entry) {
    assert.equal(entry.suppressedReason, "quiet hours");
    assert.equal(entry.activeSince, 2_000);
  } else {
    assert.fail("expected alert transition event");
  }

  const decoded = decodeTimelineEventRef(ev.eventId);
  assert.ok(decoded);
  const detail = db.readTimelineEvent(decoded, 3_000);
  assert.ok(detail);
  assert.equal(detail.eventRef, ev.eventId);

  db.removeAlertRuntimesForKey("alerts/cpu-temp.ts");
  db.removeAlertDependencies("alerts/cpu-temp.ts");
  assert.equal(db.readActiveAlerts({ severity: "warning" }).length, 0);
});

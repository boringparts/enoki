import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { noRuleDependencies } from "@enoki/core";
import { openDatabase } from "@enoki/db";

void it("stores named sinks with redacted summaries, isolated secret lookup, and cleans pending items on delete", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-notif-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(join(dir, "center.db"));
  t.after(() => db.close());

  const gen0 = db.writeGeneration();
  const smtpSummary = db.upsertNotificationSink(
    "ops-email",
    {
      kind: "smtp",
      host: "smtp.example.test",
      port: 587,
      security: "starttls",
      auth: { username: "bot-user", password: "bot-password-secret" },
      from: "alerts@example.test",
      to: ["ops@example.test"],
    },
    1_000,
  );
  assert.equal(db.writeGeneration(), gen0 + 1);
  assert.equal(smtpSummary.kind, "smtp");
  assert.ok(!JSON.stringify(smtpSummary).includes("bot-password-secret"));
  assert.ok(!JSON.stringify(smtpSummary).includes("bot-user"));

  const webhookSummary = db.upsertNotificationSink(
    "pager-hook",
    {
      kind: "webhook",
      url: "https://user:pass@hooks.example.test/services/SECRET_TOKEN?api_key=abc",
      bearerToken: "bearer-secret",
      secret: "hmac-secret",
      headers: { "X-Secret": "header-secret" },
    },
    2_000,
  );
  assert.equal(db.writeGeneration(), gen0 + 2);
  assert.equal(webhookSummary.kind, "webhook");
  if (webhookSummary.kind === "webhook") {
    assert.equal(webhookSummary.target, "https://hooks.example.test");
  }

  // Upserting preserves createdAt and updates updatedAt.
  const updatedSmtp = db.upsertNotificationSink(
    "ops-email",
    {
      kind: "smtp",
      host: "smtp2.example.test",
      port: 465,
      security: "tls",
      from: "alerts@example.test",
      to: ["ops@example.test", "oncall@example.test"],
      rejectUnauthorized: false,
    },
    3_000,
  );
  assert.equal(updatedSmtp.createdAt, 1_000);
  assert.equal(updatedSmtp.updatedAt, 3_000);

  const list = db.listNotificationSinks();
  assert.deepEqual(
    list.map((s) => s.name),
    ["ops-email", "pager-hook"],
  );
  for (const leaked of [
    "bearer-secret",
    "hmac-secret",
    "header-secret",
    "SECRET_TOKEN",
    "api_key=abc",
  ]) {
    assert.ok(!JSON.stringify(list).includes(leaked));
  }

  const deliveryConfig = db.readNotificationSinkForDelivery("pager-hook");
  assert.equal(deliveryConfig?.config.kind, "webhook");
  if (deliveryConfig?.config.kind === "webhook") {
    assert.equal(deliveryConfig.config.bearerToken, "bearer-secret");
  }

  // Enqueue outbox & repeat for pager-hook, then delete pager-hook and verify cleanup.
  db.enqueueNotificationOutbox({
    sinkName: "pager-hook",
    transitionId: "alert-transition-1",
    alertKey: "alerts/a.ts",
    subjectNodeId: "n1",
    action: "open",
    payloadJson: "{}",
    idempotencyKey: "t1:pager-hook",
    nextAttemptAt: 3_000,
    createdAt: 3_000,
  });
  db.upsertNotificationRepeat({
    alertKey: "alerts/a.ts",
    subjectNodeId: "n1",
    activeSince: 1_000,
    sinks: ["ops-email", "pager-hook"],
    repeatMinutes: 15,
    nextRepeatAt: 903_000,
    lastEventJson: "{}",
    updatedAt: 3_000,
  });

  assert.equal(db.deleteNotificationSink("pager-hook"), true);
  assert.equal(db.deleteNotificationSink("pager-hook"), false);
  assert.equal(db.readNotificationOutboxStats().pendingCount, 0);
  const dueRepeats = db.readDueNotificationRepeats(1_000_000);
  assert.equal(dueRepeats.length, 1);
  assert.deepEqual(dueRepeats[0]?.sinks, ["ops-email"]);
});

void it("persists incident threads, outbox exponential backoff, repeats, and current-only policy without altering rule_revisions", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-notif-threads-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(join(dir, "center.db"));
  t.after(() => db.close());

  // Thread chaining per (incident, sinkName) for incident 1 (activeSince = 1_000).
  const openHeaders = db.allocateNotificationMessageHeaders({
    alertKey: "alerts/cpu.ts",
    subjectNodeId: "n1",
    activeSince: 1_000,
    sinkName: "ops-email",
    domainHint: "enoki.test",
    now: 1_000,
    advanceSmtpThread: true,
  });
  assert.ok(openHeaders.messageId);
  assert.equal(openHeaders.threadRootId, openHeaders.messageId);
  assert.equal(openHeaders.inReplyTo, undefined);
  assert.deepEqual(openHeaders.references, []);

  // Second SMTP sink starts its own clean independent thread without cross-referencing ops-email.
  const nocOpenHeaders = db.allocateNotificationMessageHeaders({
    alertKey: "alerts/cpu.ts",
    subjectNodeId: "n1",
    activeSince: 1_000,
    sinkName: "noc-email",
    domainHint: "noc.test",
    now: 1_500,
    advanceSmtpThread: true,
  });
  assert.ok(nocOpenHeaders.messageId);
  assert.notEqual(nocOpenHeaders.threadRootId, openHeaders.threadRootId);
  assert.equal(nocOpenHeaders.inReplyTo, undefined);
  assert.deepEqual(nocOpenHeaders.references, []);

  const escalateHeaders = db.allocateNotificationMessageHeaders({
    alertKey: "alerts/cpu.ts",
    subjectNodeId: "n1",
    activeSince: 1_000,
    sinkName: "ops-email",
    domainHint: "enoki.test",
    now: 2_000,
    advanceSmtpThread: true,
  });
  assert.notEqual(escalateHeaders.messageId, openHeaders.messageId);
  assert.equal(escalateHeaders.threadRootId, openHeaders.threadRootId);
  assert.equal(escalateHeaders.inReplyTo, openHeaders.messageId);
  assert.deepEqual(escalateHeaders.references, [openHeaders.messageId]);

  const recoverHeaders = db.allocateNotificationMessageHeaders({
    alertKey: "alerts/cpu.ts",
    subjectNodeId: "n1",
    activeSince: 1_000,
    sinkName: "ops-email",
    domainHint: "enoki.test",
    now: 3_000,
    advanceSmtpThread: true,
  });
  assert.equal(recoverHeaders.threadRootId, openHeaders.threadRootId);
  assert.equal(recoverHeaders.inReplyTo, escalateHeaders.messageId);
  assert.deepEqual(recoverHeaders.references, [
    openHeaders.messageId,
    escalateHeaders.messageId,
  ]);

  const nocRecoverHeaders = db.allocateNotificationMessageHeaders({
    alertKey: "alerts/cpu.ts",
    subjectNodeId: "n1",
    activeSince: 1_000,
    sinkName: "noc-email",
    domainHint: "noc.test",
    now: 3_000,
    advanceSmtpThread: true,
  });
  assert.equal(nocRecoverHeaders.threadRootId, nocOpenHeaders.threadRootId);
  assert.equal(nocRecoverHeaders.inReplyTo, nocOpenHeaders.messageId);
  assert.deepEqual(nocRecoverHeaders.references, [nocOpenHeaders.messageId]);

  // New incident at activeSince = 5_000 starts a fresh thread root.
  const nextIncident = db.allocateNotificationMessageHeaders({
    alertKey: "alerts/cpu.ts",
    subjectNodeId: "n1",
    activeSince: 5_000,
    sinkName: "ops-email",
    domainHint: "enoki.test",
    now: 5_000,
    advanceSmtpThread: true,
  });
  assert.notEqual(nextIncident.threadRootId, openHeaders.threadRootId);
  assert.equal(nextIncident.inReplyTo, undefined);

  // Outbox idempotency, failure attempts/nextAttemptAt, and completion.
  const first = db.enqueueNotificationOutbox({
    sinkName: "ops-email",
    transitionId: "alert-transition-10",
    alertKey: "alerts/cpu.ts",
    subjectNodeId: "n1",
    action: "open",
    payloadJson: '{"ok":true}',
    messageId: openHeaders.messageId,
    threadRootId: openHeaders.threadRootId,
    threadReferences: [],
    idempotencyKey: "t10:ops-email",
    nextAttemptAt: 1_000,
    createdAt: 1_000,
  });
  assert.equal(first.inserted, true);
  const dup = db.enqueueNotificationOutbox({
    sinkName: "ops-email",
    transitionId: "alert-transition-10",
    alertKey: "alerts/cpu.ts",
    subjectNodeId: "n1",
    action: "open",
    payloadJson: '{"ok":true}',
    idempotencyKey: "t10:ops-email",
    nextAttemptAt: 1_000,
    createdAt: 1_000,
  });
  assert.equal(dup.inserted, false);

  assert.equal(db.readDueNotificationOutbox(999).length, 0);
  const due1 = db.readDueNotificationOutbox(1_000);
  assert.equal(due1.length, 1);
  db.markNotificationOutboxFailed(due1[0]!.id, "ECONNREFUSED", 2_000);
  assert.equal(db.readDueNotificationOutbox(1_500).length, 0);
  const due2 = db.readDueNotificationOutbox(2_000);
  assert.equal(due2.length, 1);
  assert.equal(due2[0]!.attempts, 1);
  assert.equal(due2[0]!.lastError, "ECONNREFUSED");
  db.markNotificationOutboxDelivered(due2[0]!.id, 2_010);
  assert.equal(db.readDueNotificationOutbox(10_000).length, 0);
  assert.equal(db.readNotificationOutboxStats().pendingCount, 0);

  // Notification repeats lifecycle.
  db.upsertNotificationRepeat({
    alertKey: "alerts/cpu.ts",
    subjectNodeId: "n1",
    activeSince: 5_000,
    sinks: ["ops-email"],
    repeatMinutes: 10,
    nextRepeatAt: 605_000,
    lastEventJson: '{"action":"open"}',
    updatedAt: 5_000,
  });
  assert.equal(db.readDueNotificationRepeats(604_999).length, 0);
  const r1 = db.readDueNotificationRepeats(605_000);
  assert.equal(r1.length, 1);
  assert.equal(r1[0]?.repeatSeq, 0);
  db.advanceNotificationRepeat("alerts/cpu.ts", "n1", 1_205_000, 605_000);
  const r2 = db.readDueNotificationRepeats(1_205_000);
  assert.equal(r2[0]?.repeatSeq, 1);
  db.clearNotificationRepeat("alerts/cpu.ts", "n1");
  assert.equal(db.readDueNotificationRepeats(9_999_999).length, 0);

  // Current-only notification policy never writes to rule_revisions.
  const genBeforePolicy = db.writeGeneration();
  db.setNotificationPolicy(
    {
      source: "export default { route() { return { sinks: [] }; } };",
      hash: "b".repeat(64),
      javascript: "exports.default = { route() { return { sinks: [] }; } };",
      dependencies: noRuleDependencies,
    },
    7_000,
  );
  assert.equal(db.writeGeneration(), genBeforePolicy + 1);
  assert.equal(db.readNotificationPolicy()?.hash, "b".repeat(64));
  const revCount = (
    db.sqlite.prepare("SELECT count(*) AS count FROM rule_revisions").get() as {
      count: number;
    }
  ).count;
  assert.equal(revCount, 0);
  // Deleting policy clears stale notification_repeats.
  db.upsertNotificationRepeat({
    alertKey: "alerts/cpu.ts",
    subjectNodeId: "n1",
    activeSince: 6_000,
    sinks: ["ops-email"],
    repeatMinutes: 5,
    nextRepeatAt: 306_000,
    lastEventJson: '{"action":"open"}',
    updatedAt: 7_000,
  });
  assert.equal(db.readDueNotificationRepeats(400_000).length, 1);
  db.setNotificationPolicy(undefined, 8_000);
  assert.equal(db.readNotificationPolicy(), undefined);
  assert.equal(db.readDueNotificationRepeats(400_000).length, 0);

  // Incident severity lifecycle tracks peakSeverity across critical -> warning -> close.
  const inc1 = db.openNotificationIncident({
    alertKey: "alerts/cpu.ts",
    subjectNodeId: "n1",
    activeSince: 10_000,
    severity: "critical",
    updatedAt: 10_000,
  });
  assert.equal(inc1.peakSeverity, "critical");
  const deesc = db.updateNotificationIncidentSeverity({
    alertKey: "alerts/cpu.ts",
    subjectNodeId: "n1",
    activeSince: 10_000,
    severity: "warning",
    updatedAt: 11_000,
  });
  assert.equal(deesc?.lastActiveSeverity, "warning");
  assert.equal(deesc?.peakSeverity, "critical");
  const closed = db.closeNotificationIncident({
    alertKey: "alerts/cpu.ts",
    subjectNodeId: "n1",
    activeSince: 10_000,
    closedAt: 12_000,
  });
  assert.equal(closed?.peakSeverity, "critical");
  assert.equal(closed?.closedAt, 12_000);
});

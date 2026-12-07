import assert from "node:assert/strict";
import { it } from "node:test";

import {
  isLoopbackSmtpHost,
  notificationPolicyDecisionSchema,
  notificationPolicyPath,
  notificationSinkConfigSchema,
  notificationSinkListResponseSchema,
  notificationSinkNameSchema,
  notificationSinkSummarySchema,
  notificationWebhookPayloadSchema,
  redactNotificationSink,
  rulePathSchema,
  workspacePushResultSchema,
} from "@enoki/core";

void it("validates notification sink names, SMTP/webhook configs, and header injection guards", () => {
  for (const valid of ["a", "ops-email", "pager-1", "a".repeat(64)]) {
    assert.equal(
      notificationSinkNameSchema.safeParse(valid).success,
      true,
      valid,
    );
  }
  for (const invalid of [
    "",
    "-ops",
    "1ops",
    "Ops",
    "ops_email",
    "ops/email",
    "ops.email",
    "a".repeat(65),
  ]) {
    assert.equal(
      notificationSinkNameSchema.safeParse(invalid).success,
      false,
      invalid,
    );
  }

  const smtp = notificationSinkConfigSchema.parse({
    kind: "smtp",
    host: "smtp.example.test",
    port: 587,
    security: "starttls",
    auth: { username: "enoki-bot", password: "super-secret-password" },
    from: "Enoki Alerts <alerts@example.test>",
    to: ["oncall@example.test", "Backup <backup@example.test>"],
  });
  assert.equal(smtp.kind, "smtp");

  const webhook = notificationSinkConfigSchema.parse({
    kind: "webhook",
    url: "https://user:pass@hooks.example.test:8443/services/T123/SECRET_PATH?token=query-secret#frag",
    headers: { "X-Custom-Key": "header-secret-val" },
    bearerToken: "bearer-secret-token",
    secret: "hmac-secret-key",
  });
  assert.equal(webhook.kind, "webhook");

  for (const loopbackHost of [
    "127.0.0.1",
    "127.0.0.42",
    "localhost",
    "::1",
    "[::1]",
  ]) {
    assert.equal(isLoopbackSmtpHost(loopbackHost), true, loopbackHost);
    assert.equal(
      notificationSinkConfigSchema.safeParse({
        kind: "smtp",
        host: loopbackHost,
        port: 2525,
        security: "none",
        from: "a@b.test",
        to: ["c@d.test"],
      }).success,
      true,
      `Expected security: "none" to be accepted on loopback ${loopbackHost}`,
    );
  }
  assert.equal(isLoopbackSmtpHost("10.77.0.3"), false);
  assert.equal(isLoopbackSmtpHost("smtp.example.test"), false);
  assert.equal(isLoopbackSmtpHost("[localhost]"), false);
  assert.equal(isLoopbackSmtpHost("[127.0.0.1]"), false);

  for (const badConfig of [
    {
      kind: "smtp",
      host: "[localhost]",
      port: 2525,
      security: "none",
      from: "a@b.test",
      to: ["c@d.test"],
    },
    {
      kind: "smtp",
      host: "[127.0.0.1]",
      port: 2525,
      security: "tls",
      from: "a@b.test",
      to: ["c@d.test"],
    },
    {
      kind: "smtp",
      host: "[localhost]",
      port: 465,
      security: "tls",
      from: "a@b.test",
      to: ["c@d.test"],
    },
    {
      kind: "smtp",
      host: "10.77.0.3",
      port: 2525,
      security: "none",
      from: "a@b.test",
      to: ["c@d.test"],
    },
    {
      kind: "smtp",
      host: "smtp.example.test\r\nRCPT TO:bad",
      port: 587,
      security: "starttls",
      from: "a@b.test",
      to: ["c@d.test"],
    },
    {
      kind: "smtp",
      host: "smtp.example.test",
      port: 70_000,
      security: "tls",
      from: "a@b.test",
      to: ["c@d.test"],
    },
    {
      kind: "smtp",
      host: "smtp.example.test",
      port: 465,
      security: "tls",
      from: "a@b.test\nBcc: evil@x.test",
      to: ["c@d.test"],
    },
    {
      kind: "smtp",
      host: "127.0.0.1",
      port: 25,
      security: "none",
      from: "a@b.test",
      to: [],
    },
    {
      kind: "smtp",
      host: "127.0.0.1",
      port: 25,
      security: "none",
      from: "not-an-email",
      to: ["c@d.test"],
    },
    {
      kind: "smtp",
      host: "smtp.example.test",
      port: 25,
      security: "tls",
      auth: { username: "u", password: "bad\npassword" },
      from: "a@b.test",
      to: ["c@d.test"],
    },
    {
      kind: "webhook",
      url: "ftp://hooks.example.test/hook",
    },
    {
      kind: "webhook",
      url: "https://hooks.example.test/hook",
      headers: { "Bad Header": "v" },
    },
    {
      kind: "webhook",
      url: "https://hooks.example.test/hook",
      headers: { "X-Ok": "bad\r\nInjected: yes" },
    },
    {
      kind: "webhook",
      url: "https://hooks.example.test/hook",
      extra: true,
    },
  ]) {
    assert.equal(
      notificationSinkConfigSchema.safeParse(badConfig).success,
      false,
      JSON.stringify(badConfig),
    );
  }
});

void it("redacts all SMTP and webhook secrets from summaries", () => {
  const smtpSummary = notificationSinkSummarySchema.parse(
    redactNotificationSink({
      name: "ops-email",
      config: {
        kind: "smtp",
        host: "mail.example.test",
        port: 465,
        security: "tls",
        auth: {
          username: "secret-smtp-user",
          password: "secret-smtp-password",
        },
        from: "alerts@example.test",
        to: ["ops@example.test", "noc@example.test"],
        rejectUnauthorized: false,
      },
      createdAt: 1_000,
      updatedAt: 2_000,
    }),
  );
  const smtpJson = JSON.stringify(smtpSummary);
  assert.ok(!smtpJson.includes("secret-smtp-user"));
  assert.ok(!smtpJson.includes("secret-smtp-password"));
  assert.equal(smtpSummary.kind, "smtp");
  if (smtpSummary.kind === "smtp") {
    assert.equal(smtpSummary.target, "mail.example.test:465");
    assert.equal(smtpSummary.hasAuth, true);
    assert.equal(smtpSummary.recipientCount, 2);
    assert.equal(smtpSummary.rejectUnauthorized, false);
  }

  const webhookSummary = notificationSinkSummarySchema.parse(
    redactNotificationSink({
      name: "pager-hook",
      config: {
        kind: "webhook",
        url: "https://user-cred:pass-cred@hooks.example.test:8443/services/T123/SECRET_PATH?token=query-secret#frag",
        headers: { "X-Secret-Header": "header-secret-value" },
        bearerToken: "bearer-secret-token",
        secret: "hmac-secret-value",
      },
      createdAt: 3_000,
      updatedAt: 4_000,
    }),
  );
  const webhookJson = JSON.stringify(webhookSummary);
  for (const leaked of [
    "user-cred",
    "pass-cred",
    "SECRET_PATH",
    "query-secret",
    "frag",
    "X-Secret-Header",
    "header-secret-value",
    "bearer-secret-token",
    "hmac-secret-value",
  ]) {
    assert.ok(!webhookJson.includes(leaked), `Secret leaked: ${leaked}`);
  }
  assert.equal(webhookSummary.kind, "webhook");
  if (webhookSummary.kind === "webhook") {
    assert.equal(webhookSummary.target, "https://hooks.example.test:8443");
    assert.equal(webhookSummary.hasHeaders, true);
    assert.equal(webhookSummary.hasBearerToken, true);
    assert.equal(webhookSummary.hasSecret, true);
  }

  const list = notificationSinkListResponseSchema.parse({
    sinks: [smtpSummary, webhookSummary],
  });
  assert.equal(list.sinks.length, 2);
});

void it("validates notifications.ts workspace paths, policy decisions, and webhook payloads", () => {
  assert.equal(notificationPolicyPath, "notifications.ts");
  assert.equal(rulePathSchema.safeParse("notifications.ts").success, true);
  assert.equal(rulePathSchema.safeParse("other.ts").success, false);
  assert.equal(
    rulePathSchema.safeParse("alerts/notifications.ts").success,
    true,
  );
  assert.equal(rulePathSchema.safeParse("sub/notifications.ts").success, false);

  assert.deepEqual(
    notificationPolicyDecisionSchema.parse({
      kind: "route",
      sinks: ["ops-email"],
      repeatMinutes: 30,
    }),
    { kind: "route", sinks: ["ops-email"], repeatMinutes: 30 },
  );
  assert.deepEqual(
    notificationPolicyDecisionSchema.parse({
      kind: "suppress",
      reason: "  upstream-offline  ",
    }),
    { kind: "suppress", reason: "upstream-offline" },
  );
  assert.equal(
    notificationPolicyDecisionSchema.safeParse({
      kind: "suppress",
      reason: "   ",
    }).success,
    false,
  );

  const preview = workspacePushResultSchema.parse({
    state: {
      version: 1,
      hashes: { "notifications.ts": "a".repeat(64) },
    },
    at: 1_000,
    changes: [
      {
        path: "notifications.ts",
        before: null,
        after: {
          decision: {
            kind: "route",
            sinks: ["ops-email"],
            repeatMinutes: 60,
          },
        },
        measurement: { steps: 16, durationMs: 0.4 },
      },
    ],
    warnings: [],
    changedWarnings: false,
  });
  assert.equal(preview.changes[0]?.path, "notifications.ts");

  const payload = notificationWebhookPayloadSchema.parse({
    kind: "alertNotification",
    action: "open",
    transitionId: "alert-transition-1",
    observedAt: 10_000,
    alertKey: "builtin:node-offline",
    alertId: "builtin:node-offline",
    alertKind: "builtin",
    scope: "node",
    title: "节点失联",
    severity: "critical",
    fromState: "ok",
    toState: "critical",
    cause: "realityChange",
    subjectNodeId: "n00000001",
    subjectTitle: "router",
    reading: { value: "offline" },
    formattedReading: "offline",
    activeSince: 10_000,
    durationMs: 0,
    threadId: "<enoki-1@enoki.local>",
  });
  assert.equal(payload.action, "open");
});

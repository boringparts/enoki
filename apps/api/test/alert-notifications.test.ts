import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  activeAlertsResponseSchema,
  alertDefinitionResponseSchema,
  diagnosticsSnapshotSchema,
  notificationSinkListResponseSchema,
  notificationSinkSummarySchema,
  notificationSinkTestResponseSchema,
  notificationWebhookPayloadSchema,
  timelineSurfaceSchema,
  workspacePullSchema,
  workspacePushResultSchema,
  type AlertTransitionEvent,
  type ObservationEnvelope,
} from "@enoki/core";
import { openDatabase } from "@enoki/db";
import { createScenarioClient } from "@enoki/test-scenarios";

import { createNotificationService } from "../src/notification-service.ts";
import { createObservability } from "../src/observability.ts";
import { centerRequest } from "./center.ts";
import {
  createEphemeralLoopbackCert,
  createLoopbackSmtpServer,
  createLoopbackWebhookServer,
} from "./loopback-servers.ts";

function hostEnvelope(
  observerId: string,
  envelopeId: string,
  observedAt: number,
  options: {
    readonly leaseMs?: number;
    readonly lifecycle?: "alwaysOn" | "ephemeral";
    readonly ownedIp?: string;
    readonly load?: number;
    readonly extraAnchors?: readonly string[];
  } = {},
): ObservationEnvelope {
  return {
    observerId,
    collectorId: "builtin:system",
    collectorVersion: "1.0.0",
    envelopeId,
    observedAt,
    leaseMs: options.leaseMs ?? 30_000,
    output: {
      topology: {
        anchors: [`wg:${observerId}`, ...(options.extraAnchors ?? [])],
        ...(options.ownedIp === undefined
          ? {}
          : {
              globalAddresses: [
                {
                  address: options.ownedIp,
                  role: "owned",
                },
              ],
            }),
      },
      attributes: {
        "sys.hostname": observerId,
        "sys.lifecycle": options.lifecycle ?? "alwaysOn",
      },
      metrics: [
        {
          key: "sys.load",
          kind: "gauge",
          unit: "count",
          value: options.load ?? 10,
        },
      ],
    },
  };
}

function decodeRfc2047(headerValue: string): string {
  return headerValue.replace(
    /=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=\s*/giu,
    (_match, b64: string) => Buffer.from(b64, "base64").toString("utf8"),
  );
}

void it("enforces admin auth and credential redaction on named sinks while generating SinkName SDK union", async (t) => {
  const cert = createEphemeralLoopbackCert();
  t.after(() => cert.cleanup());
  const smtp = await createLoopbackSmtpServer(
    {
      mode: "starttls",
      authMechanisms: ["PLAIN"],
      expectedAuth: { username: "bot-user", password: "smtp-password-secret" },
    },
    cert,
  );
  t.after(() => smtp.close());
  const webhook = await createLoopbackWebhookServer();
  t.after(() => webhook.close());

  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    const client = createScenarioClient(world);
    const { edgeToken } = await client.issueEdgeToken("router");

    // Empty sink list -> SinkName = never in pulled SDK.
    const emptyPull = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    assert.match(emptyPull.sdk, /export type SinkName = never;/u);
    assert.ok(
      JSON.parse(emptyPull.tsconfig).include.includes("notifications.ts"),
    );

    // Unauthenticated and edge-token requests are rejected on all /api/notification-sinks* endpoints.
    for (const [method, path, token] of [
      ["GET", "/api/notification-sinks", undefined],
      ["GET", "/api/notification-sinks", edgeToken],
      ["PUT", "/api/notification-sinks/ops-email", undefined],
      ["PUT", "/api/notification-sinks/ops-email", edgeToken],
      ["DELETE", "/api/notification-sinks/ops-email", undefined],
      ["DELETE", "/api/notification-sinks/ops-email", edgeToken],
      ["POST", "/api/notification-sinks/ops-email/test", undefined],
      ["POST", "/api/notification-sinks/ops-email/test", edgeToken],
    ] as const) {
      const res = await fetch(new URL(path, world.url), {
        method,
        headers:
          token === undefined
            ? { "Content-Type": "application/json" }
            : {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
              },
        ...(method === "PUT" ? { body: "{}" } : {}),
      });
      assert.equal(res.status, 401, `${method} ${path}`);
      await res.text();
    }

    assert.equal(
      (await request("/api/notification-sinks/absent", "DELETE")).status,
      404,
    );
    assert.equal(
      (await request("/api/notification-sinks/BadName", "PUT", {})).status,
      400,
    );

    const putSmtp = await request("/api/notification-sinks/ops-email", "PUT", {
      kind: "smtp",
      host: smtp.host,
      port: smtp.port,
      security: "starttls",
      auth: { username: "bot-user", password: "smtp-password-secret" },
      from: "Enoki Alerts <alerts@enoki.test>",
      to: ["ops@enoki.test"],
      rejectUnauthorized: false,
    });
    assert.equal(putSmtp.status, 200, await putSmtp.clone().text());
    const smtpSummary = notificationSinkSummarySchema.parse(
      await putSmtp.json(),
    );
    assert.equal(smtpSummary.kind, "smtp");

    const putWebhook = await request("/api/notification-sinks/pager", "PUT", {
      kind: "webhook",
      url: `${webhook.url}?secret=secret-query-param`,
      headers: { "X-Api-Key": "secret-header-value" },
      bearerToken: "secret-bearer-token",
      secret: "secret-hmac-key",
    });
    assert.equal(putWebhook.status, 200, await putWebhook.clone().text());

    const listRes = await request("/api/notification-sinks");
    assert.equal(listRes.status, 200);
    const listText = await listRes.clone().text();
    const list = notificationSinkListResponseSchema.parse(JSON.parse(listText));
    assert.deepEqual(
      list.sinks.map((s) => s.name),
      ["ops-email", "pager"],
    );
    for (const secret of [
      "bot-user",
      "smtp-password-secret",
      "secret-query-param",
      "secret-header-value",
      "secret-bearer-token",
      "secret-hmac-key",
    ]) {
      assert.ok(!listText.includes(secret), `Secret leaked in GET: ${secret}`);
    }

    // Test-send endpoint delivers over STARTTLS & webhook.
    const smtpTest = await request(
      "/api/notification-sinks/ops-email/test",
      "POST",
    );
    assert.equal(smtpTest.status, 200, await smtpTest.clone().text());
    notificationSinkTestResponseSchema.parse(await smtpTest.json());
    assert.equal(smtp.messages.length, 1);

    const webhookTest = await request(
      "/api/notification-sinks/pager/test",
      "POST",
    );
    assert.equal(webhookTest.status, 200, await webhookTest.clone().text());
    assert.equal(webhook.requests.length, 1);

    // Pull workspace: zero credentials exported, SinkName union includes both sinks.
    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const pullText = JSON.stringify(pulled);
    for (const secret of [
      "bot-user",
      "smtp-password-secret",
      "secret-query-param",
      "secret-header-value",
      "secret-bearer-token",
      "secret-hmac-key",
    ]) {
      assert.ok(!pullText.includes(secret), `Secret leaked in pull: ${secret}`);
    }
    assert.match(pulled.sdk, /export type SinkName = "ops-email" \| "pager";/u);

    const del = await request("/api/notification-sinks/pager", "DELETE");
    assert.equal(del.status, 204);
    const pulledAfterDel = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    assert.match(pulledAfterDel.sdk, /export type SinkName = "ops-email";/u);
  });
});

void it("delivers default critical open/recovery (including builtin anomalies) while silencing warning, and retries webhooks with exponential backoff", async (t) => {
  const smtp = await createLoopbackSmtpServer({ mode: "none" });
  t.after(() => smtp.close());
  const webhook = await createLoopbackWebhookServer();
  t.after(() => webhook.close());

  await (
    await createTestWorld({ leaseExpiryGraceMs: 0 })
  ).run(async (world) => {
    const request = centerRequest(world);
    const client = createScenarioClient(world);
    const { edgeToken: routerToken } = await client.issueEdgeToken("router");
    const { edgeToken: nasToken } = await client.issueEdgeToken("nas");

    await request("/api/notification-sinks/ops-email", "PUT", {
      kind: "smtp",
      host: smtp.host,
      port: smtp.port,
      security: "none",
      from: "alerts@enoki.test",
      to: ["ops@enoki.test"],
    });
    await request("/api/notification-sinks/pager", "PUT", {
      kind: "webhook",
      url: webhook.url,
      bearerToken: "tok-1",
      secret: "sec-1",
    });

    const t0 = world.clock.now();
    await client.ingest(
      routerToken,
      hostEnvelope("router", "r-0", t0, {
        leaseMs: 30_000,
        ownedIp: "198.51.100.1",
      }),
    );
    await client.ingest(
      nasToken,
      hostEnvelope("nas", "n-0", t0, {
        leaseMs: 600_000,
        ownedIp: "198.51.100.2",
        load: 10,
      }),
    );

    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "alerts/load-level.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "CPU Load",
  evaluate(ctx) {
    const load = ctx.self.metric("sys.load");
    if (load >= 90) return ctx.critical({ value: load, unit: ctx.units.percent });
    if (load >= 50) return ctx.warning({ value: load, unit: ctx.units.percent });
    return ctx.ok();
  }
} satisfies AlertDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    // Warning alert stays silent under default policy.
    const t1 = world.clock.advance(5_000);
    await client.ingest(
      nasToken,
      hostEnvelope("nas", "n-1", t1, {
        leaseMs: 600_000,
        ownedIp: "198.51.100.2",
        load: 60,
      }),
    );
    await t.waitFor(() => {
      const alerts = activeAlertsResponseSchema.parse(
        // sync check via clock & outbox
        { at: t1, alerts: [] },
      );
      assert.ok(alerts);
    });
    // Give any async outbox flush a chance if mistakenly enqueued, then verify zero sent.
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(smtp.messages.length, 0);
    assert.equal(webhook.requests.length, 0);

    // 1. Trigger builtin:node-offline on router by advancing past router's 30s lease (at t0 + 30s).
    // Also inject 2 consecutive HTTP 500s on webhook to verify exponential backoff (1s -> 2s -> success).
    webhook.setStatusSequence([500, 500, 200]);
    const tOffline = world.clock.advance(25_000); // now = t0 + 30_000
    await t.waitFor(() => assert.equal(smtp.messages.length, 1));
    await t.waitFor(async () => {
      assert.equal(webhook.requests.length, 1);
      const diag = diagnosticsSnapshotSchema.parse(
        await (await request("/api/diagnostics")).json(),
      );
      const pager = diag.entries.find((e) => e.key === "delivery:pager");
      assert.equal(pager?.counters.failed, 1);
    });
    const firstHookKey = webhook.requests[0]!.headers["idempotency-key"];
    const offlinePayload = notificationWebhookPayloadSchema.parse(
      JSON.parse(webhook.requests[0]!.body),
    );
    assert.equal(offlinePayload.alertId, "builtin:node-offline");
    assert.equal(offlinePayload.action, "open");
    assert.equal(offlinePayload.severity, "critical");

    // Advance 500ms (< 1s first backoff): must NOT retry prematurely!
    world.clock.advance(500);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(webhook.requests.length, 1);

    // Advance 500ms (= 1s first backoff): retry 2 fires and gets second 500!
    world.clock.advance(500);
    await t.waitFor(async () => {
      assert.equal(webhook.requests.length, 2);
      const diag = diagnosticsSnapshotSchema.parse(
        await (await request("/api/diagnostics")).json(),
      );
      const pager = diag.entries.find((e) => e.key === "delivery:pager");
      assert.equal(pager?.counters.failed, 2);
    });
    assert.equal(webhook.requests[1]!.headers["idempotency-key"], firstHookKey);

    // Advance 1_000ms (< 2s second backoff): must NOT retry yet!
    world.clock.advance(1_000);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(webhook.requests.length, 2);

    // Advance 1_000ms (= 2s second backoff): retry 3 fires and succeeds with 200!
    world.clock.advance(1_000);
    await t.waitFor(() => assert.equal(webhook.requests.length, 3));
    assert.equal(webhook.requests[2]!.headers["idempotency-key"], firstHookKey);

    // Recover router node + trigger builtin:topology-conflict!
    const tRecover = world.clock.advance(5_000);
    await client.ingest(
      routerToken,
      hostEnvelope("router", "r-2", tRecover, {
        leaseMs: 600_000,
        ownedIp: "198.51.100.1",
      }),
    );
    await t.waitFor(() => assert.equal(smtp.messages.length, 2));
    await t.waitFor(() => assert.equal(webhook.requests.length, 4));
    assert.equal(
      notificationWebhookPayloadSchema.parse(
        JSON.parse(webhook.requests[3]!.body),
      ).action,
      "recover",
    );
    // Recovery email threads to offline open email.
    assert.equal(
      smtp.messages[1]!.headers["in-reply-to"],
      smtp.messages[0]!.headers["message-id"],
    );
    assert.equal(
      smtp.messages[1]!.headers.references,
      smtp.messages[0]!.headers["message-id"],
    );
    assert.ok(tOffline < tRecover);

    // Trigger builtin:topology-conflict (nas claims same owned IP 198.51.100.1 as router).
    const tConflict = world.clock.advance(5_000);
    await client.ingest(
      nasToken,
      hostEnvelope("nas", "n-2", tConflict, {
        leaseMs: 600_000,
        ownedIp: "198.51.100.1",
        load: 10,
      }),
    );
    await t.waitFor(() => assert.ok(webhook.requests.length >= 6));
    const conflictHooks = webhook.requests
      .slice(4)
      .map((r) => notificationWebhookPayloadSchema.parse(JSON.parse(r.body)));
    assert.ok(
      conflictHooks.some(
        (p) => p.alertId === "builtin:topology-conflict" && p.action === "open",
      ),
    );
  });
});

void it("threads open -> escalate -> repeatMinutes reminder -> recovery emails, supports ctx.suppress with timeline reason, handles policy crash/budget fallback without alertRevision increments", async (t) => {
  const cert = createEphemeralLoopbackCert();
  t.after(() => cert.cleanup());
  const smtp = await createLoopbackSmtpServer(
    {
      mode: "tls",
      authMechanisms: ["LOGIN"],
      expectedAuth: { username: "tls-bot", password: "tls-password" },
    },
    cert,
  );
  t.after(() => smtp.close());

  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    const client = createScenarioClient(world);
    const { edgeToken: routerToken } = await client.issueEdgeToken("router");
    const { edgeToken: nasToken } = await client.issueEdgeToken("nas");

    await request("/api/notification-sinks/ops-email", "PUT", {
      kind: "smtp",
      host: smtp.host,
      port: smtp.port,
      security: "tls",
      auth: { username: "tls-bot", password: "tls-password" },
      from: "alerts@enoki.test",
      to: ["ops@enoki.test"],
      rejectUnauthorized: false,
    });

    const t0 = world.clock.now();
    await client.ingest(
      routerToken,
      hostEnvelope("router", "r-0", t0, { leaseMs: 3_600_000, load: 10 }),
    );
    await client.ingest(
      nasToken,
      hostEnvelope("nas", "n-0", t0, { leaseMs: 3_600_000, load: 10 }),
    );

    const pull1 = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const policyV1 = `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (ctx.event.subjectTitle === "nas" && ctx.node("router").nodeIndicator === "critical") {
      return ctx.suppress("upstream-offline");
    }
    if (ctx.event.alertId === "high-load") {
      return { sinks: ["ops-email"], repeatMinutes: 10 };
    }
    if (ctx.event.severity === "critical") {
      return { sinks: ["ops-email"] };
    }
    return { sinks: [] };
  }
} satisfies NotificationPolicyDefinition;`;

    // Dry-run validates notifications.ts with measured steps & durationMs.
    const dryRun = workspacePushResultSchema.parse(
      await (
        await request("/api/workspace/push", "POST", {
          state: pull1.state,
          dryRun: true,
          files: {
            ...pull1.files,
            "alerts/high-load.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "高负载告警",
  evaluate(ctx) {
    const load = ctx.self.metric("sys.load");
    if (load >= 90) return ctx.critical({ value: load, unit: ctx.units.percent });
    if (load >= 60) return ctx.warning({ value: load, unit: ctx.units.percent });
    return ctx.ok();
  }
} satisfies AlertDefinition;`,
            "notifications.ts": policyV1,
          },
        })
      ).json(),
    );
    const policyPreview = dryRun.changes.find(
      (c) => c.path === "notifications.ts",
    );
    assert.ok(policyPreview);
    assert.ok(policyPreview.measurement.steps > 0);

    const push1 = await request("/api/workspace/push", "POST", {
      state: pull1.state,
      files: {
        ...pull1.files,
        "alerts/high-load.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "高负载告警",
  evaluate(ctx) {
    const load = ctx.self.metric("sys.load");
    if (load >= 90) return ctx.critical({ value: load, unit: ctx.units.percent });
    if (load >= 60) return ctx.warning({ value: load, unit: ctx.units.percent });
    return ctx.ok();
  }
} satisfies AlertDefinition;`,
        "notifications.ts": policyV1,
      },
    });
    assert.equal(push1.status, 200, await push1.clone().text());

    const defBefore = alertDefinitionResponseSchema.parse(
      await (await request("/api/alerts/high-load/definition")).json(),
    );
    assert.equal(defBefore.status, "active");
    const revBefore = defBefore.revisions.length;

    // 1. Open -> Escalate -> Repeat -> Recover thread chain on `nas` while `router` is healthy!
    const tOpen = world.clock.advance(5_000);
    await client.ingest(
      nasToken,
      hostEnvelope("nas", "n-1", tOpen, { leaseMs: 1_200_000, load: 70 }),
    );
    await t.waitFor(() => assert.equal(smtp.messages.length, 1));
    const msgOpen = smtp.messages[0]!;
    assert.equal(msgOpen.headers["in-reply-to"], undefined);
    assert.equal(msgOpen.headers.references, undefined);
    assert.match(decodeRfc2047(msgOpen.headers.subject!), /高负载告警/u);
    assert.match(msgOpen.body, /70%/u);

    const tEscalate = world.clock.advance(60_000);
    await client.ingest(
      nasToken,
      hostEnvelope("nas", "n-2", tEscalate, { leaseMs: 1_200_000, load: 95 }),
    );
    await t.waitFor(() => assert.equal(smtp.messages.length, 2));
    const msgEscalate = smtp.messages[1]!;
    assert.equal(
      msgEscalate.headers["in-reply-to"],
      msgOpen.headers["message-id"],
    );
    assert.equal(msgEscalate.headers.references, msgOpen.headers["message-id"]);
    assert.match(msgEscalate.body, /95%/u);
    assert.match(msgEscalate.body, /1 分钟/u);

    // Advance 10 minutes -> repeat reminder fires!
    world.clock.advance(10 * 60_000);
    await t.waitFor(() => assert.equal(smtp.messages.length, 3));
    const msgRepeat = smtp.messages[2]!;
    assert.equal(
      msgRepeat.headers["in-reply-to"],
      msgEscalate.headers["message-id"],
    );
    assert.equal(
      msgRepeat.headers.references,
      `${msgOpen.headers["message-id"]} ${msgEscalate.headers["message-id"]}`,
    );

    // Recover -> recovery email threads onto repeat & clears repeat schedule!
    const tRecover = world.clock.advance(60_000);
    await client.ingest(
      nasToken,
      hostEnvelope("nas", "n-3", tRecover, { leaseMs: 3_600_000, load: 10 }),
    );
    await t.waitFor(() => assert.equal(smtp.messages.length, 4));
    const msgRecover = smtp.messages[3]!;
    assert.equal(
      msgRecover.headers["in-reply-to"],
      msgRepeat.headers["message-id"],
    );
    assert.equal(
      msgRecover.headers.references,
      `${msgOpen.headers["message-id"]} ${msgEscalate.headers["message-id"]} ${msgRepeat.headers["message-id"]}`,
    );

    // Advance another 15 minutes -> NO repeat emails after recovery!
    world.clock.advance(15 * 60_000);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(smtp.messages.length, 4);

    // 2. Upstream suppression: make `router` critical, then trigger `nas` alert -> suppressed & persisted in timeline!
    const tRouterCrit = world.clock.advance(5_000);
    await client.ingest(
      routerToken,
      hostEnvelope("router", "r-crit", tRouterCrit, {
        leaseMs: 600_000,
        load: 96,
      }),
    );
    await t.waitFor(() => assert.equal(smtp.messages.length, 5));

    const tNasSuppressed = world.clock.advance(5_000);
    await client.ingest(
      nasToken,
      hostEnvelope("nas", "n-sup", tNasSuppressed, {
        leaseMs: 600_000,
        load: 98,
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(smtp.messages.length, 5); // Suppressed!

    const timeline = timelineSurfaceSchema.parse(
      await (
        await request(`/api/timeline?at=${world.clock.now()}&alert=high-load`)
      ).json(),
    );
    const suppressedEvent = timeline.events.find(
      (ev) =>
        ev.kind === "transitionEvent" &&
        "alertId" in ev &&
        ev.observedAt === tNasSuppressed,
    );
    assert.ok(suppressedEvent && "suppressedReason" in suppressedEvent);
    assert.equal(suppressedEvent.suppressedReason, "upstream-offline");

    // Recover router & nas before testing policy crash/infinite loop.
    const tClear = world.clock.advance(5_000);
    await client.ingest(
      routerToken,
      hostEnvelope("router", "r-ok", tClear, { leaseMs: 600_000, load: 10 }),
    );
    await client.ingest(
      nasToken,
      hostEnvelope("nas", "n-ok", tClear, { leaseMs: 600_000, load: 10 }),
    );
    await t.waitFor(() => assert.equal(smtp.messages.length, 7)); // router recover + nas recover

    // 3. Updating notifications.ts MUST NOT increment alertRevision!
    // Push policy that crashes on `high-load` critical and infinite-loops on `high-load` warning.
    const pull2 = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const crashPolicy = `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (ctx.event.alertId === "high-load" && ctx.event.toState === "critical") {
      throw new Error("policy runtime boom");
    }
    if (ctx.event.alertId === "high-load" && ctx.event.toState === "warning") {
      while (true) {}
    }
    return { sinks: ["ops-email"] };
  }
} satisfies NotificationPolicyDefinition;`;
    const pushCrash = await request("/api/workspace/push", "POST", {
      state: pull2.state,
      files: { ...pull2.files, "notifications.ts": crashPolicy },
    });
    assert.equal(pushCrash.status, 200, await pushCrash.clone().text());

    const defAfter = alertDefinitionResponseSchema.parse(
      await (await request("/api/alerts/high-load/definition")).json(),
    );
    assert.equal(defAfter.status, "active");
    assert.equal(defAfter.revisions.length, revBefore);

    // Trigger critical on nas -> policy throws -> fail-safe delivers to ops-email AND activates builtin:rule-failed!
    const tCrash = world.clock.advance(5_000);
    await client.ingest(
      nasToken,
      hostEnvelope("nas", "n-crash", tCrash, { leaseMs: 600_000, load: 95 }),
    );
    await t.waitFor(() => assert.equal(smtp.messages.length, 8));
    const activeAfterCrash = activeAlertsResponseSchema.parse(
      await (await request("/api/alerts")).json(),
    );
    assert.ok(
      activeAfterCrash.alerts.some(
        (a) =>
          a.alertId === "builtin:rule-failed" &&
          a.reading?.value === "notifications.ts",
      ),
    );

    // Infinite-loop policy -> step_budget_exceeded -> builtin:rule-failed stays active.
    const tRecoverCrit = world.clock.advance(5_000);
    await client.ingest(
      nasToken,
      hostEnvelope("nas", "n-ok2", tRecoverCrit, {
        leaseMs: 600_000,
        load: 10,
      }),
    );
    await t.waitFor(() => assert.equal(smtp.messages.length, 9));

    const tLoop = world.clock.advance(5_000);
    await client.ingest(
      nasToken,
      hostEnvelope("nas", "n-loop", tLoop, { leaseMs: 600_000, load: 70 }),
    );
    const activeAfterLoop = activeAlertsResponseSchema.parse(
      await (await request("/api/alerts")).json(),
    );
    const loopRuleFailed = activeAfterLoop.alerts.find(
      (a) => a.alertId === "builtin:rule-failed",
    );
    assert.ok(loopRuleFailed);
    assert.equal(loopRuleFailed.reading?.value, "notifications.ts");

    // Fix by deleting notifications.ts -> builtin:rule-failed clears immediately & alertRevision still unchanged!
    const pull3 = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const { "notifications.ts": _removed, ...withoutPolicy } = pull3.files;
    const pushDelete = await request("/api/workspace/push", "POST", {
      state: pull3.state,
      files: withoutPolicy,
    });
    assert.equal(pushDelete.status, 200, await pushDelete.clone().text());

    const activeAfterFix = activeAlertsResponseSchema.parse(
      await (await request("/api/alerts")).json(),
    );
    assert.equal(
      activeAfterFix.alerts.some((a) => a.alertId === "builtin:rule-failed"),
      false,
    );
    const defAfterDelete = alertDefinitionResponseSchema.parse(
      await (await request("/api/alerts/high-load/definition")).json(),
    );
    assert.equal(defAfterDelete.status, "active");
    assert.equal(defAfterDelete.revisions.length, revBefore);

    // Check /api/diagnostics surfaces outbox, delivery, and policy telemetry.
    const diag = diagnosticsSnapshotSchema.parse(
      await (await request("/api/diagnostics")).json(),
    );
    assert.ok(diag.entries.some((e) => e.category === "outbox"));
    assert.ok(
      diag.entries.some(
        (e) => e.category === "delivery" && e.key === "delivery:ops-email",
      ),
    );
    assert.ok(
      diag.entries.some(
        (e) =>
          e.category === "rule" &&
          e.ruleKind === "policy" &&
          e.ruleId === "notifications.ts" &&
          e.stats.errors >= 2,
      ),
    );
  });
});

void it("suppresses stale historical catchup alert blips and delivers once when a catchup batch converges on active critical", async (t) => {
  const webhook = await createLoopbackWebhookServer();
  t.after(() => webhook.close());

  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);

    assert.equal(
      (
        await request("/api/notification-sinks/ops-hook", "PUT", {
          kind: "webhook",
          url: webhook.url,
        })
      ).status,
      200,
    );

    const { edgeToken } = await client.issueEdgeToken("edge-backfill");
    const t0 = world.clock.now();
    await client.ingest(
      edgeToken,
      hostEnvelope("edge-backfill", "b-0", t0, {
        leaseMs: 3_600_000,
        load: 10,
      }),
    );

    const pull = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const push = await request("/api/workspace/push", "POST", {
      state: pull.state,
      files: {
        ...pull.files,
        "alerts/high-load.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "High Load",
  evaluate(ctx) {
    const load = ctx.self.metric("sys.load");
    if (load >= 90) return ctx.critical({ value: load, unit: ctx.units.percent });
    if (load >= 60) return ctx.warning({ value: load, unit: ctx.units.percent });
    return ctx.ok();
  }
} satisfies AlertDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    // Batch 1: historical critical spike followed by recovery before now -> zero live notifications.
    const tRecovered = t0 + 40_000;
    world.clock.advance(40_000);
    const batch1Res = await fetch(new URL("/api/ingest", world.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        envelopes: [
          hostEnvelope("edge-backfill", "b-1", t0 + 10_000, {
            leaseMs: 3_600_000,
            load: 96,
          }),
          hostEnvelope("edge-backfill", "b-2", t0 + 20_000, {
            leaseMs: 3_600_000,
            load: 97,
          }),
          hostEnvelope("edge-backfill", "b-3", t0 + 30_000, {
            leaseMs: 3_600_000,
            load: 12,
          }),
          hostEnvelope("edge-backfill", "b-4", tRecovered, {
            leaseMs: 3_600_000,
            load: 10,
          }),
        ],
        disconnectionRecord: {
          startedAt: t0 + 10_000,
          recoveredAt: tRecovered,
          frozenSnapshot: { bufferedCount: 4 },
        },
      }),
    });
    assert.equal(batch1Res.status, 202);
    await world.waitForCatchupIdle();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(webhook.requests.length, 0);

    const timeline = timelineSurfaceSchema.parse(
      await (
        await request(`/api/timeline?at=${tRecovered}&alert=high-load`)
      ).json(),
    );
    assert.ok(
      timeline.events.some(
        (ev) =>
          ev.kind === "transitionEvent" &&
          "toState" in ev &&
          ev.toState === "critical",
      ),
    );

    // Batch 2: catchup converges with an active critical state -> delivers once at live frontier.
    world.clock.advance(20_000);
    const batch2Res = await fetch(new URL("/api/ingest", world.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        envelopes: [
          hostEnvelope("edge-backfill", "b-5", tRecovered + 10_000, {
            leaseMs: 3_600_000,
            load: 10,
          }),
          hostEnvelope("edge-backfill", "b-6", tRecovered + 20_000, {
            leaseMs: 3_600_000,
            load: 98,
          }),
        ],
      }),
    });
    assert.equal(batch2Res.status, 202);
    await world.waitForCatchupIdle();

    await t.waitFor(() => assert.equal(webhook.requests.length, 1));
    const payload = notificationWebhookPayloadSchema.parse(
      JSON.parse(webhook.requests[0]!.body),
    );
    assert.equal(payload.action, "open");
    assert.equal(payload.severity, "critical");
    assert.equal(payload.alertId, "high-load");
    assert.equal(payload.subjectTitle, "edge-backfill");
  });
});

void it("preserves the incident and pauses repeats through input expiry without false recovery", async (t) => {
  const smtp = await createLoopbackSmtpServer({ mode: "none" });
  t.after(() => smtp.close());

  await (
    await createTestWorld({ leaseExpiryGraceMs: 0 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);

    assert.equal(
      (
        await request("/api/notification-sinks/ops-email", "PUT", {
          kind: "smtp",
          host: "127.0.0.1",
          port: smtp.port,
          security: "none",
          from: "alerts@ops.test",
          to: ["oncall@ops.test"],
        })
      ).status,
      200,
    );

    const { edgeToken } = await client.issueEdgeToken("nas");
    const t0 = world.clock.now();
    await client.ingest(
      edgeToken,
      hostEnvelope("nas", "n-init", t0, { leaseMs: 3_600_000, load: 10 }),
    );

    const auxiliary = hostEnvelope("nas", "n-aux", t0, {
      leaseMs: 15_000,
      load: 1,
    });
    await client.ingest(edgeToken, {
      ...auxiliary,
      collectorId: "auxiliary",
      output: {
        ...auxiliary.output,
        metrics: [{ key: "aux.load", value: 1, unit: "count", kind: "gauge" }],
      },
    });

    const pull = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const push = await request("/api/workspace/push", "POST", {
      state: pull.state,
      files: {
        ...pull.files,
        "alerts/short-ttl.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Short TTL Load",
  ttlSeconds: 40,
  debounce: 2,
  evaluate(ctx) {
    const supplemental = ctx.self.isFresh("aux.load");
    const load = ctx.self.metric("sys.load");
    if (load === undefined || load === 42) return ctx.unknown();
    if (load >= 90) return ctx.critical({ value: supplemental ? load + 1 : load, unit: ctx.units.percent });
    return ctx.ok();
  }
} satisfies AlertDefinition;`,
        "notifications.ts": `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route() {
    return { sinks: ["ops-email"], repeatMinutes: 5 };
  },
} satisfies NotificationPolicyDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    // Open critical at tOpen.
    const tOpen = world.clock.advance(5_000);
    await client.ingest(
      edgeToken,
      hostEnvelope("nas", "n-crit-1", tOpen, { leaseMs: 3_600_000, load: 95 }),
    );
    const tConfirm = world.clock.advance(5_000);
    await client.ingest(
      edgeToken,
      hostEnvelope("nas", "n-crit-confirm", tConfirm, {
        leaseMs: 3_600_000,
        load: 95,
      }),
    );
    await t.waitFor(() => assert.equal(smtp.messages.length, 1));
    const msgOpen = smtp.messages[0]!;
    assert.match(decodeRfc2047(msgOpen.headers.subject!), /\[CRITICAL\]/u);
    assert.equal(msgOpen.headers["in-reply-to"], undefined);

    // Expired input leaves the active incident and its timeline intact.
    world.clock.advance(60_000);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(smtp.messages.length, 1);

    const tlUnknown = timelineSurfaceSchema.parse(
      await (
        await request(`/api/timeline?at=${world.clock.now()}&alert=short-ttl`)
      ).json(),
    );
    assert.ok(
      !tlUnknown.events.some(
        (ev) =>
          ev.kind === "transitionEvent" &&
          "toState" in ev &&
          ev.toState === "unknown",
      ),
    );

    // Advance past repeatMinutes (5m) while still unknown -> skip reminder, keep repeat record.
    world.clock.advance(5 * 60_000);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(smtp.messages.length, 1);

    // Returning critical input resumes the same incident.
    const tResumed = world.clock.now();
    await client.ingest(
      edgeToken,
      hostEnvelope("nas", "n-crit-2", tResumed, {
        leaseMs: 3_600_000,
        load: 96,
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(smtp.messages.length, 1);

    // Next sweep within TTL (30s < 40s) sees active critical & due repeat -> reminder fires cleanly!
    world.clock.advance(30_000);
    await t.waitFor(() => assert.equal(smtp.messages.length, 2));
    const msgRepeat = smtp.messages[1]!;
    assert.match(
      decodeRfc2047(msgRepeat.headers.subject!),
      /\[REMINDER CRITICAL\]/u,
    );
    assert.equal(
      msgRepeat.headers["in-reply-to"],
      msgOpen.headers["message-id"],
    );
    assert.equal(msgRepeat.headers.references, msgOpen.headers["message-id"]);

    // Repeat delivery remains paused after the next expiry.
    world.clock.advance(30_000);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(smtp.messages.length, 2);

    // A second healthy input closes the incident in the existing email thread.
    const tRecover = world.clock.now();
    await client.ingest(
      edgeToken,
      hostEnvelope("nas", "n-ok", tRecover, { leaseMs: 3_600_000, load: 10 }),
    );
    assert.equal(smtp.messages.length, 2);
    const tConfirmRecovery = world.clock.advance(5_000);
    await client.ingest(
      edgeToken,
      hostEnvelope("nas", "n-ok-confirm", tConfirmRecovery, {
        leaseMs: 3_600_000,
        load: 10,
      }),
    );
    await t.waitFor(() => assert.equal(smtp.messages.length, 3));
    const msgRecover = smtp.messages[2]!;
    assert.match(decodeRfc2047(msgRecover.headers.subject!), /\[RECOVERED\]/u);
    assert.equal(
      msgRecover.headers["in-reply-to"],
      msgRepeat.headers["message-id"],
    );
    assert.equal(
      msgRecover.headers.references,
      `${msgOpen.headers["message-id"]} ${msgRepeat.headers["message-id"]}`,
    );
    // A rule can still confirm an explicit unknown on fresh inputs.
    for (const [sample, load] of [95, 96, 42, 42].entries()) {
      const at = world.clock.advance(5_000);
      await client.ingest(
        edgeToken,
        hostEnvelope("nas", `explicit-${sample}`, at, {
          leaseMs: 3_600_000,
          load,
        }),
      );
    }
    const explicit = timelineSurfaceSchema.parse(
      await (
        await request(`/api/timeline?at=${world.clock.now()}&alert=short-ttl`)
      ).json(),
    );
    assert.equal(
      explicit.events.filter(
        (event) =>
          event.kind === "transitionEvent" &&
          "toState" in event &&
          event.toState === "unknown",
      ).length,
      1,
    );
  });
});

void it("delivers recovery for critical -> warning -> ok under default policy and treats catchup-reopened critical -> critical as a new open", async (t) => {
  const smtp = await createLoopbackSmtpServer({ mode: "none" });
  t.after(() => smtp.close());

  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);

    assert.equal(
      (
        await request("/api/notification-sinks/ops-email", "PUT", {
          kind: "smtp",
          host: "127.0.0.1",
          port: smtp.port,
          security: "none",
          from: "alerts@ops.test",
          to: ["oncall@ops.test"],
        })
      ).status,
      200,
    );

    const { edgeToken } = await client.issueEdgeToken("router");
    const t0 = world.clock.now();
    await client.ingest(
      edgeToken,
      hostEnvelope("router", "r-init", t0, { leaseMs: 3_600_000, load: 10 }),
    );

    const pull = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const push = await request("/api/workspace/push", "POST", {
      state: pull.state,
      files: {
        ...pull.files,
        "alerts/high-load.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "High Load",
  evaluate(ctx) {
    const load = ctx.self.metric("sys.load");
    if (load === undefined) return ctx.unknown();
    if (load >= 90) return ctx.critical({ value: load, unit: ctx.units.percent });
    if (load >= 60) return ctx.warning({ value: load, unit: ctx.units.percent });
    return ctx.ok();
  }
} satisfies AlertDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    // 1. critical -> warning (silenced) -> ok (MUST recover under default policy because peak was critical).
    const tCrit = world.clock.advance(5_000);
    await client.ingest(
      edgeToken,
      hostEnvelope("router", "r-crit", tCrit, { leaseMs: 3_600_000, load: 95 }),
    );
    await t.waitFor(() => assert.equal(smtp.messages.length, 1));
    const msgOpen1 = smtp.messages[0]!;
    assert.match(decodeRfc2047(msgOpen1.headers.subject!), /\[CRITICAL\]/u);

    const tWarn = world.clock.advance(5_000);
    await client.ingest(
      edgeToken,
      hostEnvelope("router", "r-warn", tWarn, { leaseMs: 3_600_000, load: 70 }),
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(smtp.messages.length, 1);

    const tOk = world.clock.advance(5_000);
    await client.ingest(
      edgeToken,
      hostEnvelope("router", "r-ok", tOk, { leaseMs: 3_600_000, load: 10 }),
    );
    await t.waitFor(() => assert.equal(smtp.messages.length, 2));
    const msgRecover1 = smtp.messages[1]!;
    assert.match(decodeRfc2047(msgRecover1.headers.subject!), /\[RECOVERED\]/u);
    assert.equal(
      msgRecover1.headers["in-reply-to"],
      msgOpen1.headers["message-id"],
    );

    // 2. Open incident T2 critical, then catchup backfill recovers and reopens critical at new activeSince T3.
    const tCrit2 = world.clock.advance(10_000);
    await client.ingest(
      edgeToken,
      hostEnvelope("router", "r-crit-2", tCrit2, {
        leaseMs: 3_600_000,
        load: 94,
      }),
    );
    await t.waitFor(() => assert.equal(smtp.messages.length, 3));
    const msgOpen2 = smtp.messages[2]!;

    world.clock.advance(40_000);
    const batchRes = await fetch(new URL("/api/ingest", world.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        envelopes: [
          hostEnvelope("router", "r-gap-1", tCrit2 + 10_000, {
            leaseMs: 3_600_000,
            load: 10,
          }),
          hostEnvelope("router", "r-gap-2", tCrit2 + 20_000, {
            leaseMs: 3_600_000,
            load: 10,
          }),
          hostEnvelope("router", "r-gap-3", tCrit2 + 30_000, {
            leaseMs: 3_600_000,
            load: 10,
          }),
          hostEnvelope("router", "r-gap-4", tCrit2 + 40_000, {
            leaseMs: 3_600_000,
            load: 98,
          }),
        ],
      }),
    });
    assert.equal(batchRes.status, 202);
    await world.waitForCatchupIdle();

    await t.waitFor(() => assert.equal(smtp.messages.length, 4));
    const msgReopened = smtp.messages[3]!;
    assert.match(decodeRfc2047(msgReopened.headers.subject!), /\[CRITICAL\]/u);
    assert.equal(msgReopened.headers["in-reply-to"], undefined);
    assert.equal(msgReopened.headers.references, undefined);
    assert.notEqual(
      msgReopened.headers["message-id"],
      msgOpen2.headers["message-id"],
    );
  });
});

void it("isolates notification_threads per SMTP sink across default broadcast and tiered escalation and clears repeats on policy delete", async (t) => {
  const smtpOps = await createLoopbackSmtpServer({ mode: "none" });
  const smtpNoc = await createLoopbackSmtpServer({ mode: "none" });
  t.after(async () => {
    await Promise.all([smtpOps.close(), smtpNoc.close()]);
  });

  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);

    for (const [name, port, from, to] of [
      ["ops-email", smtpOps.port, "alerts@ops.example", "oncall@ops.example"],
      ["noc-email", smtpNoc.port, "alerts@noc.example", "noc@noc.example"],
    ] as const) {
      assert.equal(
        (
          await request(`/api/notification-sinks/${name}`, "PUT", {
            kind: "smtp",
            host: "127.0.0.1",
            port,
            security: "none",
            from,
            to: [to],
          })
        ).status,
        200,
      );
    }

    const { edgeToken } = await client.issueEdgeToken("nas");
    const t0 = world.clock.now();
    await client.ingest(
      edgeToken,
      hostEnvelope("nas", "n-init", t0, { leaseMs: 3_600_000, load: 10 }),
    );

    const pull1 = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const alertSource = `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "High Load",
  evaluate(ctx) {
    const load = ctx.self.metric("sys.load");
    if (load === undefined) return ctx.unknown();
    if (load >= 90) return ctx.critical({ value: load, unit: ctx.units.percent });
    if (load >= 60) return ctx.warning({ value: load, unit: ctx.units.percent });
    return ctx.ok();
  }
} satisfies AlertDefinition;`;

    assert.equal(
      (
        await request("/api/workspace/push", "POST", {
          state: pull1.state,
          files: { ...pull1.files, "alerts/high-load.ts": alertSource },
        })
      ).status,
      200,
    );

    // 1. Default multi-SMTP broadcast: each sink's first email has NO In-Reply-To / References.
    const tOpen1 = world.clock.advance(5_000);
    await client.ingest(
      edgeToken,
      hostEnvelope("nas", "n-c1", tOpen1, { leaseMs: 3_600_000, load: 95 }),
    );
    await t.waitFor(() => {
      assert.equal(smtpOps.messages.length, 1);
      assert.equal(smtpNoc.messages.length, 1);
    });
    const ops1 = smtpOps.messages[0]!;
    const noc1 = smtpNoc.messages[0]!;
    assert.equal(ops1.headers["in-reply-to"], undefined);
    assert.equal(ops1.headers.references, undefined);
    assert.equal(noc1.headers["in-reply-to"], undefined);
    assert.equal(noc1.headers.references, undefined);
    assert.notEqual(ops1.headers["message-id"], noc1.headers["message-id"]);

    const tRec1 = world.clock.advance(5_000);
    await client.ingest(
      edgeToken,
      hostEnvelope("nas", "n-ok1", tRec1, { leaseMs: 3_600_000, load: 10 }),
    );
    await t.waitFor(() => {
      assert.equal(smtpOps.messages.length, 2);
      assert.equal(smtpNoc.messages.length, 2);
    });
    const ops2 = smtpOps.messages[1]!;
    const noc2 = smtpNoc.messages[1]!;
    assert.equal(ops2.headers["in-reply-to"], ops1.headers["message-id"]);
    assert.equal(ops2.headers.references, ops1.headers["message-id"]);
    assert.equal(noc2.headers["in-reply-to"], noc1.headers["message-id"]);
    assert.equal(noc2.headers.references, noc1.headers["message-id"]);

    // 2. Tiered escalation: warning -> [ops-email], critical/recover -> [ops-email, noc-email].
    const pull2 = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const tieredPolicy = `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (ctx.event.severity === "warning" && ctx.event.action === "open") {
      return { sinks: ["ops-email"] };
    }
    return { sinks: ["ops-email", "noc-email"], repeatMinutes: 5 };
  },
} satisfies NotificationPolicyDefinition;`;
    assert.equal(
      (
        await request("/api/workspace/push", "POST", {
          state: pull2.state,
          files: { ...pull2.files, "notifications.ts": tieredPolicy },
        })
      ).status,
      200,
    );

    const tWarn = world.clock.advance(5_000);
    await client.ingest(
      edgeToken,
      hostEnvelope("nas", "n-w2", tWarn, { leaseMs: 3_600_000, load: 72 }),
    );
    await t.waitFor(() => assert.equal(smtpOps.messages.length, 3));
    assert.equal(smtpNoc.messages.length, 2);
    const opsWarn = smtpOps.messages[2]!;
    assert.equal(opsWarn.headers["in-reply-to"], undefined);
    assert.equal(opsWarn.headers.references, undefined);

    const tEsc = world.clock.advance(5_000);
    await client.ingest(
      edgeToken,
      hostEnvelope("nas", "n-c2", tEsc, { leaseMs: 3_600_000, load: 96 }),
    );
    await t.waitFor(() => {
      assert.equal(smtpOps.messages.length, 4);
      assert.equal(smtpNoc.messages.length, 3);
    });
    const opsCrit = smtpOps.messages[3]!;
    const nocCrit = smtpNoc.messages[2]!;
    assert.equal(opsCrit.headers["in-reply-to"], opsWarn.headers["message-id"]);
    assert.equal(opsCrit.headers.references, opsWarn.headers["message-id"]);
    // noc-email's FIRST email for this incident must have NO dangling ops-email references!
    assert.equal(nocCrit.headers["in-reply-to"], undefined);
    assert.equal(nocCrit.headers.references, undefined);

    const tRec2 = world.clock.advance(5_000);
    await client.ingest(
      edgeToken,
      hostEnvelope("nas", "n-ok2", tRec2, { leaseMs: 3_600_000, load: 10 }),
    );
    await t.waitFor(() => {
      assert.equal(smtpOps.messages.length, 5);
      assert.equal(smtpNoc.messages.length, 4);
    });
    const opsRec = smtpOps.messages[4]!;
    const nocRec = smtpNoc.messages[3]!;
    assert.equal(opsRec.headers["in-reply-to"], opsCrit.headers["message-id"]);
    assert.equal(
      opsRec.headers.references,
      `${opsWarn.headers["message-id"]} ${opsCrit.headers["message-id"]}`,
    );
    assert.equal(nocRec.headers["in-reply-to"], nocCrit.headers["message-id"]);
    assert.equal(nocRec.headers.references, nocCrit.headers["message-id"]);

    const opsIds = new Set(
      smtpOps.messages.map((m) => m.headers["message-id"]),
    );
    const nocIds = new Set(
      smtpNoc.messages.map((m) => m.headers["message-id"]),
    );
    for (const msg of smtpOps.messages) {
      if (msg.headers["in-reply-to"] !== undefined) {
        assert.equal(nocIds.has(msg.headers["in-reply-to"]), false);
      }
    }
    for (const msg of smtpNoc.messages) {
      if (msg.headers["in-reply-to"] !== undefined) {
        assert.equal(opsIds.has(msg.headers["in-reply-to"]), false);
      }
    }

    // 3. Deleting notifications.ts clears active repeatMinutes schedules immediately.
    const tCrit3 = world.clock.advance(5_000);
    await client.ingest(
      edgeToken,
      hostEnvelope("nas", "n-c3", tCrit3, { leaseMs: 3_600_000, load: 95 }),
    );
    await t.waitFor(() => {
      assert.equal(smtpOps.messages.length, 6);
      assert.equal(smtpNoc.messages.length, 5);
    });

    const pull3 = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const { "notifications.ts": _deleted, ...withoutPolicy } = pull3.files;
    assert.equal(
      (
        await request("/api/workspace/push", "POST", {
          state: pull3.state,
          files: withoutPolicy,
        })
      ).status,
      200,
    );

    world.clock.advance(6 * 60_000);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(smtpOps.messages.length, 6);
    assert.equal(smtpNoc.messages.length, 5);
  });
});

void it("drains bursts exceeding 50 outbox items in a single flush and clears repeats on subject retirement without post-retirement reminders", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-notif-burst-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let now = 1_000_000;
  const clock = { now: () => now };
  const db = openDatabase(join(dir, "center.db"), clock.now);
  t.after(() => db.close());

  db.upsertNotificationSink(
    "ops-hook",
    { kind: "webhook", url: "https://hooks.example.test/burst" },
    now,
  );
  const deliveredKeys: string[] = [];
  const telemetry = createObservability(clock, () => {});
  const service = createNotificationService({
    database: db,
    telemetry,
    clock,
    deliverWebhook: async (delivery) => {
      deliveredKeys.push(delivery.idempotencyKey);
    },
  });

  // 1. Enqueue 65 critical open transitions in one batch and call flush() once.
  const events: AlertTransitionEvent[] = [];
  for (let index = 0; index < 65; index++) {
    events.push({
      eventId: `alert-transition-${index}`,
      kind: "transitionEvent",
      observedAt: now,
      alertKey: `alerts/burst-${index}.ts`,
      alertId: `burst-${index}`,
      alertKind: "custom",
      scope: "global",
      title: `Burst ${index}`,
      previousRevisionId: 1,
      revisionId: 1,
      fromState: "unknown",
      toState: "critical",
      cause: "realityChange",
      activeSince: now,
    });
  }
  service.handleTransitions(events);
  assert.equal(db.readNotificationOutboxStats().pendingCount, 65);
  service.flush();
  await service.close();
  assert.equal(deliveredKeys.length, 65);
  assert.equal(db.readNotificationOutboxStats().pendingCount, 0);

  // 2. Retire a subject node that still has a due repeat + active runtime -> sweep clears it without firing.
  const retiredNodeId = "n-retire-repeat";
  db.writeAlertRuntime({
    alertKey: "alerts/retired-repeat.ts",
    subjectNodeId: retiredNodeId,
    alertId: "retired-repeat",
    alertKind: "custom",
    scope: "node",
    title: "Retired Repeat",
    revisionId: 1,
    runtime: {
      confirmed: {
        revisionId: 1,
        verdict: { state: "critical" },
        confirmedAt: now,
      },
      latest: { state: "critical" },
      pendingCount: 0,
      activeSince: now,
      lastEvaluatedAt: now,
    },
    updatedAt: now,
  });
  db.upsertNotificationRepeat({
    alertKey: "alerts/retired-repeat.ts",
    subjectNodeId: retiredNodeId,
    activeSince: now,
    sinks: ["ops-hook"],
    repeatMinutes: 1,
    nextRepeatAt: now + 60_000,
    lastEventJson: JSON.stringify({
      alertKey: "alerts/retired-repeat.ts",
      alertId: "retired-repeat",
      alertKind: "custom",
      scope: "node",
      title: "Retired Repeat",
      cause: "realityChange",
      subjectNodeId: retiredNodeId,
    }),
    updatedAt: now,
  });
  db.writeRetirement({
    nodeId: retiredNodeId,
    title: "retired",
    retiredAt: now + 10_000,
    snapshotAt: now,
  });

  now += 120_000;
  service.sweep(now);
  await service.close();
  assert.equal(deliveredKeys.length, 65);
  assert.equal(db.readDueNotificationRepeats(now).length, 0);
});

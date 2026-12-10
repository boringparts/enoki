import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import { createScenarioClient } from "@enoki/test-scenarios";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runCli } from "../../src/main.ts";

const identity = cliCommandIdentity(
  createRequire(import.meta.url)("../../package.json"),
);

async function execCli(
  center: { url: URL; adminToken: string },
  args: readonly string[],
) {
  let stdout = "";
  let stderr = "";
  const exitCode = await runCli({
    argv: ["node", identity.commandName, ...args],
    identity,
    center: { url: center.url.href, adminToken: center.adminToken },
    write: ({ destination, chunk }) => {
      if (destination === "stdout") stdout += chunk;
      else stderr += chunk;
    },
  });
  return { exitCode, stdout, stderr };
}

void describe("CLI sink and diag commands", () => {
  void it("manages SMTP and webhook sinks cleanly without exposing secrets and surfaces delivery errors", async () => {
    await (
      await createTestWorld()
    ).run(async (world) => {
      const received: Array<{
        url: string | undefined;
        authorization: string | undefined;
        customHeader: string | undefined;
        signature: string | undefined;
        idempotencyKey: string | undefined;
        body: string;
      }> = [];
      let failWebhook = false;
      const hookServer = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = Buffer.concat(chunks).toString("utf8");
        received.push({
          url: req.url,
          authorization: req.headers.authorization,
          customHeader: req.headers["x-enoki-env"] as string | undefined,
          signature: req.headers["x-enoki-signature-256"] as string | undefined,
          idempotencyKey: req.headers["idempotency-key"] as string | undefined,
          body,
        });
        res.statusCode = failWebhook ? 500 : 200;
        res.end(failWebhook ? "rejected" : "ok");
      });
      await new Promise<void>((resolve) =>
        hookServer.listen(0, "127.0.0.1", resolve),
      );
      try {
        const address = hookServer.address();
        assert.ok(address && typeof address === "object");

        const emptyList = await execCli(world, ["sink", "list"]);
        assert.equal(emptyList.exitCode, 0, emptyList.stderr);
        assert.match(emptyList.stdout, /No notification sinks configured/u);

        const prevEnv = process.env.ENOKI_TEST_SMTP_PW;
        process.env.ENOKI_TEST_SMTP_PW = "smtp-env-super-secret";
        try {
          const setSmtp = await execCli(world, [
            "sink",
            "set",
            "ops-mail",
            "--kind",
            "smtp",
            "--host",
            "smtp.example.test",
            "--port",
            "587",
            "--security",
            "starttls",
            "--from",
            "alerts@example.test",
            "--to",
            "oncall@example.test",
            "--to",
            "backup@example.test",
            "--username",
            "mailer",
            "--password-env",
            "ENOKI_TEST_SMTP_PW",
            "--reject-unauthorized",
            "false",
          ]);
          assert.equal(setSmtp.exitCode, 0, setSmtp.stderr);
          assert.match(
            setSmtp.stdout,
            /ops-mail \(smtp\) -> smtp\.example\.test:587/u,
          );
          assert.match(setSmtp.stdout, /auth=yes, tls-verify=off/u);
          assert.equal(setSmtp.stdout.includes("smtp-env-super-secret"), false);
        } finally {
          if (prevEnv === undefined) delete process.env.ENOKI_TEST_SMTP_PW;
          else process.env.ENOKI_TEST_SMTP_PW = prevEnv;
        }

        const missingEnv = await execCli(world, [
          "sink",
          "set",
          "ops-mail-2",
          "--kind",
          "smtp",
          "--host",
          "smtp.example.test",
          "--port",
          "587",
          "--security",
          "starttls",
          "--from",
          "alerts@example.test",
          "--to",
          "oncall@example.test",
          "--username",
          "mailer",
          "--password-env",
          "ENOKI_MISSING_PW_VAR",
        ]);
        assert.equal(missingEnv.exitCode, 1);
        assert.match(missingEnv.stderr, /ENOKI_MISSING_PW_VAR/u);

        const conflictingPw = await execCli(world, [
          "sink",
          "set",
          "bad-smtp",
          "--kind",
          "smtp",
          "--host",
          "smtp.example.test",
          "--port",
          "587",
          "--security",
          "tls",
          "--from",
          "a@example.test",
          "--to",
          "b@example.test",
          "--username",
          "u",
          "--password",
          "p",
          "--password-env",
          "SOME_VAR",
        ]);
        assert.equal(conflictingPw.exitCode, 2);

        const setHook = await execCli(world, [
          "sink",
          "set",
          "pager-hook",
          "--kind",
          "webhook",
          "--url",
          `http://127.0.0.1:${address.port}/ingest?token=url-secret`,
          "--bearer-token",
          "hook-bearer-secret",
          "--secret",
          "hook-hmac-secret",
          "--header",
          "X-Enoki-Env=prod=blue",
        ]);
        assert.equal(setHook.exitCode, 0, setHook.stderr);
        for (const secret of [
          "url-secret",
          "hook-bearer-secret",
          "hook-hmac-secret",
          "prod=blue",
          "/ingest",
        ]) {
          assert.equal(setHook.stdout.includes(secret), false);
        }

        const listedText = await execCli(world, ["sink", "list"]);
        assert.equal(listedText.exitCode, 0, listedText.stderr);
        assert.match(
          listedText.stdout,
          /Name\s+Kind\s+Target\s+Details\s+Updated/u,
        );
        assert.match(
          listedText.stdout,
          /ops-mail\s+smtp\s+smtp\.example\.test:587/u,
        );
        assert.match(
          listedText.stdout,
          /pager-hook\s+webhook\s+http:\/\/127\.0\.0\.1:\d+/u,
        );
        for (const secret of [
          "smtp-env-super-secret",
          "url-secret",
          "hook-bearer-secret",
          "hook-hmac-secret",
          "prod=blue",
        ]) {
          assert.equal(listedText.stdout.includes(secret), false);
        }

        const listedJson = await execCli(world, [
          "sink",
          "list",
          "--output",
          "json",
        ]);
        assert.equal(listedJson.exitCode, 0, listedJson.stderr);
        const parsedJson = JSON.parse(listedJson.stdout) as {
          kind: string;
          data: { sinks: Array<{ name: string; kind: string }> };
        };
        assert.equal(parsedJson.kind, "data");
        assert.deepEqual(
          parsedJson.data.sinks.map((s) => s.name),
          ["ops-mail", "pager-hook"],
        );

        const testedOk = await execCli(world, ["sink", "test", "pager-hook"]);
        assert.equal(testedOk.exitCode, 0, testedOk.stderr);
        assert.match(testedOk.stdout, /Sent test notification to pager-hook/u);
        assert.equal(received.length, 1);
        assert.equal(received[0]?.url, "/ingest?token=url-secret");
        assert.equal(received[0]?.authorization, "Bearer hook-bearer-secret");
        assert.equal(received[0]?.customHeader, "prod=blue");
        assert.ok(received[0]?.idempotencyKey);
        const expectedSig = `sha256=${createHmac("sha256", "hook-hmac-secret")
          .update(received[0].body, "utf8")
          .digest("hex")}`;
        assert.equal(received[0]?.signature, expectedSig);

        failWebhook = true;
        const testedFail = await execCli(world, ["sink", "test", "pager-hook"]);
        assert.equal(testedFail.exitCode, 1);
        assert.match(testedFail.stderr, /could not be delivered/u);
        assert.match(testedFail.stderr, /HTTP 500/u);

        const removed = await execCli(world, [
          "sink",
          "remove",
          "ops-mail",
          "--output",
          "json",
        ]);
        assert.equal(removed.exitCode, 0, removed.stderr);
        assert.equal(JSON.parse(removed.stdout).data.removed, true);

        const removeMissing = await execCli(world, [
          "sink",
          "remove",
          "ops-mail",
        ]);
        assert.equal(removeMissing.exitCode, 1);
        assert.match(removeMissing.stderr, /No notification sink/u);
      } finally {
        await new Promise<void>((resolve) => hookServer.close(() => resolve()));
      }
    });
  });

  void it("renders rule costs, catchup rejections, and online edge agents alongside the filtered alert timeline", async () => {
    await (
      await createTestWorld({ catchupMaxBytes: 1 })
    ).run(async (world) => {
      const client = createScenarioClient(world);
      const t0 = world.clock.now();
      const { edgeToken: routerToken } = await client.issueEdgeToken("router");
      const { edgeToken: nasToken } = await client.issueEdgeToken("nas");

      await client.ingest(routerToken, {
        observerId: "router",
        collectorId: "builtin:system",
        collectorVersion: "1",
        envelopeId: "r-diag-1",
        observedAt: t0,
        leaseMs: 120_000,
        output: {
          topology: { anchors: ["wg:router"] },
          attributes: { "sys.hostname": "router" },
          metrics: [
            { key: "sys.load", kind: "gauge", unit: "count", value: 3 },
            {
              key: "edge.collector.duration_ms",
              kind: "gauge",
              unit: "ms",
              value: 44.5,
            },
            {
              key: "edge.collector.steps",
              kind: "gauge",
              unit: "count",
              value: 19,
            },
            {
              key: "edge.buffer.backlog_count",
              kind: "gauge",
              unit: "count",
              value: 5,
            },
            {
              key: "edge.buffer.backlog_bytes",
              kind: "gauge",
              unit: "bytes",
              value: 2048,
            },
            {
              key: "edge.uplink.last_rtt_ms",
              kind: "gauge",
              unit: "ms",
              value: 12.2,
            },
            {
              key: "edge.uplink.last_success_at",
              kind: "gauge",
              unit: "ms",
              value: t0,
            },
          ],
        },
      });
      await client.ingest(nasToken, {
        observerId: "nas",
        collectorId: "builtin:system",
        collectorVersion: "1",
        envelopeId: "n-diag-1",
        observedAt: t0,
        leaseMs: 120_000,
        output: {
          topology: { anchors: ["wg:nas"] },
          attributes: { "sys.hostname": "nas" },
          metrics: [
            { key: "sys.load", kind: "gauge", unit: "count", value: 1 },
            {
              key: "edge.collector.duration_ms",
              kind: "gauge",
              unit: "ms",
              value: 8.1,
            },
            {
              key: "edge.collector.steps",
              kind: "gauge",
              unit: "count",
              value: 6,
            },
          ],
        },
      });

      const workDir = await mkdtemp(join(tmpdir(), "enoki-diag-"));
      try {
        assert.equal((await execCli(world, ["pull", workDir])).exitCode, 0);
        await writeFile(
          join(workDir, "alerts", "router-hot.ts"),
          `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Router Hot",
  evaluate(ctx) {
    return ctx.self.title === "router" && ctx.self.metric("sys.load") > 2
      ? ctx.warning({ value: ctx.self.metric("sys.load") })
      : ctx.ok();
  },
} satisfies AlertDefinition;
`,
        );
        await writeFile(
          join(workDir, "alerts", "other.ts"),
          `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Other Alert",
  evaluate(ctx) {
    return ctx.self.title === "nas" ? ctx.warning() : ctx.ok();
  },
} satisfies AlertDefinition;
`,
        );
        await writeFile(
          join(workDir, "notifications.ts"),
          `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (ctx.event.alertId === "router-hot") return ctx.suppress("scheduled maintenance");
    return { sinks: [] };
  },
} satisfies NotificationPolicyDefinition;
`,
        );
        const pushRes = await execCli(world, ["push", workDir]);
        assert.equal(pushRes.exitCode, 0, pushRes.stderr);

        const filteredTimeline = await execCli(world, [
          "timeline",
          "--alert",
          "router-hot",
        ]);
        assert.equal(filteredTimeline.exitCode, 0, filteredTimeline.stderr);
        assert.match(filteredTimeline.stdout, /Router Hot\tunknown → warning/u);
        assert.match(filteredTimeline.stdout, /\(scheduled maintenance\)/u);
        assert.equal(filteredTimeline.stdout.includes("Other Alert"), false);

        const brief = await execCli(world, ["brief"]);
        assert.equal(brief.exitCode, 0, brief.stderr);

        const response = await fetch(new URL("/api/ingest", world.url), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${routerToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            observerId: "router",
            collectorId: "builtin:system",
            collectorVersion: "1",
            envelopeId: "historical",
            observedAt: t0 - 120_000,
            leaseMs: 60_000,
            output: {},
          }),
        });
        assert.equal(response.status, 503);

        const diagText = await execCli(world, ["diag"]);
        assert.equal(diagText.exitCode, 0, diagText.stderr);
        const lines = diagText.stdout.split("\n");
        const rules = lines.indexOf("Rule evaluations (sorted by cost):");
        assert.notEqual(rules, -1);
        assert.deepEqual(lines[rules + 1]?.trim().split(/ {2,}/u), [
          "Kind",
          "Rule",
          "Calls",
          "Errors",
          "Duration (last/p95/max)",
          "Steps (last/p95/max)",
          "DB reads",
        ]);
        const routerRule = lines
          .find((line) => line.includes("alerts/router-hot.ts"))
          ?.trim()
          .split(/ {2,}/u);
        assert.equal(routerRule?.length, 7);
        assert.match(
          routerRule[4] ?? "",
          /^\d+\.\d ms \/ \d+\.\d ms \/ \d+\.\d ms$/u,
        );
        assert.match(routerRule[5] ?? "", /^\d+ \/ \d+ \/ \d+$/u);
        assert.match(routerRule[6] ?? "", /^\d+$/u);

        const catchup = lines.indexOf("Async backfill catchup:");
        assert.notEqual(catchup, -1);
        assert.deepEqual(lines[catchup + 1]?.trim().split(/ {2,}/u), [
          "Queue depth",
          "Queued bytes",
          "Oldest pending",
          "Slices",
          "Errors",
          "Rejected",
          "Duration (last/p95/max)",
        ]);
        assert.deepEqual(
          lines[catchup + 2]?.trim().split(/ {2,}/u).slice(0, 6),
          ["0", "0 B", "—", "0", "0", "1"],
        );
        assert.match(diagText.stdout, /Snapshot cache:/u);
        assert.match(diagText.stdout, /Online edge self-observation:/u);
        assert.match(diagText.stdout, /router .* 44\.5 ms/u);
        assert.match(diagText.stdout, /2 KiB/u);
        assert.match(diagText.stdout, /12\.2 ms/u);

        const diagJson = await execCli(world, ["diag", "--output", "json"]);
        assert.equal(diagJson.exitCode, 0, diagJson.stderr);
        const parsed = JSON.parse(diagJson.stdout) as {
          kind: string;
          data: {
            edgeAgents: Array<{
              observerId: string;
              bufferBacklogCount?: number;
              bufferBacklogBytes?: number;
              collectors: Array<{
                collectorId: string;
                durationMs: number;
                steps?: number;
              }>;
            }>;
          };
        };
        assert.equal(parsed.kind, "data");
        assert.equal(parsed.data.edgeAgents.length, 2);
        assert.equal(parsed.data.edgeAgents[0]?.observerId, "router");
        assert.equal(parsed.data.edgeAgents[0]?.bufferBacklogCount, 5);
        assert.equal(parsed.data.edgeAgents[0]?.bufferBacklogBytes, 2048);
        assert.equal(
          parsed.data.edgeAgents[0]?.collectors[0]?.collectorId,
          "builtin:system",
        );
        assert.equal(
          parsed.data.edgeAgents[0]?.collectors[0]?.durationMs,
          44.5,
        );
        assert.equal(parsed.data.edgeAgents[0]?.collectors[0]?.steps, 19);
        assert.equal(parsed.data.edgeAgents[1]?.observerId, "nas");
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    });
  });
});

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

import { diagnosticsSnapshotSchema } from "@enoki/core";
import { createScenarioClient } from "@enoki/test-scenarios";

import type { CliJourney } from "../journey.ts";

const journey: CliJourney = {
  name: "sink-and-diag",
  async run({ command, workDir, world }) {
    const sinkHelp = await command(["sink", "--help"]);
    assert.equal(sinkHelp.exitCode, 0);
    for (const sub of ["list", "set", "remove", "test"]) {
      assert.match(sinkHelp.stdout, new RegExp(`\\b${sub}\\b`, "u"));
    }

    const diagSchema = await command(["diag", "--schema"]);
    assert.equal(diagSchema.exitCode, 0);
    assert.partialDeepStrictEqual(JSON.parse(diagSchema.stdout), {
      kind: "summary",
      command: "diag",
      outputs: {
        default: "text",
        modes: {
          text: { delivery: "atomic", format: "text" },
          json: { delivery: "atomic", format: "structured" },
          structured: { delivery: "atomic", format: "structured" },
        },
      },
    });

    const hookServer = createServer(async (req, res) => {
      for await (const _chunk of req) {
        // drain request body
      }
      res.statusCode = 200;
      res.end("ok");
    });
    await new Promise<void>((resolve) =>
      hookServer.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = hookServer.address();
      assert.ok(address && typeof address === "object");

      const setSmtp = await command(
        [
          "sink",
          "set",
          "ops-smtp",
          "--kind",
          "smtp",
          "--host",
          "smtp.example.test",
          "--port",
          "465",
          "--security",
          "tls",
          "--from",
          "alerts@example.test",
          "--to",
          "oncall@example.test",
          "--username",
          "mailer",
          "--password-env",
          "PACKED_SMTP_SECRET",
          "--reject-unauthorized",
          "false",
        ],
        { PACKED_SMTP_SECRET: "packed-smtp-secret-value" },
      );
      assert.equal(setSmtp.exitCode, 0, setSmtp.stderr);
      assert.equal(setSmtp.stdout.includes("packed-smtp-secret-value"), false);

      const setHook = await command([
        "sink",
        "set",
        "ops-hook",
        "--kind",
        "webhook",
        "--url",
        `http://127.0.0.1:${address.port}/hook?token=packed-secret`,
        "--bearer-token",
        "packed-bearer",
        "--secret",
        "packed-hmac",
        "--header",
        "X-Packed=1",
      ]);
      assert.equal(setHook.exitCode, 0, setHook.stderr);
      assert.equal(setHook.stdout.includes("packed-secret"), false);
      assert.equal(setHook.stdout.includes("packed-bearer"), false);
      assert.equal(setHook.stdout.includes("packed-hmac"), false);

      const listJson = await command(["sink", "list", "--output=json"]);
      assert.equal(listJson.exitCode, 0, listJson.stderr);
      assert.equal(listJson.stdout.includes("packed-smtp-secret-value"), false);
      assert.equal(listJson.stdout.includes("packed-bearer"), false);

      const testHook = await command(["sink", "test", "ops-hook"]);
      assert.equal(testHook.exitCode, 0, testHook.stderr);
      assert.match(testHook.stdout, /Sent test notification to ops-hook/u);

      const removeHook = await command(["sink", "remove", "ops-hook"]);
      assert.equal(removeHook.exitCode, 0, removeHook.stderr);
      assert.match(removeHook.stdout, /Removed notification sink ops-hook/u);

      const client = createScenarioClient(world);
      const t0 = world.clock.now();
      const { edgeToken } = await client.issueEdgeToken("edge-a");
      await client.ingest(edgeToken, {
        observerId: "edge-a",
        collectorId: "builtin:system",
        collectorVersion: "1",
        envelopeId: "e-packed-1",
        observedAt: t0,
        leaseMs: 120_000,
        output: {
          topology: { anchors: ["wg:edge-a"] },
          attributes: { "sys.hostname": "edge-a" },
          metrics: [
            { key: "sys.load", kind: "gauge", unit: "count", value: 9 },
            {
              key: "edge.collector.duration_ms",
              kind: "gauge",
              unit: "ms",
              value: 22.4,
            },
            {
              key: "edge.collector.steps",
              kind: "gauge",
              unit: "count",
              value: 14,
            },
            {
              key: "edge.buffer.backlog_count",
              kind: "gauge",
              unit: "count",
              value: 2,
            },
            {
              key: "edge.buffer.backlog_bytes",
              kind: "gauge",
              unit: "bytes",
              value: 512,
            },
            {
              key: "edge.uplink.last_rtt_ms",
              kind: "gauge",
              unit: "ms",
              value: 7.5,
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

      const rulesDir = join(workDir, "diag-rules");
      assert.equal((await command(["pull", rulesDir])).exitCode, 0);
      await writeFile(
        join(rulesDir, "alerts", "high-load.ts"),
        `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "High Load",
  evaluate(ctx) {
    return ctx.self.metric("sys.load") >= 5 ? ctx.warning({ value: ctx.self.metric("sys.load") }) : ctx.ok();
  },
} satisfies AlertDefinition;
`,
      );
      await writeFile(
        join(rulesDir, "notifications.ts"),
        `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    return ctx.suppress("packed quiet hours");
  },
} satisfies NotificationPolicyDefinition;
`,
      );
      const pushRes = await command(["push", rulesDir]);
      assert.equal(pushRes.exitCode, 0, pushRes.stderr);

      const timeline = await command(["timeline", "--alert", "high-load"]);
      assert.equal(timeline.exitCode, 0, timeline.stderr);
      assert.match(timeline.stdout, /High Load\tunknown → warning/u);
      assert.match(timeline.stdout, /\(packed quiet hours\)/u);

      const diagText = await command(["diag"]);
      assert.equal(diagText.exitCode, 0, diagText.stderr);
      assert.match(diagText.stdout, /Rule evaluations \(sorted by cost\):/u);
      assert.match(diagText.stdout, /Online edge self-observation:/u);
      assert.match(diagText.stdout, /edge-a/u);

      const diagJson = await command(["diag", "--output=json"]);
      assert.equal(diagJson.exitCode, 0, diagJson.stderr);
      const snapshot = diagnosticsSnapshotSchema.parse(
        JSON.parse(diagJson.stdout).data,
      );
      assert.equal(snapshot.edgeAgents.length, 1);
      assert.equal(snapshot.edgeAgents[0]?.observerId, "edge-a");
      assert.equal(snapshot.edgeAgents[0]?.collectors[0]?.steps, 14);

      await writeFile(
        join(rulesDir, "alerts", "global-outage.ts"),
        `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "Global WAN Outage",
  evaluate(ctx) {
    return ctx.critical({ value: "wan-down" });
  }
} satisfies AlertDefinition;
`,
      );
      await writeFile(
        join(rulesDir, "alerts", "load-spike.ts"),
        `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Load Spike",
  evaluate(ctx) {
    return ctx.self.metric("sys.load") >= 50
      ? ctx.critical({ value: ctx.self.metric("sys.load") })
      : ctx.ok();
  }
} satisfies AlertDefinition;
`,
      );
      await writeFile(
        join(rulesDir, "notifications.ts"),
        `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (ctx.event.alertId === "load-spike" && ctx.event.toState === "critical") {
      throw new Error("brief global policy boom");
    }
    return { sinks: [] };
  }
} satisfies NotificationPolicyDefinition;
`,
      );
      const pushGlobal = await command(["push", rulesDir]);
      assert.equal(pushGlobal.exitCode, 0, pushGlobal.stderr);

      const tCrash = world.clock.advance(5_000);
      await client.ingest(edgeToken, {
        observerId: "edge-a",
        collectorId: "builtin:system",
        collectorVersion: "1",
        envelopeId: "e-packed-crash",
        observedAt: tCrash,
        leaseMs: 120_000,
        output: {
          topology: { anchors: ["wg:edge-a"] },
          attributes: { "sys.hostname": "edge-a" },
          metrics: [
            { key: "sys.load", kind: "gauge", unit: "count", value: 95 },
          ],
        },
      });

      const briefText = await command(["brief"]);
      assert.equal(briefText.exitCode, 0, briefText.stderr);
      assert.match(
        briefText.stdout,
        /^Alert \[critical\] global-outage: Global WAN Outage \(wan-down\) \(active /mu,
      );
      assert.match(
        briefText.stdout,
        /^Alert \[warning\] builtin:rule-failed: 规则求值崩溃 \(notifications\.ts\) \(active /mu,
      );

      const briefStructured = await command(["brief", "--output=structured"]);
      assert.equal(briefStructured.exitCode, 0, briefStructured.stderr);
      const briefData = JSON.parse(briefStructured.stdout).data as {
        activeAlerts: Array<{
          alertId: string;
          severity: string;
          scope: string;
          subjectNodeId?: string;
          reading?: { value: unknown };
        }>;
      };
      assert.ok(
        briefData.activeAlerts.some(
          (alert) =>
            alert.alertId === "global-outage" &&
            alert.severity === "critical" &&
            alert.scope === "global" &&
            alert.subjectNodeId === undefined &&
            alert.reading?.value === "wan-down",
        ),
      );
      assert.ok(
        briefData.activeAlerts.some(
          (alert) =>
            alert.alertId === "builtin:rule-failed" &&
            alert.severity === "warning" &&
            alert.scope === "global" &&
            alert.subjectNodeId === undefined &&
            alert.reading?.value === "notifications.ts",
        ),
      );
    } finally {
      await new Promise<void>((resolve) => hookServer.close(() => resolve()));
    }
  },
};

export default journey;

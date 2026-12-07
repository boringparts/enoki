import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

void describe("CLI workspace probes", () => {
  void it("pulls probes/*.ts config and renders countdown and duration probe readings on push --dry-run", async () => {
    await (
      await createTestWorld()
    ).run(async (world) => {
      const client = createScenarioClient(world);
      const t0 = world.clock.now();
      const { edgeToken } = await client.issueEdgeToken("router");
      await client.ingest(edgeToken, {
        observerId: "router",
        collectorId: "builtin:system",
        collectorVersion: "1",
        envelopeId: "r-0",
        observedAt: t0,
        leaseMs: 120_000,
        output: {
          topology: { anchors: ["wg:router"] },
          attributes: {
            "sys.hostname": "router",
            "cert.expires_at": new Date(t0 + 3 * 86_400_000).toISOString(),
          },
          metrics: [
            {
              key: "egress.rtt_ms",
              kind: "gauge",
              unit: "ms",
              value: 42,
            },
          ],
        },
      });

      const workDir = await mkdtemp(join(tmpdir(), "enoki-cli-probes-"));
      try {
        const pull = await execCli(world, ["pull", workDir]);
        assert.equal(pull.exitCode, 0, pull.stderr);
        const tsconfig = await readFile(join(workDir, "tsconfig.json"), "utf8");
        assert.match(tsconfig, /"probes\/\*\.ts"/u);

        await writeFile(
          join(workDir, "probes", "cert-expiry.ts"),
          `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Cert Expiry",
  source: "router",
  evaluate(ctx) {
    const exp = ctx.self.timestamp("cert.expires_at");
    if (exp === undefined) return ctx.unknown();
    return ctx.up({ value: exp, unit: ctx.units.countdown });
  },
} satisfies ProbeDefinition;
`,
          "utf8",
        );
        await writeFile(
          join(workDir, "probes", "rtt.ts"),
          `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Egress RTT",
  source: "router",
  evaluate(ctx) {
    return ctx.up({
      value: ctx.self.metric("egress.rtt_ms"),
      unit: ctx.units.duration,
    });
  },
} satisfies ProbeDefinition;
`,
          "utf8",
        );

        const atIso = new Date(t0).toISOString();
        const textPreview = await execCli(world, [
          "push",
          workDir,
          "--dry-run",
          "--at",
          atIso,
        ]);
        assert.equal(textPreview.exitCode, 0, textPreview.stderr);
        assert.match(
          textPreview.stdout,
          /probes\/cert-expiry\.ts\s+— → up \(剩余 3 天\)\s+\(\d+ steps, \d+\.\d+ ms\)/u,
        );
        assert.match(
          textPreview.stdout,
          /probes\/rtt\.ts\s+— → up \(42 毫秒\)\s+\(\d+ steps, \d+\.\d+ ms\)/u,
        );

        const structuredPreview = await execCli(world, [
          "push",
          workDir,
          "--dry-run",
          "--at",
          atIso,
          "--output=structured",
        ]);
        assert.equal(structuredPreview.exitCode, 0, structuredPreview.stderr);
        const parsed = JSON.parse(structuredPreview.stdout) as {
          data: {
            dryRun: boolean;
            changes: Array<{ path: string; after: { state: string } }>;
          };
        };
        assert.equal(parsed.data.dryRun, true);
        assert.deepEqual(
          parsed.data.changes.map(({ path, after }) => ({
            path,
            state: after.state,
          })),
          [
            { path: "probes/cert-expiry.ts", state: "up" },
            { path: "probes/rtt.ts", state: "up" },
          ],
        );

        await writeFile(
          join(workDir, "alerts", "high-rtt.ts"),
          `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "High RTT",
  description: "Warns when RTT exceeds 20 ms.",
  evaluate(ctx) {
    const rtt = ctx.self.metric("egress.rtt_ms");
    return rtt >= 20 ? ctx.warning({ value: rtt, unit: ctx.units.duration }) : ctx.ok();
  },
} satisfies AlertDefinition;
`,
          "utf8",
        );
        const alertDryRun = await execCli(world, [
          "push",
          workDir,
          "--dry-run",
          "--at",
          atIso,
        ]);
        assert.equal(alertDryRun.exitCode, 0, alertDryRun.stderr);
        assert.match(alertDryRun.stdout, /alerts\/high-rtt\.ts/u);
        assert.match(alertDryRun.stdout, /warning \(42 毫秒\)/u);

        const pushAlerts = await execCli(world, ["push", workDir]);
        assert.equal(pushAlerts.exitCode, 0, pushAlerts.stderr);
        const briefText = await execCli(world, ["brief"]);
        assert.equal(briefText.exitCode, 0, briefText.stderr);
        assert.match(briefText.stdout, /Health: warning/u);
        assert.match(briefText.stdout, /Alert \[warning\] high-rtt: High RTT/u);
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    });
  });
});

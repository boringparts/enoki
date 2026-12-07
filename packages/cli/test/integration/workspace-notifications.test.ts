import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

void describe("CLI workspace notifications", () => {
  void it("pulls SinkName SDK union without sink credentials and previews/pushes/deletes root notifications.ts", async () => {
    await (
      await createTestWorld()
    ).run(async (world) => {
      const client = createScenarioClient(world);
      const t0 = world.clock.now();
      const { edgeToken } = await client.issueEdgeToken("nas");
      await client.ingest(edgeToken, {
        observerId: "nas",
        collectorId: "builtin:system",
        collectorVersion: "1",
        envelopeId: "n-0",
        observedAt: t0,
        leaseMs: 120_000,
        output: {
          topology: { anchors: ["wg:nas"] },
          attributes: { "sys.hostname": "nas" },
          metrics: [
            { key: "sys.load", kind: "gauge", unit: "count", value: 12 },
          ],
        },
      });

      for (const [name, body] of [
        [
          "ops-email",
          {
            kind: "smtp",
            host: "smtp.example.test",
            port: 587,
            security: "starttls",
            auth: { username: "bot", password: "smtp-super-secret" },
            from: "alerts@example.test",
            to: ["oncall@example.test"],
          },
        ],
        [
          "pager-webhook",
          {
            kind: "webhook",
            url: "https://hooks.example.test/secret-path?token=url-secret",
            bearerToken: "bearer-super-secret",
          },
        ],
      ] as const) {
        const res = await fetch(
          new URL(`/api/notification-sinks/${name}`, world.url),
          {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${world.adminToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          },
        );
        assert.equal(res.status, 200);
      }

      const workDir = await mkdtemp(join(tmpdir(), "enoki-cli-notify-"));
      const mirrorDir = await mkdtemp(join(tmpdir(), "enoki-cli-mirror-"));
      try {
        const pull = await execCli(world, ["pull", workDir]);
        assert.equal(pull.exitCode, 0, pull.stderr);

        const sdk = await readFile(join(workDir, ".enoki", "sdk.d.ts"), "utf8");
        const tsconfig = await readFile(join(workDir, "tsconfig.json"), "utf8");
        const stateRaw = await readFile(
          join(workDir, ".enoki", "state.json"),
          "utf8",
        );

        assert.match(
          sdk,
          /export type SinkName = "ops-email" \| "pager-webhook";/u,
        );
        assert.match(tsconfig, /"notifications\.ts"/u);
        for (const secret of [
          "smtp-super-secret",
          "bearer-super-secret",
          "url-secret",
          "secret-path",
        ]) {
          assert.equal(sdk.includes(secret), false);
          assert.equal(tsconfig.includes(secret), false);
          assert.equal(stateRaw.includes(secret), false);
        }

        const policySource = `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route() {
    return { sinks: ["ops-email"], repeatMinutes: 15 };
  },
} satisfies NotificationPolicyDefinition;
`;
        await writeFile(
          join(workDir, "notifications.ts"),
          policySource,
          "utf8",
        );

        const dryRun = await execCli(world, ["push", "--dry-run", workDir]);
        assert.equal(dryRun.exitCode, 0, dryRun.stderr);
        assert.match(
          dryRun.stdout,
          /notifications\.ts\s+— → route \[ops-email\] \(repeat 15m\)\s+\(\d+ steps, [0-9.]+ ms\)/u,
        );

        // Dry-run does not publish notifications.ts to the center.
        const beforePushMirror = await execCli(world, ["pull", mirrorDir]);
        assert.equal(beforePushMirror.exitCode, 0, beforePushMirror.stderr);
        await assert.rejects(stat(join(mirrorDir, "notifications.ts")));

        const push = await execCli(world, ["push", workDir]);
        assert.equal(push.exitCode, 0, push.stderr);

        const afterPushMirror = await execCli(world, ["pull", mirrorDir]);
        assert.equal(afterPushMirror.exitCode, 0, afterPushMirror.stderr);
        assert.equal(
          await readFile(join(mirrorDir, "notifications.ts"), "utf8"),
          policySource,
        );

        // Removing notifications.ts locally pushes deletion and removes it on mirror pull.
        await rm(join(workDir, "notifications.ts"));
        const pushDelete = await execCli(world, ["push", workDir]);
        assert.equal(pushDelete.exitCode, 0, pushDelete.stderr);
        assert.match(
          pushDelete.stdout,
          /notifications\.ts\s+route \[ops-email\] \(repeat 15m\) → —/u,
        );

        const afterDeleteMirror = await execCli(world, ["pull", mirrorDir]);
        assert.equal(afterDeleteMirror.exitCode, 0, afterDeleteMirror.stderr);
        await assert.rejects(stat(join(mirrorDir, "notifications.ts")));
      } finally {
        await rm(workDir, { recursive: true, force: true });
        await rm(mirrorDir, { recursive: true, force: true });
      }
    });
  });
});

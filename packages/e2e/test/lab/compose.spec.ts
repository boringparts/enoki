import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { expect, test } from "@playwright/test";

import { docker } from "../../scripts/lab/command.ts";
import {
  composeProjectResources,
  verifyComposeDeployment,
  type ComposeVerificationResult,
} from "../../scripts/lab/compose.ts";
import { currentUid } from "../../scripts/lab/images.ts";
import { withLab } from "../../scripts/lab/lifecycle.ts";
import { productionBuild } from "../../scripts/lab/production.ts";
import { LabRun } from "../../scripts/lab/run.ts";

test.use({ trace: "off" });

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
const emptyProject = { containers: [], networks: [], volumes: [] } as const;

async function spawnComposeUntilReady(): Promise<{
  readonly child: ReturnType<typeof spawn>;
  readonly info: ComposeVerificationResult;
  readonly getStderr: () => string;
}> {
  const script = `
    import { setTimeout as delay } from "node:timers/promises";
    import { verifyComposeDeployment } from "./scripts/lab/compose.ts";
    await verifyComposeDeployment({
      onReady: async (info, signal) => {
        process.stdout.write("READY:" + JSON.stringify(info) + "\\n");
        await delay(60_000, undefined, { signal });
      },
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: packageRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const info = await new Promise<ComposeVerificationResult>(
    (resolve, reject) => {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        for (const line of stdout.split("\n")) {
          if (line.startsWith("READY:")) {
            resolve(
              JSON.parse(
                line.slice("READY:".length),
              ) as ComposeVerificationResult,
            );
            return;
          }
        }
      });
      child.once("exit", (code, signal) => {
        reject(
          new Error(
            `Compose child exited before ready (${String(code ?? signal)}): ${stderr}`,
          ),
        );
      });
      child.once("error", reject);
    },
  );

  return { child, info, getStderr: () => stderr };
}

test("the root compose deployment keeps observations and knowledge across a restart and tears down cleanly", async () => {
  test.setTimeout(300_000);
  const result = await verifyComposeDeployment();
  expect(result.project).toMatch(
    new RegExp(
      `^enoki-gate-${currentUid()}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$`,
      "u",
    ),
  );
  expect(existsSync(result.envDir)).toBe(false);
  expect(existsSync(result.evidence)).toBe(false);
  expect(existsSync(result.lockFile)).toBe(false);
});

test("compose deployment tears down cleanly on SIGTERM and records per-run failure evidence", async () => {
  test.setTimeout(180_000);
  const { child, info, getStderr } = await spawnComposeUntilReady();
  try {
    expect(info.project).toMatch(
      new RegExp(`^enoki-gate-${currentUid()}-`, "u"),
    );
    expect(existsSync(info.envDir)).toBe(true);
    expect(existsSync(info.lockFile)).toBe(true);

    const exited = once(child, "exit");
    child.kill("SIGTERM");
    const [code, signal] = (await exited) as [number | null, string | null];
    expect(signal).toBeNull();
    expect(code).toBe(1);
    expect(getStderr()).toContain("Lab interrupted by SIGTERM");

    expect(await composeProjectResources(info.project)).toEqual(emptyProject);
    expect(existsSync(info.envDir)).toBe(false);
    expect(existsSync(info.lockFile)).toBe(false);
    expect(existsSync(info.evidence)).toBe(true);
  } finally {
    child.kill("SIGKILL");
    await rm(info.evidence, { recursive: true, force: true });
    await LabRun.clean();
  }
});

test("lab:clean reaps SIGKILL-orphaned compose resources without disturbing active LabRun instances", async () => {
  test.setTimeout(180_000);
  const { image } = await productionBuild();
  await withLab(async (activeRun) => {
    const activeContainer = await activeRun.start(
      "keeper",
      image,
      ["--network=none", "--no-healthcheck", "--entrypoint=sleep"],
      ["infinity"],
    );
    const activeVolume = await activeRun.volume("keeper-data");
    const { child, info } = await spawnComposeUntilReady();
    try {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;

      const beforeClean = await composeProjectResources(info.project);
      expect(beforeClean.containers.length).toBeGreaterThan(0);
      expect(existsSync(info.envDir)).toBe(true);
      expect(existsSync(info.lockFile)).toBe(true);

      await LabRun.clean();

      expect(await composeProjectResources(info.project)).toEqual(emptyProject);
      expect(existsSync(info.envDir)).toBe(false);
      expect(existsSync(info.lockFile)).toBe(false);
      expect(
        await docker("inspect", "-f", "{{.State.Running}}", activeContainer),
      ).toBe("true");
      expect(
        await docker("volume", "inspect", "-f", "{{.Name}}", activeVolume),
      ).toBe(activeVolume);
    } finally {
      child.kill("SIGKILL");
      await rm(info.evidence, { recursive: true, force: true });
    }
  });
});

import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createTestWorld } from "@enoki/api/testing";

import type {
  CliJourney,
  CliJourneyContext,
  CliJourneyResult,
} from "./journey.ts";

const e2eRoot = path.dirname(fileURLToPath(import.meta.url));

/** Loads every `.journey.ts` module in the sibling journeys directory in filename order. */
export async function discoverJourneys(): Promise<readonly CliJourney[]> {
  const journeyRoot = path.join(e2eRoot, "journeys");
  const entries = await readdir(journeyRoot, { withFileTypes: true });
  const journeyFiles = entries
    .filter(
      (entry) =>
        entry.isFile() &&
        (entry.name.endsWith(".journey.ts") ||
          entry.name.endsWith(".journey.js")),
    )
    .map((entry) => entry.name)
    .toSorted();
  return await Promise.all(
    journeyFiles.map(async (fileName) => {
      const loaded = (await import(
        pathToFileURL(path.join(journeyRoot, fileName)).href
      )) as { default: CliJourney };
      return loaded.default;
    }),
  );
}

async function runCommand(options: {
  readonly packedBin: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly world: CliJourneyContext["world"];
}): Promise<CliJourneyResult> {
  return await new Promise((resolve, reject) => {
    const child = options.world.track(
      spawn(options.packedBin, options.args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (exitCode) => {
      resolve({
        exitCode: exitCode ?? 1,
        stdout,
        stderr,
      });
    });
  });
}

/** Runs one installed CLI journey against a fresh center and disposable workspace. */
export async function runJourney(
  journey: CliJourney,
  packedBin: string,
): Promise<void> {
  const workDir = await mkdtemp(path.join(tmpdir(), `cli-${journey.name}-`));
  try {
    const world = await createTestWorld();
    await world.run(async (scope) => {
      await journey.run({
        workDir,
        world: scope,
        command: (args, env) =>
          runCommand({
            packedBin,
            cwd: workDir,
            world: scope,
            args,
            env: {
              ...process.env,
              ENOKI_URL: world.url.href,
              ENOKI_ADMIN_TOKEN: world.adminToken,
              ...env,
            },
          }),
      });
    });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

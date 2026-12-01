import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  networkScenarioNames,
  replaceScenarioArchives,
  type NetworkScenario,
  type ScenarioArchive,
} from "@enoki/test-scenarios";

const directory = await mkdtemp(join(tmpdir(), "enoki-accepted-"));
try {
  const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
  execFileSync(
    process.execPath,
    [
      cli,
      "test",
      "--project=production-lab",
      ...networkScenarioNames.map((name) => name + ".spec.ts"),
    ],
    {
      stdio: "inherit",
      env: { ...process.env, ENOKI_CAPTURE_DIRECTORY: directory },
    },
  );
  const entries = await Promise.all(
    networkScenarioNames.map(async (name) => [
      name,
      JSON.parse(await readFile(join(directory, name + ".json"), "utf8")),
    ]),
  );
  await replaceScenarioArchives(
    Object.fromEntries(entries) as Record<NetworkScenario, ScenarioArchive>,
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}

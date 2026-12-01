import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  archiveContract,
  readScenarioArchive,
  type NetworkScenario,
  type ScenarioArchive,
} from "@enoki/test-scenarios";

/** Only the refresh runner stages captures. The verification task compares against the existing archive. */
export async function verifyArchive(
  name: NetworkScenario,
  archive: ScenarioArchive,
) {
  const staging = process.env.ENOKI_CAPTURE_DIRECTORY;
  if (process.env.npm_lifecycle_event === "lab:snapshots:refresh" && staging) {
    await writeFile(join(staging, name + ".json"), JSON.stringify(archive), {
      flag: "wx",
    });
  } else
    assert.deepEqual(
      archiveContract(archive),
      archiveContract(readScenarioArchive(name)),
      name,
    );
}

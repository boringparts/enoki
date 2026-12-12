import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { pruneSupersededLabImages, resolveWorkspaceDigest } from "./images.ts";

const run = promisify(execFile);
const directory = new URL("../../.local/", import.meta.url);
const buildRecord = new URL("production.json", directory);
// Obsolete single-line image ID file replaced by `production.json`.
const legacyBuildRecord = new URL("production-image", directory);

/** A production image and its root compose file, recorded by the root image preparation task. */
export type ProductionBuild = {
  readonly image: string;
  readonly composeFile: string;
};

export async function productionBuild(): Promise<ProductionBuild> {
  const value: unknown = JSON.parse(await readFile(buildRecord, "utf8"));
  assert.ok(
    typeof value === "object" && value !== null,
    "Missing production build record",
  );
  const { image, composeFile } = value as Record<string, unknown>;
  assert.ok(typeof image === "string", "Missing recorded production image");
  assert.match(image, /^sha256:[0-9a-f]{64}$/u);
  assert.ok(
    typeof composeFile === "string" && isAbsolute(composeFile),
    "Recorded compose file must be an absolute path",
  );
  return { image, composeFile };
}

export async function packedCli(
  url: string,
  adminToken: string,
  args: string[],
): Promise<string> {
  const executable = fileURLToPath(
    import.meta.resolve("@boringparts/enoki/packed-binary"),
  );
  const { stdout } = await run(executable, args, {
    env: { ...process.env, ENOKI_URL: url, ENOKI_ADMIN_TOKEN: adminToken },
    timeout: 45_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

if (import.meta.main) {
  const [, , command, id, composeFile, workspaceArg] = process.argv;
  assert(
    command === "--record-build" &&
      id &&
      /^sha256:[0-9a-f]{64}$/u.test(id) &&
      composeFile &&
      isAbsolute(composeFile),
  );
  await mkdir(directory, { recursive: true });
  const temporary = new URL(randomUUID(), directory);
  await writeFile(
    temporary,
    JSON.stringify({ image: id, composeFile } satisfies ProductionBuild) + "\n",
  );
  await rename(temporary, buildRecord);
  await rm(legacyBuildRecord, { force: true });
  await pruneSupersededLabImages("center", id, {
    workspace: workspaceArg || resolveWorkspaceDigest(),
  });
}

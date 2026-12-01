import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const directory = new URL("../../.local/", import.meta.url);
const imageRecord = new URL("production-image", directory);

export async function productionImage(): Promise<string> {
  const id = (await readFile(imageRecord, "utf8")).trim();
  assert.match(id, /^sha256:[0-9a-f]{64}$/u);
  return id;
}

export async function packedCli(
  url: string,
  adminToken: string,
  args: string[],
): Promise<string> {
  const executable = fileURLToPath(
    import.meta.resolve("@enoki/enoki/packed-binary"),
  );
  const { stdout } = await run(executable, args, {
    env: { ...process.env, ENOKI_URL: url, ENOKI_ADMIN_TOKEN: adminToken },
    timeout: 45_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

if (import.meta.main) {
  const [, , command, id] = process.argv;
  assert(
    command === "--record-image" && id && /^sha256:[0-9a-f]{64}$/u.test(id),
  );
  await mkdir(directory, { recursive: true });
  const temporary = new URL(randomUUID(), directory);
  await writeFile(temporary, id);
  await rename(temporary, imageRecord);
}

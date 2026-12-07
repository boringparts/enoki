import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import {
  notificationPolicyPath,
  rulePathSchema,
  workspaceStateSchema,
  type WorkspaceState,
} from "@enoki/core";

const ruleFolders = ["checks", "alerts", "probes", "lenses"] as const;

async function stat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return undefined;
    throw error;
  }
}

async function readRegular(path: string): Promise<string | undefined> {
  const info = await stat(path);
  if (info === undefined) return undefined;
  if (!info.isFile()) throw new Error("Expected a regular workspace file.");
  return await readFile(path, "utf8");
}

async function writeAtomic(path: string, contents: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Reads or writes only direct workspace files, keeping the base state until writes succeed. */
export async function workspaceFiles(directory: string) {
  async function requireFolder(
    name: string,
    create: boolean,
  ): Promise<boolean> {
    const path = join(directory, name);
    const info = await stat(path);
    if (info?.isDirectory()) return true;
    if (info !== undefined) throw new Error("Expected a workspace directory.");
    if (create) await mkdir(path, { recursive: true });
    return create;
  }

  const statePath = join(directory, ".enoki", "state.json");
  const rawState = (await requireFolder(".enoki", false))
    ? await readRegular(statePath)
    : undefined;
  const state =
    rawState === undefined
      ? undefined
      : workspaceStateSchema.parse(JSON.parse(rawState));
  const files: Record<string, string> = {};
  for (const folder of ruleFolders) {
    if (!(await requireFolder(folder, false))) continue;
    for (const name of (await readdir(join(directory, folder))).sort()) {
      if (!name.endsWith(".ts")) continue;
      const path = rulePathSchema.parse(`${folder}/${name}`);
      const contents = await readRegular(join(directory, path));
      if (contents !== undefined) files[path] = contents;
    }
  }
  const policyContents = await readRegular(
    join(directory, notificationPolicyPath),
  );
  if (policyContents !== undefined) {
    files[notificationPolicyPath] = policyContents;
  }

  return {
    state,
    files,
    async updateState(updated: WorkspaceState): Promise<void> {
      await writeAtomic(statePath, JSON.stringify(updated, null, 2) + "\n");
    },
    async sync(remote: {
      state: WorkspaceState;
      files: Record<string, string>;
      sdk: string;
      tsconfig: string;
    }) {
      const changes = new Map<string, string | undefined>();
      const conflicts: string[] = [];
      for (const path of new Set([
        ...Object.keys(state?.hashes ?? {}),
        ...Object.keys(files),
        ...Object.keys(remote.files),
      ])) {
        const source = files[path];
        const local =
          source === undefined
            ? undefined
            : createHash("sha256").update(source).digest("hex");
        const center = remote.state.hashes[path];
        const base = state?.hashes[path];
        if (local === center || center === base) continue;
        if (local !== base) conflicts.push(path);
        else changes.set(path, remote.files[path]);
      }
      if (conflicts.length > 0) return conflicts;

      for (const folder of [...ruleFolders, ".enoki"])
        await requireFolder(folder, true);
      for (const [path, source] of changes) {
        if (source === undefined)
          await rm(join(directory, path), { force: true });
        else await writeAtomic(join(directory, path), source);
      }
      await writeAtomic(join(directory, "tsconfig.json"), remote.tsconfig);
      await writeAtomic(join(directory, ".enoki", "sdk.d.ts"), remote.sdk);
      await this.updateState(remote.state);
      return [];
    },
  };
}

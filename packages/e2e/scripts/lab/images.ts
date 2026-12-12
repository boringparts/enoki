import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

import { docker } from "./command.ts";

export type LabImageRole = "center" | "systemd" | "openwrt" | "volatile-init";

export type LabImageScope = {
  readonly uid?: string;
  readonly workspace?: string;
};

export const labImageUidLabel = "enoki.lab.uid";
export const labImageWorkspaceLabel = "enoki.lab.workspace";
export const labImageRoleLabel = "enoki.lab.image";

export function currentUid(): string {
  return String(process.getuid!());
}

/**
 * Returns a stable 16-hex digest for the current checkout or git worktree root
 * so concurrent worktrees under the same UID do not prune each other's images.
 */
export function resolveWorkspaceDigest(cwd = process.cwd()): string {
  let root = "";
  try {
    root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    root = "";
  }
  if (!root) {
    try {
      root = execFileSync(
        "pnpm",
        ["--workspace-root", "exec", "node", "-p", "process.cwd()"],
        {
          cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        },
      ).trim();
    } catch {
      root = "";
    }
  }
  const canonical = realpathSync(root || cwd);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/** Builds CLI `--label` arguments for tagging lab-built Docker images without touching Dockerfiles. */
export function labImageBuildLabels(
  role: LabImageRole,
  scope: LabImageScope = {},
): string[] {
  const uid = scope.uid ?? currentUid();
  const workspace = scope.workspace ?? resolveWorkspaceDigest();
  return [
    "--label",
    `${labImageUidLabel}=${uid}`,
    "--label",
    `${labImageWorkspaceLabel}=${workspace}`,
    "--label",
    `${labImageRoleLabel}=${role}`,
  ];
}

/** Lists full `sha256:` image digests matching the given Enoki lab ownership labels. */
export async function listLabImages(
  options: LabImageScope & { readonly role?: LabImageRole } = {},
): Promise<string[]> {
  const uid = options.uid ?? currentUid();
  const filters = [
    "--filter",
    `label=${labImageUidLabel}=${uid}`,
    "--filter",
    options.role === undefined
      ? `label=${labImageRoleLabel}`
      : `label=${labImageRoleLabel}=${options.role}`,
  ];
  if (options.workspace !== undefined) {
    filters.push(
      "--filter",
      `label=${labImageWorkspaceLabel}=${options.workspace}`,
    );
  }
  // Untagged `--iidfile` builds are hidden by default on the containerd image store without `-a`.
  const output = await docker(
    "image",
    "ls",
    "-a",
    "--no-trunc",
    "-q",
    ...filters,
  );
  return [...new Set(output.split(/\s+/u).filter(Boolean))];
}

/**
 * Removes superseded lab images for one `(uid, workspace, role)` tuple after a fresh build.
 * Images currently referenced by containers are skipped rather than force-removed.
 */
export async function pruneSupersededLabImages(
  role: LabImageRole,
  keepImageId: string,
  scope: LabImageScope = {},
): Promise<{
  readonly removed: readonly string[];
  readonly skippedInUse: readonly string[];
}> {
  const uid = scope.uid ?? currentUid();
  const workspace = scope.workspace ?? resolveWorkspaceDigest();
  const existing = await listLabImages({ uid, workspace, role });
  const removed: string[] = [];
  const skippedInUse: string[] = [];

  for (const id of existing) {
    if (id === keepImageId) continue;
    try {
      await docker("image", "rm", id);
      removed.push(id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/no such image/iu.test(message)) continue;
      if (/conflict:|being used by|in use by/iu.test(message)) {
        skippedInUse.push(id);
        continue;
      }
      throw error;
    }
  }

  return { removed, skippedInUse };
}

/**
 * Removes all Enoki lab images owned by `uid` across all workspaces.
 * Never uses `-f`; fails if any image is still referenced after orphan container teardown.
 */
export async function removeAllLabImages(
  options: { readonly uid?: string } = {},
): Promise<readonly string[]> {
  const uid = options.uid ?? currentUid();
  const existing = await listLabImages({ uid });
  const removed: string[] = [];
  const errors: string[] = [];

  for (const id of existing) {
    try {
      await docker("image", "rm", id);
      removed.push(id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/no such image/iu.test(message)) continue;
      errors.push(`${id}: ${message}`);
    }
  }

  if (errors.length > 0) {
    throw new Error(`Failed to remove lab images:\n${errors.join("\n")}`);
  }
  return removed;
}

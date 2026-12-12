import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { installCli, packCli, type PackedPackage } from "./packed-consumer.ts";

const activeLinkName = "packed-enoki";

export type PrepareLabCliOptions = {
  readonly cacheDir?: string;
  readonly turboHash?: string;
  readonly pack?: (stagingDir: string) => PackedPackage;
  readonly install?: (consumerDir: string, cli: PackedPackage) => string;
};

/**
 * Returns a stable advisory lock path outside `cacheDir` so `cleanLabCli` can remove
 * `cacheDir` safely without unlinking the lock inode held by concurrent callers.
 */
export function labCliLockPath(cacheDir = path.resolve(".local")): string {
  const digest = createHash("sha256")
    .update(path.resolve(cacheDir))
    .digest("hex")
    .slice(0, 16);
  return path.join(tmpdir(), `enoki-lab-cli-${digest}.lock`);
}

/** Serializes cache preparation and cleanup via an advisory lock external to `cacheDir`. */
function withCacheLock<T>(cacheDir: string, work: () => T): T {
  const lockPath = labCliLockPath(cacheDir);
  // Pass fd 3 to flock so the lock stays attached to Node's open file description until closed.
  const fd = openSync(lockPath, "a+", 0o600);
  try {
    const attempt = spawnSync("flock", ["-w", "120", "-E", "42", "3"], {
      stdio: ["ignore", "ignore", "pipe", fd],
    });
    if (attempt.status !== 0) {
      throw new Error(
        `Cannot lock ${lockPath}: ${String(attempt.error ?? attempt.stderr ?? attempt.status)}`,
      );
    }
    return work();
  } finally {
    closeSync(fd);
  }
}

/**
 * Packs and installs the published CLI into a content-addressed cache directory,
 * atomically points `packed-enoki` at the new binary, and prunes superseded entries.
 */
export function prepareLabCli(options: PrepareLabCliOptions = {}): string {
  const cacheDir = options.cacheDir ?? path.resolve(".local");
  const turboHash = options.turboHash ?? process.env.TURBO_HASH ?? "direct";
  const pack = options.pack ?? packCli;
  const install = options.install ?? installCli;

  return withCacheLock(cacheDir, () => {
    mkdirSync(cacheDir, { recursive: true });
    const staging = mkdtempSync(path.join(cacheDir, "install-"));
    let digest: string;
    const linkPath = path.join(cacheDir, activeLinkName);
    try {
      const cli = pack(staging);
      // Turbo includes the locked dependency graph and preparation code in its task hash.
      digest = createHash("sha256")
        .update(turboHash)
        .update(cli.integrity)
        .digest("hex");
      const directory = path.join(cacheDir, digest);
      if (!existsSync(directory)) {
        install(path.join(staging, "consumer"), cli);
        renameSync(staging, directory);
      }
      const temporaryLink = path.join(cacheDir, randomUUID());
      symlinkSync(
        path.join(digest, "consumer", "node_modules", ".bin", "enoki"),
        temporaryLink,
      );
      renameSync(temporaryLink, linkPath);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }

    const keep = new Set([activeLinkName, digest]);
    for (const entry of readdirSync(cacheDir)) {
      if (!keep.has(entry)) {
        rmSync(path.join(cacheDir, entry), { recursive: true, force: true });
      }
    }
    return linkPath;
  });
}

/** Removes the local unpacked CLI cache directory idempotently under the preparation lock. */
export function cleanLabCli(cacheDir = path.resolve(".local")): void {
  withCacheLock(cacheDir, () => {
    rmSync(cacheDir, { recursive: true, force: true });
  });
}

const mainFile = process.argv[1];
if (
  mainFile !== undefined &&
  pathToFileURL(path.resolve(mainFile)).href === import.meta.url
) {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    prepareLabCli();
  } else if (args.length === 1 && args[0] === "--clean") {
    cleanLabCli();
  } else {
    throw new Error("Usage: prepare-lab-cli.ts [--clean]");
  }
}

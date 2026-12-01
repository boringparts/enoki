import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

type PackedPackage = { name: string; filename: string; integrity: string };

/** Pack the CLI and its unpublished runtime dependencies through their package entry points. */
export function packCli(directory: string): PackedPackage[] {
  return JSON.parse(
    execFileSync(
      "pnpm",
      [
        "--workspace-root",
        "--filter-prod",
        "@enoki/enoki...",
        "pack",
        "--pack-destination",
        directory,
        "--json",
      ],
      { encoding: "utf8" },
    ),
  ) as PackedPackage[];
}

/** Install the release tarball as a consumer would, with unpublished dependencies supplied locally. */
export function installCli(
  directory: string,
  packages: PackedPackage[],
): string {
  const cli = packages.find(({ name }) => name === "@enoki/enoki");
  assert(cli, "Missing CLI package");
  const overrides = Object.fromEntries(
    packages
      .filter((pkg) => pkg !== cli)
      .map(({ name, filename }) => [
        name,
        `file:${path.relative(directory, filename)}`,
      ]),
  );
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify({
      name: "isolated-cli-consumer",
      private: true,
      type: "module",
      overrides,
    }),
  );
  execFileSync(
    "npm",
    [
      "install",
      "--prefer-offline",
      "--no-audit",
      "--no-fund",
      "--ignore-scripts=false",
      cli.filename,
    ],
    { cwd: directory, stdio: "inherit" },
  );
  return path.join(directory, "node_modules", ".bin", "enoki");
}

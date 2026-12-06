import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export type PackedPackage = {
  name: string;
  filename: string;
  integrity: string;
};

const cliPackageName = "@boringparts/enoki";

/**
 * Packs the public CLI tarball. The private core workspace is already inlined in
 * `dist`, so this is the only artifact a consumer needs.
 */
export function packCli(directory: string): PackedPackage {
  const packed = JSON.parse(
    execFileSync(
      "pnpm",
      [
        "--workspace-root",
        "--filter",
        cliPackageName,
        "pack",
        "--pack-destination",
        directory,
        "--json",
      ],
      { encoding: "utf8" },
    ),
  ) as PackedPackage | PackedPackage[];
  const packages = Array.isArray(packed) ? packed : [packed];
  assert.equal(
    packages.length,
    1,
    `Expected one packed CLI tarball, got ${String(packages.length)}`,
  );
  const cli = packages[0];
  assert(cli, "Missing packed CLI package");
  assert.equal(cli.name, cliPackageName);
  return cli;
}

/** Installs the release tarball into a clean consumer directory as npm would. */
export function installCli(directory: string, cli: PackedPackage): string {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify({
      name: "isolated-cli-consumer",
      private: true,
      type: "module",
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

  const installedManifest = JSON.parse(
    readFileSync(
      path.join(directory, "node_modules", cliPackageName, "package.json"),
      "utf8",
    ),
  ) as { readonly dependencies?: Readonly<Record<string, string>> };
  assert.deepEqual(
    Object.keys(installedManifest.dependencies ?? {}).filter((name) =>
      name.startsWith("@enoki/"),
    ),
    [],
    "Installed CLI must not declare private workspace dependencies",
  );
  assert.equal(
    existsSync(path.join(directory, "node_modules", "@enoki")),
    false,
    "Installed CLI leaked a private workspace dependency",
  );

  const binary = path.join(directory, "node_modules", ".bin", "enoki");
  assert.ok(existsSync(binary), `Missing installed CLI binary: ${binary}`);
  return binary;
}

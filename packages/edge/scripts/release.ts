import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { targets } from "./release-targets.ts";

const targetDir = "target";
const archiveDir = join(targetDir, "release-archives");
const fixtureDir = join(archiveDir, "fixture");
const exportDir = process.env.ENOKI_EDGE_RELEASE_ARCHIVE_DIR;
mkdirSync(fixtureDir, { recursive: true });
if (exportDir !== undefined) mkdirSync(exportDir, { recursive: true });

const archives: string[] = [];
const fixtures: string[] = [];
const filenames: string[] = [];
for (const [target, machine] of targets) {
  const releaseDir = join(targetDir, target, "release");
  const binary = join(releaseDir, "enoki-edge");
  const headers = execFileSync(
    "readelf",
    [
      "--file-header",
      "--program-headers",
      "--dynamic",
      "--section-headers",
      "--wide",
      binary,
    ],
    { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } },
  );
  assert.equal(/^\s*Class:\s*(\S+)/mu.exec(headers)?.[1], "ELF64", binary);
  assert.equal(/^\s*Machine:\s*(.+)$/mu.exec(headers)?.[1], machine, binary);
  assert.doesNotMatch(headers, /^\s*INTERP\s|\(NEEDED\)/mu, binary);
  assert.doesNotMatch(headers, /\s\.(?:symtab|debug_[^\s]+)\s/u, binary);
  const artifact = readFileSync(binary);
  const binarySha256 = createHash("sha256").update(artifact).digest("hex");
  console.log(`${binarySha256}  ${binary} (${artifact.length} bytes)`);
  const filename = `enoki-edge-${target.replace("-unknown", "")}.tar.gz`;
  filenames.push(filename);
  archives.push(pack(releaseDir, archiveDir, filename));
  fixtures.push(
    pack(join(targetDir, target, "upgrade-fixture"), fixtureDir, filename),
  );
}

const native = targets.find(([, , arch]) => arch === process.arch);
assert.ok(native, "Release validation requires an x64 or arm64 build host");
const version = reportedVersion(native[0], "release");
if (process.env.ENOKI_EDGE_RELEASE_VERSION !== undefined)
  assert.equal(version, process.env.ENOKI_EDGE_RELEASE_VERSION);
writeFileSync(join(archiveDir, "VERSION"), version + "\n");
writeFileSync(
  join(fixtureDir, "VERSION"),
  reportedVersion(native[0], "upgrade-fixture") + "\n",
);
writeFileSync(join(archiveDir, "SHA256SUMS"), archives.toSorted().join(""));
writeFileSync(join(fixtureDir, "SHA256SUMS"), fixtures.toSorted().join(""));
copyFileSync("assets/install.sh", join(archiveDir, "install.sh"));

if (exportDir !== undefined && resolve(exportDir) !== resolve(archiveDir)) {
  for (const filename of [
    "install.sh",
    "VERSION",
    "SHA256SUMS",
    ...filenames,
  ]) {
    copyFileSync(join(archiveDir, filename), join(exportDir, filename));
  }
}

function reportedVersion(target: string, directory: string): string {
  const reported = execFileSync(
    join(targetDir, target, directory, "enoki-edge"),
    ["--version"],
    { encoding: "utf8" },
  ).trim();
  const version = /^enoki-edge (\S+)$/u.exec(reported)?.[1];
  assert.ok(version, "Expected the edge binary to report its release version");
  return version;
}

function pack(source: string, destination: string, filename: string): string {
  const archive = join(destination, filename);
  // A restored binary has a new filesystem mtime. Keep the release archive reproducible.
  execFileSync(
    "tar",
    [
      "--mtime=@0",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "-C",
      source,
      "-czf",
      archive,
      "enoki-edge",
    ],
    { stdio: "inherit" },
  );
  const bytes = readFileSync(archive);
  const hash = createHash("sha256").update(bytes).digest("hex");
  console.log(`${hash}  ${archive} (${bytes.length} bytes)`);
  return `${hash}  ${filename}\n`;
}

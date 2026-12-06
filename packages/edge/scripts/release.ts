import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const targets = [
  ["x86_64-unknown-linux-musl", "Advanced Micro Devices X86-64"],
  ["aarch64-unknown-linux-musl", "AArch64"],
] as const;
const targetDir = "target";
const archiveDir = join(targetDir, "release-archives");
const exportDir = process.env.ENOKI_EDGE_RELEASE_ARCHIVE_DIR;
mkdirSync(archiveDir, { recursive: true });
if (exportDir !== undefined) mkdirSync(exportDir, { recursive: true });

const archives: { filename: string; sha256: string }[] = [];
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
  const archive = join(archiveDir, filename);
  // A restored binary has a new filesystem mtime. Keep the release archive reproducible.
  execFileSync(
    "tar",
    [
      "--mtime=@0",
      "--owner=0",
      "--group=0",
      "--numeric-owner",
      "-C",
      releaseDir,
      "-czf",
      archive,
      "enoki-edge",
    ],
    {
      stdio: "inherit",
    },
  );
  const archiveBytes = readFileSync(archive);
  const archiveSha256 = createHash("sha256").update(archiveBytes).digest("hex");
  console.log(`${archiveSha256}  ${archive} (${archiveBytes.length} bytes)`);
  archives.push({ filename, sha256: archiveSha256 });
  if (exportDir !== undefined && resolve(exportDir) !== resolve(archiveDir)) {
    const destination = join(exportDir, filename);
    copyFileSync(archive, destination);
    console.log(destination);
  }
}

const checksums = archives
  .toSorted((left, right) =>
    left.filename < right.filename
      ? -1
      : left.filename > right.filename
        ? 1
        : 0,
  )
  .map(({ filename, sha256 }) => `${sha256}  ${filename}\n`)
  .join("");
const checksumPath = join(archiveDir, "SHA256SUMS");
writeFileSync(checksumPath, checksums);
console.log(checksumPath);
if (exportDir !== undefined && resolve(exportDir) !== resolve(archiveDir)) {
  const destination = join(exportDir, "SHA256SUMS");
  writeFileSync(destination, checksums);
  console.log(destination);
}

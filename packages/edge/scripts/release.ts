import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const targets = [
  ["x86_64-unknown-linux-musl", "Advanced Micro Devices X86-64"],
  ["aarch64-unknown-linux-musl", "AArch64"],
] as const;
const targetDir = "target";
const build = spawnSync(
  "cargo",
  [
    "zigbuild",
    "--release",
    "--locked",
    "--target-dir",
    targetDir,
    ...targets.flatMap(([target]) => ["--target", target]),
  ],
  { stdio: "inherit" },
);
if (build.error !== undefined) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);

for (const [target, machine] of targets) {
  const binary = join(targetDir, target, "release", "enoki-edge");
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
  const sha256 = createHash("sha256").update(artifact).digest("hex");
  console.log(`${sha256}  ${binary} (${artifact.length} bytes)`);
}

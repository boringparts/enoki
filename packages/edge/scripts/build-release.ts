import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { targets } from "./release-targets.ts";

const args = [
  "zigbuild",
  "--release",
  "--locked",
  "--target-dir",
  "target",
  ...targets.flatMap(([target]) => ["--target", target]),
];

// Compile a lower release for the lab. Reuse the dependency build for the
// publishable binaries while keeping the fixture out of the publication assets.
execFileSync("cargo", args, {
  stdio: "inherit",
  env: { ...process.env, ENOKI_EDGE_RELEASE_VERSION: "0.0.0" },
});
for (const [target] of targets) {
  const release = join("target", target, "release");
  const fixture = join("target", target, "upgrade-fixture", "enoki-edge");
  mkdirSync(dirname(fixture), { recursive: true });
  copyFileSync(join(release, "enoki-edge"), fixture);
}

execFileSync("cargo", args, { stdio: "inherit" });

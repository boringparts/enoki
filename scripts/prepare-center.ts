import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const directory = await mkdtemp(path.join(tmpdir(), "enoki-center-build-"));
try {
  const iidfile = path.join(directory, "image-id");
  // Nested Docker bridges can lack the host route to the package registry.
  execFileSync(
    "docker",
    ["build", "--network=host", "--iidfile", iidfile, "."],
    {
      stdio: "inherit",
    },
  );
  execFileSync(
    "pnpm",
    [
      "--filter",
      "@enoki/e2e",
      "exec",
      "node",
      "scripts/lab/production.ts",
      "--record-image",
      (await readFile(iidfile, "utf8")).trim(),
    ],
    { stdio: "inherit" },
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}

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
  // The e2e deployment gate runs this single production compose file, so record its absolute path with the image.
  const composeFile = path.resolve(import.meta.dirname, "..", "compose.yaml");
  execFileSync(
    "pnpm",
    [
      "--filter",
      "@enoki/e2e",
      "exec",
      "node",
      "scripts/lab/production.ts",
      "--record-build",
      (await readFile(iidfile, "utf8")).trim(),
      composeFile,
    ],
    { stdio: "inherit" },
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}

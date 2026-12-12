import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const uid = String(process.getuid!());

function resolveWorkspaceDigest(): string {
  let root = "";
  try {
    root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    root = "";
  }
  return createHash("sha256")
    .update(realpathSync(root || repoRoot))
    .digest("hex")
    .slice(0, 16);
}

async function acquirePrepareLock(workspace: string) {
  const engine = execFileSync("docker", ["info", "--format", "{{.ID}}"], {
    encoding: "utf8",
  }).trim();
  if (!engine) {
    throw new Error("Local Docker daemon did not return its ID");
  }
  const daemonDigest = createHash("sha256")
    .update(engine)
    .digest("hex")
    .slice(0, 16);
  const stateDir = path.join(
    userInfo().homedir,
    ".local",
    "state",
    "enoki-lab",
    `${uid}-${daemonDigest}`,
  );
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(stateDir, `prepare-center-${workspace}.lock`);
  // Pass fd 3 to flock so the lock stays attached to Node's open file description until closed.
  const file = await open(lockPath, "a+", 0o600);
  const attempt = spawnSync("flock", ["-w", "120", "-E", "42", "3"], {
    stdio: ["ignore", "ignore", "pipe", file.fd],
  });
  if (attempt.status !== 0) {
    await file.close();
    throw new Error(
      `Cannot lock ${lockPath}: ${String(attempt.error ?? attempt.stderr ?? attempt.status)}`,
    );
  }
  return file;
}

const workspace = resolveWorkspaceDigest();
const guard = await acquirePrepareLock(workspace);
try {
  const directory = await mkdtemp(path.join(tmpdir(), "enoki-center-build-"));
  try {
    const iidfile = path.join(directory, "image-id");
    // Nested Docker bridges can lack the host route to the package registry.
    execFileSync(
      "docker",
      [
        "build",
        "--network=host",
        "--label",
        `enoki.lab.uid=${uid}`,
        "--label",
        `enoki.lab.workspace=${workspace}`,
        "--label",
        "enoki.lab.image=center",
        "--iidfile",
        iidfile,
        ".",
      ],
      {
        stdio: "inherit",
      },
    );
    // The e2e deployment gate runs this single production compose file, so record its absolute path with the image.
    const composeFile = path.resolve(repoRoot, "compose.yaml");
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
        workspace,
      ],
      { stdio: "inherit" },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
} finally {
  await guard.close();
}

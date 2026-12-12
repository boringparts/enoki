import { spawnSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { open, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { docker, kernel, redact, saveDockerLog } from "./command.ts";
import { currentUid, removeAllLabImages } from "./images.ts";

const defaultResults = fileURLToPath(
  new URL("../../test-results/", import.meta.url),
);
const defaultLocal = fileURLToPath(new URL("../../.local/", import.meta.url));
const defaultReport = fileURLToPath(
  new URL("../../playwright-report/", import.meta.url),
);
const labRunPattern =
  /^enoki-lab-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

function composeProjectPattern(uid: string): RegExp {
  return new RegExp(
    `^enoki-gate-${uid}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$`,
    "u",
  );
}

function ownerLabel(uid: string): string {
  return `enoki.lab.uid=${uid}`;
}

export type LabRegistryOptions = {
  readonly uid?: string;
  readonly stateDir?: string;
  readonly localDir?: string;
  readonly resultsDir?: string;
};

export type LabDeepCleanOptions = LabRegistryOptions & {
  readonly reportDir?: string;
};

export type ComposeLease = {
  readonly project: string;
  readonly envDir: string;
  readonly evidence: string;
  readonly lockFile: string;
  /**
   * Removes `envDir` and releases the advisory lock. Pass `cleanTeardown: true` only after
   * Docker resources are confirmed gone; `false` retains `lockFile` so subsequent orphan scans retry.
   */
  readonly release: (cleanTeardown: boolean) => Promise<void>;
};

async function resolveRegistryDir(uid = currentUid()): Promise<string> {
  const engine = await docker("info", "--format", "{{.ID}}");
  if (!engine.trim())
    throw new Error("Local Docker daemon did not return its ID");
  const digest = createHash("sha256").update(engine).digest("hex").slice(0, 16);
  // Every client of this daemon must see the same user locks, even with a different HOME.
  const dir = join(
    userInfo().homedir,
    ".local",
    "state",
    "enoki-lab",
    `${uid}-${digest}`,
  );
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Holds an advisory `flock` via fd 3 so Node and `flock` share the open file description;
 * the lock remains held after `flock` exits until Node closes `file` or the process dies.
 */
async function lockWithFlock(
  path: string,
  wait: boolean,
): Promise<FileHandle | undefined> {
  const file = await open(path, "a+", 0o600);
  const attempt = spawnSync(
    "flock",
    [...(wait ? ["-w", "120"] : ["-n"]), "-E", "42", "3"],
    {
      stdio: ["ignore", "ignore", "pipe", file.fd],
    },
  );
  if (attempt.status === 0) return file;
  await file.close();
  if (!wait && attempt.status === 42) return undefined;
  throw new Error(
    `Cannot lock ${path}: ${String(attempt.error ?? attempt.stderr ?? attempt.status)}`,
  );
}

/**
 * Acquires a blocking advisory `flock` on `path` (up to 120s).
 * Callers must close the returned `FileHandle` to release the lock; process death also releases it.
 */
export async function acquireLock(path: string): Promise<FileHandle> {
  const file = await lockWithFlock(path, true);
  if (file === undefined) {
    throw new Error(`Cannot lock ${path}: unexpected contention`);
  }
  return file;
}

/**
 * Attempts a non-blocking advisory `flock` on `path`.
 * Returns `undefined` when another process currently holds the lock, otherwise an open `FileHandle`
 * that the caller must close.
 */
export function tryAcquireLock(path: string): Promise<FileHandle | undefined> {
  return lockWithFlock(path, false);
}

/** Removes all Docker containers (`-f -v`), networks, and volumes matching `filters`. */
async function removeDockerResources(
  filters: readonly string[],
): Promise<string[]> {
  const errors: string[] = [];
  for (const kind of ["container", "network", "volume"] as const) {
    try {
      const output = await docker(
        kind,
        "ls",
        ...(kind === "container" ? ["-a"] : []),
        "-q",
        ...filters,
      );
      for (const id of output.split(/\s+/u).filter(Boolean)) {
        try {
          await docker(
            kind,
            "rm",
            ...(kind === "container" ? ["-f", "-v"] : []),
            id,
          );
        } catch (error) {
          errors.push(String(error));
        }
      }
    } catch (error) {
      errors.push(String(error));
    }
  }
  return errors;
}

/** Removes all Docker containers, networks, and volumes tagged with a compose project name. */
export function reapComposeResources(project: string): Promise<string[]> {
  return removeDockerResources([
    "--filter",
    `label=com.docker.compose.project=${project}`,
  ]);
}

async function discoverRuns(
  uid: string,
  dir: string,
): Promise<{
  readonly labNames: readonly string[];
  readonly composeNames: readonly string[];
}> {
  const owner = ownerLabel(uid);
  const composePattern = composeProjectPattern(uid);
  const labNames = new Set<string>();
  const composeNames = new Set<string>();

  for (const entry of await readdir(dir)) {
    if (labRunPattern.test(entry)) labNames.add(entry);
    else if (composePattern.test(entry)) composeNames.add(entry);
  }

  // Docker may retain volumes and stopped containers across host reboots
  // or a lost registry. Rediscover both LabRun and Compose runs by exact labels.
  for (const kind of ["container", "volume", "network"] as const) {
    const ownedLab = await docker(
      kind,
      "ls",
      ...(kind === "container" ? ["-a"] : []),
      "--filter",
      `label=${owner}`,
      "--filter",
      "label=enoki.lab.run",
      "--format",
      '{{.Label "enoki.lab.run"}}',
    );
    for (const name of ownedLab.split("\n")) {
      if (labRunPattern.test(name)) labNames.add(name);
    }

    const ownedCompose = await docker(
      kind,
      "ls",
      ...(kind === "container" ? ["-a"] : []),
      "--filter",
      "label=com.docker.compose.project",
      "--format",
      '{{.Label "com.docker.compose.project"}}',
    );
    for (const project of ownedCompose.split("\n")) {
      if (composePattern.test(project)) composeNames.add(project);
    }
  }

  return {
    labNames: [...labNames].toSorted(),
    composeNames: [...composeNames].toSorted(),
  };
}

async function reapComposeOrphan(
  project: string,
  dir: string,
  localDir: string,
  held: FileHandle,
): Promise<void> {
  try {
    const errors = await reapComposeResources(project);
    await rm(join(localDir, project), { recursive: true, force: true });
    if (errors.length > 0) {
      throw new Error(
        `Failed to finish compose orphan cleanup for ${project}:\n${redact(errors.join("\n"))}`,
      );
    }
    await rm(join(dir, project), { force: true });
  } finally {
    await held.close();
  }
}

type RegistryContext = {
  readonly uid: string;
  readonly dir: string;
  readonly localDir: string;
  readonly resultsDir: string;
};

async function withRegistryGuard<T>(
  options: LabRegistryOptions,
  work: (context: RegistryContext) => Promise<T>,
): Promise<T> {
  const uid = options.uid ?? currentUid();
  const dir = options.stateDir ?? (await resolveRegistryDir(uid));
  const localDir = options.localDir ?? defaultLocal;
  const resultsDir = options.resultsDir ?? defaultResults;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const guard = await acquireLock(join(dir, "registry.lock"));
  try {
    return await work({ uid, dir, localDir, resultsDir });
  } finally {
    await guard.close();
  }
}

export class LabRun {
  readonly name: string;
  readonly evidence: string;
  readonly labels: string[];
  private readonly uid: string;
  private readonly dir: string;
  private readonly held: FileHandle;

  private constructor(
    name: string,
    uid: string,
    dir: string,
    resultsDir: string,
    held: FileHandle,
  ) {
    this.name = name;
    this.uid = uid;
    this.evidence = join(resultsDir, name.slice("enoki-lab-".length));
    this.labels = [
      "--label",
      ownerLabel(uid),
      "--label",
      `enoki.lab.run=${name}`,
    ];
    this.dir = dir;
    this.held = held;
  }

  private static async reapOrphans(
    context: RegistryContext,
    failOnActive: boolean,
  ): Promise<void> {
    const { uid, dir, localDir, resultsDir } = context;
    const { labNames, composeNames } = await discoverRuns(uid, dir);
    const activeRuns: string[] = [];
    const orphanLabs: { readonly name: string; readonly held: FileHandle }[] =
      [];
    const orphanComposes: {
      readonly project: string;
      readonly held: FileHandle;
    }[] = [];

    try {
      for (const name of labNames) {
        const held = await tryAcquireLock(join(dir, name));
        if (held) orphanLabs.push({ name, held });
        else activeRuns.push(name);
      }
      for (const project of composeNames) {
        const held = await tryAcquireLock(join(dir, project));
        if (held) orphanComposes.push({ project, held });
        else activeRuns.push(project);
      }
      if (failOnActive && activeRuns.length > 0) {
        throw new Error(
          `Refusing lab:clean:all while active lab runs are still running: ${activeRuns.join(", ")}`,
        );
      }
      while (orphanLabs.length > 0) {
        const { name, held } = orphanLabs.shift()!;
        const orphan = new LabRun(name, uid, dir, resultsDir, held);
        await orphan.close(
          new Error("Previous lab process exited before cleanup"),
        );
      }
      while (orphanComposes.length > 0) {
        const { project, held } = orphanComposes.shift()!;
        await reapComposeOrphan(project, dir, localDir, held);
      }
    } finally {
      await Promise.all([
        ...orphanLabs.map(({ held }) => held.close()),
        ...orphanComposes.map(({ held }) => held.close()),
      ]);
    }
  }

  static create(): Promise<LabRun> {
    return withRegistryGuard({}, async (context) => {
      await LabRun.reapOrphans(context, false);
      const name = `enoki-lab-${randomUUID()}`;
      const held = await tryAcquireLock(join(context.dir, name));
      if (!held) throw new Error("Lab run ID already held");
      return new LabRun(
        name,
        context.uid,
        context.dir,
        context.resultsDir,
        held,
      );
    });
  }

  /**
   * Reaps idle orphans, then reserves a UID-scoped Compose project name and advisory lock.
   * Callers must invoke `lease.release(cleanTeardown)` when done.
   */
  static reserveCompose(
    options: LabRegistryOptions = {},
  ): Promise<ComposeLease> {
    return withRegistryGuard(options, async (context) => {
      await LabRun.reapOrphans(context, false);
      const project = `enoki-gate-${context.uid}-${randomUUID()}`;
      const lockFile = join(context.dir, project);
      const held = await tryAcquireLock(lockFile);
      if (!held) throw new Error("Compose run ID already held");
      const envDir = join(context.localDir, project);
      const evidence = join(context.resultsDir, project);
      return {
        project,
        envDir,
        evidence,
        lockFile,
        async release(cleanTeardown: boolean) {
          try {
            await rm(envDir, { recursive: true, force: true });
            if (cleanTeardown) {
              await rm(lockFile, { force: true });
            }
          } finally {
            await held.close();
          }
        },
      };
    });
  }

  static clean(options: LabRegistryOptions = {}): Promise<void> {
    return withRegistryGuard(options, (context) =>
      LabRun.reapOrphans(context, false),
    );
  }

  /**
   * Deep-cleans all lab resources owned by `uid` (orphans, labeled lab images across all
   * workspaces, and local e2e artifacts). Refuses immediately if any run lock is currently held.
   */
  static cleanAll(options: LabDeepCleanOptions = {}): Promise<void> {
    const reportDir = options.reportDir ?? defaultReport;
    return withRegistryGuard(options, async (context) => {
      await LabRun.reapOrphans(context, true);
      await removeAllLabImages({ uid: context.uid });
      await rm(context.localDir, { recursive: true, force: true });
      await rm(context.resultsDir, { recursive: true, force: true });
      await rm(reportDir, { recursive: true, force: true });
    });
  }

  container(role: string) {
    return `${this.name}-${role}`;
  }

  async start(
    role: string,
    image: string,
    options: string[] = [],
    args: string[] = [],
  ) {
    const name = this.container(role);
    await docker(
      "run",
      "-d",
      "--pull=never",
      "--name",
      name,
      ...(options.some((option) => option.startsWith("--network=container:"))
        ? []
        : ["--hostname", role]),
      ...this.labels,
      ...options,
      image,
      ...args,
    );
    return name;
  }

  async ns(role: string, ...args: string[]) {
    const pid = await docker(
      "inspect",
      "-f",
      "{{.State.Pid}}",
      this.container(role),
    );
    if (!/^[1-9]\d*$/.test(pid))
      throw new Error(`${role} has no running network namespace`);
    return kernel("nsenter", "-t", pid, "-n", ...args);
  }

  async volume(role: string) {
    return docker("volume", "create", ...this.labels, this.container(role));
  }

  private async containers() {
    const ids = await docker(
      "container",
      "ls",
      "-a",
      "-q",
      "--filter",
      `label=${ownerLabel(this.uid)}`,
      "--filter",
      `label=enoki.lab.run=${this.name}`,
    );
    return ids.split(/\s+/).filter(Boolean);
  }

  private async diagnose(error: unknown) {
    await mkdir(this.evidence, { recursive: true, mode: 0o700 });
    const problems: string[] = [];
    await writeFile(
      join(this.evidence, "failure.log"),
      redact(
        error instanceof Error ? (error.stack ?? error.message) : String(error),
      ),
      { flag: "a" },
    );
    const save = async (name: string, read: () => Promise<string>) => {
      try {
        await writeFile(join(this.evidence, name), redact(await read()));
      } catch (failure) {
        problems.push(`${name}: ${redact(String(failure))}`);
      }
    };
    const saveLog = async (name: string, ...args: string[]) => {
      try {
        await saveDockerLog(join(this.evidence, name), args);
      } catch (failure) {
        problems.push(`${name}: ${redact(String(failure))}`);
      }
    };
    for (const id of await this.containers()) {
      const name = (await docker("inspect", "-f", "{{.Name}}", id)).slice(
        this.name.length + 2,
      );
      await saveLog(`${name}-container.log`, "logs", id);
      if ((await docker("inspect", "-f", "{{.State.Running}}", id)) !== "true")
        continue;
      if (name === "recorder")
        await saveLog(
          "accepted.ndjson",
          "exec",
          id,
          "cat",
          "/tmp/accepted.ndjson",
        );
      for (const [label, args] of Object.entries({
        link: ["ip", "-details", "link"],
        addr: ["ip", "addr"],
        route: ["ip", "route", "show", "table", "all"],
        neigh: ["ip", "neigh"],
        bridge: ["bridge", "link"],
        fdb: ["bridge", "fdb", "show"],
      }))
        await save(`${name}-${label}.log`, () => this.ns(name, ...args));
      await saveLog(
        `${name}-service.log`,
        "exec",
        id,
        "sh",
        "-c",
        "if command -v journalctl >/dev/null; then journalctl --no-pager -u enoki-edge; elif command -v logread >/dev/null; then logread; fi",
      );
      // An unavailable log reader must not mask the live process or procd state.
      await save(`${name}-processes.log`, () =>
        docker("top", id, "-eo", "pid,ppid,comm"),
      );
      await save(`${name}-procd.log`, () =>
        docker(
          "exec",
          id,
          "sh",
          "-ec",
          'if test "$(cat /proc/1/comm)" = procd; then ubus call service list; fi',
        ),
      );
      await saveLog(
        `${name}-daemon.log`,
        "exec",
        id,
        "sh",
        "-c",
        'for f in /tmp/tailscaled.log /tmp/headscale.log; do if test -f "$f"; then cat "$f"; fi; done',
      );
      await save(`${name}-overlay.log`, () =>
        docker(
          "exec",
          id,
          "sh",
          "-c",
          "if command -v tailscale >/dev/null && test -S /var/run/tailscale/tailscaled.sock; then tailscale status --json; fi",
        ),
      );
    }
    await writeFile(
      join(this.evidence, "diagnostic-errors.log"),
      problems.join("\n"),
    );
  }

  async close(failure?: unknown) {
    const errors: string[] = [];
    try {
      if (failure !== undefined) {
        try {
          await this.diagnose(failure);
        } catch (error) {
          errors.push(`diagnostics: ${String(error)}`);
        }
      }
      errors.push(
        ...(await removeDockerResources([
          "--filter",
          `label=${ownerLabel(this.uid)}`,
          "--filter",
          `label=enoki.lab.run=${this.name}`,
        ])),
      );
      if (errors.length) {
        await mkdir(this.evidence, { recursive: true });
        await writeFile(
          join(this.evidence, "cleanup-errors.log"),
          redact(errors.join("\n")),
        );
        throw new Error(`Failed to finish lab cleanup: ${this.evidence}`);
      }
      // Clean passes only write `stage.log`; remove the directory so successful runs do not accumulate.
      if (failure === undefined) {
        await rm(this.evidence, { recursive: true, force: true });
      }
      await rm(join(this.dir, this.name), { force: true });
    } finally {
      await this.held.close();
    }
  }
}

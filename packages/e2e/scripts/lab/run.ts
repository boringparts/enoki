import { spawnSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { open, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { docker, kernel, redact, saveDockerLog } from "./command.ts";

const results = fileURLToPath(new URL("../../test-results/", import.meta.url));
const uid = String(process.getuid!());
const owner = `enoki.lab.uid=${uid}`;
const uuid = /^enoki-lab-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

async function registry() {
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

/** flock and Node share the open file description. Process death releases ownership. */
async function lock(path: string, wait: boolean) {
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
  if (!wait && attempt.status === 42) return;
  throw new Error(
    `Cannot lock ${path}: ${String(attempt.error ?? attempt.stderr ?? attempt.status)}`,
  );
}

export class LabRun {
  readonly name: string;
  readonly evidence: string;
  readonly labels: string[];
  private readonly dir: string;
  private readonly held: FileHandle;

  private constructor(name: string, dir: string, held: FileHandle) {
    this.name = name;
    this.evidence = join(results, name.slice("enoki-lab-".length));
    this.labels = ["--label", owner, "--label", `enoki.lab.run=${name}`];
    this.dir = dir;
    this.held = held;
  }

  static async create() {
    const run = await LabRun.scan(true);
    if (!run) throw new Error("Cannot reserve lab run");
    return run;
  }

  static async clean() {
    await LabRun.scan(false);
  }

  private static async scan(create: boolean) {
    const dir = await registry();
    const guard = await lock(join(dir, "registry.lock"), true);
    try {
      const names = new Set(await readdir(dir));
      // Docker may retain volumes and stopped containers across host reboots
      // or a lost registry. Rediscover runs by exact labels on this daemon.
      for (const kind of ["container", "volume", "network"] as const) {
        const owned = await docker(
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
        for (const name of owned.split("\n")) names.add(name);
      }
      for (const name of names) {
        if (!uuid.test(name)) continue;
        const held = await lock(join(dir, name), false);
        if (held) {
          const orphan = new LabRun(name, dir, held);
          await orphan.close(
            new Error("Previous lab process exited before cleanup"),
          );
        }
      }
      if (create) {
        const name = `enoki-lab-${randomUUID()}`;
        const held = await lock(join(dir, name), false);
        if (!held) throw new Error("Lab run ID already held");
        return new LabRun(name, dir, held);
      }
      return undefined;
    } finally {
      await guard?.close();
    }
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

  private async list(kind: "container" | "volume" | "network") {
    const ids = await docker(
      kind,
      "ls",
      ...(kind === "container" ? ["-a"] : []),
      "-q",
      "--filter",
      `label=${owner}`,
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
    for (const id of await this.list("container")) {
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
      for (const kind of ["container", "network", "volume"] as const) {
        try {
          for (const id of await this.list(kind)) {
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
      if (errors.length) {
        await mkdir(this.evidence, { recursive: true });
        await writeFile(
          join(this.evidence, "cleanup-errors.log"),
          redact(errors.join("\n")),
        );
        throw new Error(`Failed to finish lab cleanup: ${this.evidence}`);
      }
      await rm(join(this.dir, this.name), { force: true });
    } finally {
      await this.held.close();
    }
  }
}

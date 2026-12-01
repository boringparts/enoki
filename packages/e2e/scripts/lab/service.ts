import assert from "node:assert/strict";

import { command, docker, until } from "./command.ts";
import { phase } from "./lifecycle.ts";
import { connect } from "./network.ts";
import type { LabRun } from "./run.ts";
import { createScenario } from "./scenario.ts";

const binary = "/usr/local/bin/enoki-edge";
const candidate = "/tmp/upgrade-candidate";
const runtimeDirectory = "/tmp/service-readiness";
const socket = runtimeDirectory + "/enoki-edge.sock";
const bootPayload = "/boot/config/enoki-edge.bin";
const collector =
  'export async function collect() { return { attributes: { "service.value": 1 } }; }';
const residues = {
  systemd: [
    "/etc/systemd/system/enoki-edge.service",
    "/etc/systemd/system/multi-user.target.wants/enoki-edge.service",
  ],
  openwrt: [
    "/etc/init.d/enoki-edge",
    "/etc/rc.d/S95enoki-edge",
    "/etc/rc.d/K10enoki-edge",
    "/var/run/enoki-edge.pid",
    "/var/lock/procd_enoki-edge.lock",
  ],
  unraid: [
    bootPayload,
    "/boot/config/enoki-edge-init.sh",
    "/run/enoki-edge-service",
  ],
};
type System = keyof typeof residues;

async function nativePid(name: string, system: System) {
  let value: string;
  if (system === "openwrt") {
    const services = JSON.parse(
      await docker(
        "exec",
        name,
        "ubus",
        "call",
        "service",
        "list",
        '{"name":"enoki-edge"}',
      ),
    );
    const instance = services["enoki-edge"]?.instances?.instance1;
    assert.ok(instance?.running);
    value = String(instance.pid);
  } else if (system === "systemd") {
    value = await docker(
      "exec",
      name,
      "systemctl",
      "show",
      "-p",
      "MainPID",
      "--value",
      "enoki-edge",
    );
  } else {
    value = (
      await docker("exec", name, "cat", "/run/enoki-edge-service/pid")
    ).split(" ")[0]!;
  }
  assert.match(value, /^[1-9]\d*$/);
  return value;
}

async function digest(name: string, path: string) {
  const hash = (await docker("exec", name, "sha256sum", path)).split(" ")[0]!;
  assert.match(hash, /^[0-9a-f]{64}$/u);
  return hash;
}

/** Delay socket readiness in this node until the installer has restored the original ELF. */
async function verifyRollback(
  run: LabRun,
  system: System,
  oldHash: string,
  newHash: string,
) {
  const name = run.container(system);
  const exec = (...args: string[]) => docker("exec", name, ...args);
  const lock = exec(
    "flock",
    "-x",
    runtimeDirectory,
    "sh",
    "-ec",
    'touch "$1/ready"; until test -f "$1/release"; do sleep 1; done',
    "sh",
    runtimeDirectory,
  ).then(() => "", String);
  let upgrade: Promise<string> | undefined;
  try {
    await until(
      "private trigger directory lock",
      () => exec("test", "-f", runtimeDirectory + "/ready").then(() => true),
      Boolean,
      5000,
    );
    upgrade = exec(binary, "service", "upgrade", "--from", candidate).then(
      () => "",
      String,
    );
    await until(
      "candidate installed",
      () => digest(name, binary),
      (hash) => hash === newHash,
      10000,
    );
    const candidatePid = await until(
      "native manager running the candidate",
      async () => {
        const pid = await nativePid(name, system);
        return { pid, hash: await digest(name, `/proc/${pid}/exe`) };
      },
      (process) => process.hash === newHash,
      5000,
    );
    await phase(
      run,
      `${system} started candidate PID ${candidatePid.pid}, SHA-256 ${candidatePid.hash}`,
    );
    await until(
      "previous release restored",
      () => digest(name, binary),
      (hash) => hash === oldHash,
      10000,
    );
  } finally {
    await exec("touch", runtimeDirectory + "/release");
    assert.equal(await lock, "");
  }
  const message = await upgrade;
  assert.match(
    message,
    /The restarted edge service did not open its trigger socket/u,
  );
  assert.doesNotMatch(message, /Restoring the previous service failed/u);
}

export async function verifyServices(run: LabRun) {
  const scenario = await createScenario(run);
  for (const [index, system] of (
    ["systemd", "openwrt", "unraid"] as const
  ).entries()) {
    await phase(run, `Installing the edge release under ${system}`);
    await scenario.startNode(system, system);
    const link = () =>
      connect(run, system, "services", "lab0", `10.77.0.${20 + index}/24`);
    await link();
    const name = run.container(system);
    const exec = (...args: string[]) => docker("exec", name, ...args);
    const config = system === "unraid" ? "/boot/config/enoki" : "/etc/enoki";
    const script = config + "/sample.js";
    const writeCollector = (source: string) =>
      command(
        "docker",
        ["exec", "-i", name, "sh", "-ec", 'cat > "$1"', "sh", script],
        source,
      );
    await exec("mkdir", "-p", config);
    await exec("mkdir", "-m", "0700", runtimeDirectory);
    await writeCollector(collector);
    let bootScript: string | undefined;
    if (system === "unraid") {
      await exec(
        "sh",
        "-ec",
        `echo 'mkdir -m 0700 ${runtimeDirectory}' >> /boot/config/go`,
      );
      bootScript = await digest(name, "/boot/config/go");
    }
    await scenario.install(system, {
      title: `Service on ${system}`,
      config:
        `socket_path = "${socket}"\n` +
        'request_timeout_ms = 500\n[[collectors]]\nid = "sample"\npath = "sample.js"',
      intervalMs: 2000,
    });
    const configHash = await digest(name, config + "/edge.toml");
    const scriptHash = await digest(name, script);
    const active = async (hash: string) => {
      assert.equal(await digest(name, binary), hash);
      const pid = await nativePid(name, system);
      assert.equal(await digest(name, `/proc/${pid}/exe`), hash);
      if (system === "unraid")
        assert.equal(await digest(name, bootPayload), hash);
      const since = Date.now();
      await exec(binary, "trigger", "sample", "--socket-path", socket);
      await until(
        `${system} fresh sample accepted by the center`,
        scenario.accepted,
        (envelopes) =>
          envelopes.some(
            (e) =>
              e.observerId === system &&
              e.collectorId === "sample" &&
              e.observedAt >= since &&
              e.output.attributes?.["service.value"] === 1,
          ),
      );
      await phase(
        run,
        `${system} PID ${pid}, SHA-256 ${hash}, center accepted a fresh sample`,
      );
      return pid;
    };
    const oldHash = await digest(name, "/tmp/enoki-edge");
    const originalPid = await active(oldHash);
    assert.match(await exec("ls", "-ld", socket), /^srw-------/);
    await exec("cp", binary, candidate);
    // A trailer gives a compatible production ELF a distinct on-disk and running digest.
    await exec("sh", "-ec", 'echo compatible-upgrade >> "$1"', "sh", candidate);
    const newHash = await digest(name, candidate);
    assert.notEqual(newHash, oldHash);
    const before = await exec("ls", "-i", binary);
    for (const [invalid, expected] of [
      ["export async function collect( {", /Collector check failed/u],
      [collector.replace("1", "Infinity"), /Collector dry-run sample failed/u],
    ] as const) {
      await writeCollector(invalid);
      await assert.rejects(
        exec(binary, "service", "upgrade", "--from", candidate),
        expected,
      );
      assert.equal(await exec("ls", "-i", binary), before);
      assert.equal(await nativePid(name, system), originalPid);
      await exec(binary, "trigger", "builtin:system", "--socket-path", socket);
    }
    await writeCollector(collector);
    await phase(
      run,
      `Checking real restart rollback and successful upgrade under ${system}`,
    );
    await verifyRollback(run, system, oldHash, newHash);
    await active(oldHash);
    const rolledBack = await exec("ls", "-i", binary);
    await exec(binary, "service", "upgrade", "--from", candidate);
    assert.notEqual(await exec("ls", "-i", binary), rolledBack);
    await active(newHash);

    if (system === "unraid") {
      await phase(
        run,
        "Rebooting the Unraid tmpfs system with its persistent boot volume",
      );
      await exec("touch", "/tmp/before-boot");
      await docker("restart", "-t", "3", name);
      await until(
        "restored edge socket after the volatile root was rebuilt",
        () => exec("test", "-S", socket).then(() => true),
        Boolean,
      );
      assert.equal(await exec("stat", "-f", "-c", "%T", "/"), "tmpfs");
      await exec("test", "!", "-e", "/tmp/before-boot");
      await link();
      await active(newHash);
      assert.match(
        await exec("logread"),
        /enoki-edge.*"event":"daemon_started"/u,
      );
    }

    await phase(run, `Checking ordinary uninstall and purge under ${system}`);
    // An external CLI remains available after the managed executable is removed.
    await exec("cp", binary, "/tmp/service-cli");
    const buffer = `/tmp/enoki-edge-${system}.json`;
    const customConfig = config + " custom";
    for (const purge of [false, true]) {
      if (purge) {
        await exec("mv", config, customConfig);
        await exec(
          "/tmp/service-cli",
          "service",
          "install",
          "--config-dir",
          customConfig,
        );
        await active(newHash);
      }
      await run.ns(system, "ip", "link", "set", "lab0", "down");
      await exec(binary, "trigger", "sample", "--socket-path", socket);
      await until(
        "persisted offline observation buffer and lock",
        () =>
          exec(
            "sh",
            "-ec",
            'test -s "$1" && test -f "$1.lock"',
            "sh",
            buffer,
          ).then(() => true),
        Boolean,
      );
      await exec(
        "/tmp/service-cli",
        "service",
        "uninstall",
        ...(purge ? ["--purge"] : []),
      );
      await exec(
        "sh",
        "-ec",
        'for path do if test -e "$path" || test -L "$path"; then echo "Residual $path" >&2; exit 1; fi; done',
        "sh",
        binary,
        socket,
        buffer,
        buffer + ".lock",
        ...residues[system],
        ...(purge ? [customConfig] : []),
      );
      await exec(
        "sh",
        "-ec",
        'for exe in /proc/[0-9]*/exe; do case "$(readlink "$exe" || true)" in "$1"|"$1 (deleted)") echo "Residual process $exe" >&2; exit 1;; esac; done',
        "sh",
        binary,
      );
      await assert.rejects(
        exec("/tmp/service-cli", "trigger", "sample", "--socket-path", socket),
        /Cannot trigger local collection/u,
      );
      if (system === "systemd") {
        assert.equal(
          await exec(
            "systemctl",
            "show",
            "-p",
            "LoadState",
            "--value",
            "enoki-edge.service",
          ),
          "not-found",
        );
      } else if (system === "openwrt") {
        assert.deepEqual(
          JSON.parse(
            await exec(
              "ubus",
              "call",
              "service",
              "list",
              '{"name":"enoki-edge"}',
            ),
          ),
          {},
        );
      } else {
        assert.equal(await digest(name, "/boot/config/go"), bootScript);
      }
      if (!purge) {
        assert.equal(await digest(name, config + "/edge.toml"), configHash);
        assert.equal(await digest(name, script), scriptHash);
        await run.ns(system, "ip", "link", "set", "lab0", "up");
      }
    }
  }
}

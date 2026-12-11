import assert from "node:assert/strict";

import { command, docker, until } from "./command.ts";
import { phase } from "./lifecycle.ts";
import { connect } from "./network.ts";
import type { LabRun } from "./run.ts";
import { createScenario } from "./scenario.ts";
import {
  damagedSource,
  installerPath,
  redirectedSource,
  releaseSource,
  serveEdgeReleases,
} from "./service-release.ts";

const binary = "/usr/local/bin/enoki-edge";
const candidate = "/tmp/upgrade-candidate";
const runtimeDirectory = "/tmp/service-readiness";
const socket = runtimeDirectory + "/enoki-edge.sock";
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
  } else {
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
  upgrade: () => Promise<string>,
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
  let attempt: Promise<string> | undefined;
  try {
    await until(
      "private trigger directory lock",
      () => exec("test", "-f", runtimeDirectory + "/ready").then(() => true),
      Boolean,
      5000,
    );
    attempt = upgrade().then(() => "", String);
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
  const message = await attempt;
  assert.match(
    message,
    /The restarted edge service did not open its trigger socket/u,
  );
  assert.doesNotMatch(message, /Restoring the previous service failed/u);
}

export async function verifyServices(run: LabRun) {
  const scenario = await createScenario(run);
  const release = await serveEdgeReleases(run);
  const { fixtureVersion } = release;
  for (const [index, system] of (["systemd", "openwrt"] as const).entries()) {
    await phase(run, `Installing the edge release under ${system}`);
    const memoryRoot = "/mnt/service-root";
    await scenario.startNode(
      system,
      system,
      system === "openwrt"
        ? [
            "--cap-add=SYS_ADMIN",
            // Docker's default AppArmor profile on Ubuntu denies mount(2) even with CAP_SYS_ADMIN.
            "--security-opt=apparmor=unconfined",
            `--tmpfs=${memoryRoot}:exec`,
          ]
        : [],
    );
    const link = () =>
      connect(run, system, "services", "lab0", `10.77.0.${20 + index}/24`);
    await link();
    const name = run.container(system);
    const exec = (...args: string[]) => docker("exec", name, ...args);
    const config = system === "systemd" ? "/etc/enoki" : "/etc/enoki first";
    const configArgs = system === "systemd" ? [] : ["--config-dir", config];
    const install = (
      source = releaseSource,
      args = configArgs,
      version = fixtureVersion,
    ) =>
      exec(
        "sh",
        installerPath,
        "--version",
        version,
        "--release-base-url",
        source,
        ...args,
      );
    const upgrade = (version: string, source = releaseSource) =>
      exec(
        binary,
        "service",
        "upgrade",
        "--version",
        version,
        "--release-base-url",
        source,
      );
    await release.prepareHost(name);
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
    await assert.rejects(install(), (error: Error) =>
      error.message.includes(
        `Missing or unreadable Edge configuration: ${config}/edge.toml`,
      ),
    );
    await scenario.install(system, {
      title: `Service on ${system}`,
      config:
        `socket_path = "${socket}"\n` +
        'request_timeout_ms = 500\n[[collectors]]\nid = "sample"\npath = "sample.js"',
      intervalMs: 2000,
      configDir: config,
      async installNative() {
        const configDigest = await digest(name, config + "/edge.toml");
        await assert.rejects(
          install(releaseSource, ["--config-dir", "/etc/enoki missing"]),
          /Missing or unreadable Edge configuration: \/etc\/enoki missing\/edge\.toml/u,
        );
        await assert.rejects(
          install(damagedSource),
          /SHA-256 checksum mismatch/u,
        );
        const definition = residues[system][0]!;
        await assert.rejects(exec("test", "-e", binary));
        await assert.rejects(exec("test", "-e", definition));
        await exec("touch", definition);
        await assert.rejects(
          install("https://10.77.0.3:1", [
            "--config-dir",
            "/etc/enoki missing",
          ]),
          /already registered.*upgrade.*resume/u,
        );
        await exec("test", "-f", definition);
        await exec("test", "!", "-s", definition);
        await assert.rejects(exec("test", "-e", binary));
        await exec("rm", definition);
        await install();
        assert.equal(await digest(name, config + "/edge.toml"), configDigest);
      },
    });
    if (system === "openwrt") {
      await exec("mkdir", "-p", memoryRoot + "/proc", memoryRoot + "/etc");
      await exec("mount", "-t", "proc", "proc", memoryRoot + "/proc");
      await exec("cp", "/etc/rc.common", memoryRoot + "/etc/");
      await exec("cp", binary, memoryRoot + "/edge");
      const files = () => exec("find", memoryRoot, "-xdev");
      const before = await files();
      for (const args of [
        ["install"],
        ["upgrade", "--from", "/edge"],
        ["uninstall", "--purge"],
      ]) {
        await assert.rejects(
          exec("chroot", memoryRoot, "/edge", "service", ...args),
          /volatile root filesystem/u,
        );
        assert.equal(await files(), before);
      }
    }
    const configHash = await digest(name, config + "/edge.toml");
    const scriptHash = await digest(name, script);
    const active = async (hash: string) => {
      assert.equal(await digest(name, binary), hash);
      const pid = await nativePid(name, system);
      assert.equal(await digest(name, `/proc/${pid}/exe`), hash);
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
    assert.equal(
      await exec(binary, "--version"),
      `enoki-edge ${fixtureVersion}`,
    );
    const oldHash = await digest(name, binary);
    const originalPid = await active(oldHash);
    await assert.rejects(install(), /already registered.*upgrade.*resume/u);
    assert.equal(await nativePid(name, system), originalPid);
    assert.match(await upgrade(fixtureVersion), /already installed and ready/u);
    assert.equal(await nativePid(name, system), originalPid);
    await assert.rejects(
      upgrade(release.version, damagedSource),
      /SHA-256 checksum mismatch/u,
    );
    assert.equal(await nativePid(name, system), originalPid);
    assert.equal(await digest(name, binary), oldHash);
    assert.match(await exec("ls", "-ld", socket), /^srw-------/);
    await exec("cp", binary, candidate);
    // A trailer gives a compatible production ELF a distinct on-disk and running digest.
    await exec("sh", "-ec", 'echo compatible-upgrade >> "$1"', "sh", candidate);
    const offlineHash = await digest(name, candidate);
    assert.notEqual(offlineHash, oldHash);
    const before = await exec("ls", "-i", binary);
    const upgradeFromFile = () =>
      exec(binary, "service", "upgrade", "--from", candidate);
    for (const [invalid, attempt, expected] of [
      [
        "export async function collect( {",
        upgradeFromFile,
        /Collector check failed/u,
      ],
      [
        collector.replace("1", "Infinity"),
        () => upgrade(release.version),
        /Collector dry-run sample failed/u,
      ],
    ] as const) {
      await writeCollector(invalid);
      await assert.rejects(attempt(), expected);
      assert.equal(await exec("ls", "-i", binary), before);
      assert.equal(await nativePid(name, system), originalPid);
      await exec(binary, "trigger", "builtin:system", "--socket-path", socket);
    }
    await writeCollector(collector);
    await phase(run, `Upgrading from a local file under ${system}`);
    await upgradeFromFile();
    assert.notEqual(await exec("ls", "-i", binary), before);
    await active(offlineHash);

    await phase(
      run,
      `Downloading and upgrading to ${release.version} under ${system}`,
    );
    await scenario.unpackEdge(system);
    const newHash = await digest(name, "/tmp/enoki-edge");
    assert.notEqual(newHash, offlineHash);
    // Reproduce a process interruption between replacing the executable and restarting it.
    await exec("ln", binary, binary + ".previous");
    await exec("cp", "/tmp/enoki-edge", binary + ".pending");
    await exec("mv", "-f", binary + ".pending", binary);
    await assert.rejects(
      upgrade(release.version),
      /running a different binary/u,
    );
    await exec("mv", "-f", binary + ".previous", binary);
    await verifyRollback(run, system, offlineHash, newHash, () =>
      upgrade(release.version),
    );
    await active(offlineHash);
    await upgrade(release.version);
    assert.equal(
      await exec(binary, "--version"),
      `enoki-edge ${release.version}`,
    );
    const upgradedPid = await active(newHash);
    assert.equal(await digest(name, config + "/edge.toml"), configHash);
    assert.equal(await digest(name, script), scriptHash);
    assert.match(
      await upgrade(release.version),
      /already installed and ready/u,
    );
    await assert.rejects(upgrade(fixtureVersion), /requires a version newer/u);
    assert.equal(await nativePid(name, system), upgradedPid);
    assert.equal(await digest(name, binary), newHash);

    await phase(run, `Checking ordinary uninstall and purge under ${system}`);
    // An external CLI remains available after the managed executable is removed.
    await exec("cp", binary, "/tmp/service-cli");
    const buffer = `/tmp/enoki-edge-${system}.json`;
    const customConfig = config + " custom";
    for (const purge of [false, true]) {
      if (purge) {
        await exec("mv", config, customConfig);
        await install(
          redirectedSource,
          ["--config-dir", customConfig],
          release.version,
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
      const offlineStatusJson = JSON.parse(
        await exec(binary, "status", "--socket-path", socket, "--json"),
      ) as {
        observerId: string;
        buffer: { count: number; bytes: number };
        collectors: Array<{
          id: string;
          runs: number;
          lastSteps: number | null;
          maxSteps: number | null;
        }>;
      };
      assert.equal(offlineStatusJson.observerId, system);
      assert.ok(offlineStatusJson.buffer.count >= 1);
      assert.ok(offlineStatusJson.buffer.bytes > 0);
      assert.ok(
        offlineStatusJson.collectors.some(
          (c) =>
            c.id === "sample" &&
            c.runs > 0 &&
            c.lastSteps !== null &&
            c.maxSteps !== null,
        ),
      );
      const offlineStatusText = await exec(
        binary,
        "status",
        "--socket-path",
        socket,
      );
      assert.match(offlineStatusText, new RegExp(`Observer: ${system}`, "u"));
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
      } else {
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
      }
      if (!purge) {
        assert.equal(await digest(name, config + "/edge.toml"), configHash);
        assert.equal(await digest(name, script), scriptHash);
        await run.ns(system, "ip", "link", "set", "lab0", "up");
      }
    }
  }
}

export async function verifyVolatileInit(run: LabRun) {
  const scenario = await createScenario(run);
  const role = "volatile-init";
  await scenario.startNode(role, "volatile-init");
  const link = () => connect(run, role, "services", "lab0", "10.77.0.22/24");
  await link();
  const name = run.container(role);
  const exec = (...args: string[]) => docker("exec", name, ...args);
  await scenario.unpackEdge(role);
  const files = () =>
    exec("sh", "-ec", "find /boot /etc /run /tmp /usr/local/bin | sort");
  const initialFiles = await files();
  const bootScript = await digest(name, "/boot/restore-edge");
  for (const args of [
    ["install"],
    ["upgrade", "--from", "/tmp/enoki-edge"],
    ["uninstall", "--purge"],
  ]) {
    await assert.rejects(
      exec("/tmp/enoki-edge", "service", ...args),
      /Unsupported service manager/u,
    );
    assert.equal(await files(), initialFiles);
    assert.equal(await digest(name, "/boot/restore-edge"), bootScript);
  }
  await exec("mkdir", "-p", "/boot/enoki");
  await command(
    "docker",
    ["exec", "-i", name, "sh", "-ec", "cat > /boot/enoki/sample.js"],
    collector,
  );
  await scenario.install(role, {
    title: "Volatile root",
    intervalMs: 2000,
    config:
      'request_timeout_ms = 500\n[[collectors]]\nid = "sample"\npath = "sample.js"',
  });

  const pid = () => exec("pidof", "enoki-edge");
  const originalPid = await pid();
  assert.match(originalPid, /^[1-9]\d*$/u);
  const sinceCrash = Date.now();
  await exec("kill", "-KILL", originalPid);
  const replacement = await until(
    "init respawned the edge",
    pid,
    (value) => /^[1-9]\d*$/u.test(value) && value !== originalPid,
    15000,
  );
  await until(
    "respawned edge reports a fresh observation",
    scenario.accepted,
    (envelopes) =>
      envelopes.some(
        (e) =>
          e.observerId === role &&
          e.collectorId === "sample" &&
          e.observedAt >= sinceCrash &&
          e.output.attributes?.["service.value"] === 1,
      ),
  );
  await phase(
    run,
    `BusyBox init replaced PID ${originalPid} with ${replacement}; center accepted the sample`,
  );

  await exec("touch", "/tmp/before-reboot");
  await run.ns(role, "ip", "link", "del", "lab0");
  const disconnected = Date.now();
  await exec(binary, "trigger", "sample");
  await until(
    "offline sample on the boot volume",
    () => exec("cat", "/boot/enoki/buffer.json"),
    (data) =>
      (
        JSON.parse(data) as {
          envelopes: { collectorId: string; observedAt: number }[];
        }
      ).envelopes.some(
        (e) => e.collectorId === "sample" && e.observedAt >= disconnected,
      ),
  );
  const volatileStatus = JSON.parse(
    await exec(binary, "status", "--config", "/boot/enoki/edge.toml", "--json"),
  ) as { observerId: string; buffer: { count: number } };
  assert.equal(volatileStatus.observerId, role);
  assert.ok(volatileStatus.buffer.count >= 1);
  const reboot = Date.now();
  await docker("restart", "-t", "3", name);
  await until(
    "edge restored on a fresh tmpfs root",
    () => exec("test", "-S", "/run/enoki-edge.sock").then(() => true),
    Boolean,
  );
  assert.equal(await exec("stat", "-f", "-c", "%T", "/"), "tmpfs");
  await exec("test", "!", "-e", "/tmp/before-reboot");
  await link();
  await exec(binary, "trigger", "sample");
  await until(
    "center accepts both the offline sample and fresh post-reboot reporting",
    scenario.accepted,
    (envelopes) => {
      const samples = envelopes.filter(
        (e) =>
          e.observerId === role &&
          e.collectorId === "sample" &&
          e.output.attributes?.["service.value"] === 1,
      );
      return (
        samples.some(
          (e) => e.observedAt >= disconnected && e.observedAt <= reboot,
        ) && samples.some((e) => e.observedAt > reboot)
      );
    },
  );
  await phase(
    run,
    "A fresh tmpfs root reported the buffered offline sample and a post-reboot sample",
  );
}

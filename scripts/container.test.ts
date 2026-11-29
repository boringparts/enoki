import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

async function docker(
  args: string[],
  { timeout = 30_000, env = process.env } = {},
): Promise<string> {
  const { stdout } = await run("docker", args, {
    timeout,
    env,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout.trim();
}

void test("serves the production SPA and drains SQLite writes before a container restart", async (context) => {
  const label = `enoki-test-${randomUUID()}`;
  const image = `${label}:test`;
  const volume = `${label}-data`;
  const first = `${label}-first`;
  const second = `${label}-second`;
  const client = `${label}-client`;
  const env = {
    ...process.env,
    ENOKI_ADMIN_TOKEN: randomBytes(32).toString("base64url"),
  };
  const probe = await readFile(
    new URL("./container-probe.ts", import.meta.url),
    "utf8",
  );

  async function start(container: string): Promise<string> {
    await docker(
      [
        "run",
        "--detach",
        "--name",
        container,
        "--publish",
        "127.0.0.1::3000",
        "--mount",
        `type=volume,source=${volume},target=/data`,
        "--env",
        "ENOKI_ADMIN_TOKEN",
        image,
      ],
      { env },
    );
    const address = await docker(["port", container, "3000/tcp"]);
    assert.match(address, /^127\.0\.0\.1:\d+$/u);
    const deadline = performance.now() + 20_000;
    do {
      const status = await docker([
        "inspect",
        "--format",
        "{{.State.Health.Status}}",
        container,
      ]);
      if (status === "healthy") return `http://${address}`;
      await delay(100);
    } while (performance.now() < deadline);
    throw new Error("Timed out waiting for the production container");
  }

  function clientArgs(phase: "before" | "after", url: string): string[] {
    // A mounted Docker socket can point at a daemon in a different network namespace.
    return [
      "run",
      "--rm",
      "--name",
      client,
      "--network",
      "host",
      "--env",
      "ENOKI_ADMIN_TOKEN",
      "--entrypoint",
      "node",
      image,
      "--input-type=module-typescript",
      "--eval",
      probe,
      phase,
      url,
    ];
  }

  try {
    await docker(["build", "--tag", image, "."], { timeout: 600_000 });
    const id = await docker(["image", "inspect", "--format", "{{.Id}}", image]);
    context.diagnostic(`Image ${id}`);
    assert.equal(
      await docker([
        "image",
        "inspect",
        "--format",
        "{{json .Config.ExposedPorts}} {{json .Config.Volumes}}",
        image,
      ]),
      '{"3000/tcp":{}} {"/data":{}}',
    );
    await docker(["volume", "create", volume]);
    const url = await start(first);
    const uid = await docker(["exec", first, "node", "-p", "process.getuid()"]);
    assert.match(uid, /^[1-9]\d*$/u);

    const writing = spawn("docker", clientArgs("before", url), {
      env,
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 40_000,
    });
    const checked = once(writing, "close").then(([status]) => {
      assert.equal(status, 0, "Production HTTP checks failed");
    });
    const ready = await Promise.race([
      once(writing.stdout, "data"),
      checked.then(() => {
        throw new Error("HTTP client closed before the write was admitted");
      }),
    ]);
    assert.match(String(ready[0]), /Request accepted/u);
    await docker(["kill", "--signal=SIGTERM", first]);
    await checked;
    assert.equal(await docker(["wait", first]), "0");

    await docker(clientArgs("after", await start(second)), { env });
  } catch (error) {
    for (const container of [first, second]) {
      await docker(["logs", "--tail", "60", container])
        .then((logs) => context.diagnostic(logs))
        .catch(() => {});
    }
    throw error;
  } finally {
    for (const container of [client, first, second]) {
      await docker(["rm", "--force", container]).catch(() => {});
    }
    await docker(["volume", "rm", volume]).catch(() => {});
    await docker(["image", "rm", image]).catch(() => {});
  }
});

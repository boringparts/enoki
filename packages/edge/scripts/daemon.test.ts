import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import {
  createServer,
  type RequestListener,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer as createUnixServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

import {
  observationBatchSchema,
  observationEnvelopeSchema,
  type DisconnectionReport,
  type ObservationEnvelope,
} from "@enoki/core";

const runCommand = promisify(execFile);
const binary = fileURLToPath(import.meta.resolve("@enoki/enoki-edge/binary"));

type EdgeOptions = {
  readonly observerId: string;
  readonly token: string;
  readonly center: string;
  readonly name: string;
  readonly announce?: string;
  readonly buffer?: string;
  readonly capacity?: number;
  readonly interval?: number;
  readonly extra?: string;
  readonly env?: NodeJS.ProcessEnv;
};

type IngestBatch = {
  readonly envelopes: ObservationEnvelope[];
  readonly disconnectionRecord?: DisconnectionReport | undefined;
};

const token = "a".repeat(43);

async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForAsync(
  predicate: () => Promise<boolean>,
  message: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function listen(server: Server): Promise<string> {
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await ready;
  const address = server.address();
  if (typeof address === "object" && address !== null) {
    return `http://127.0.0.1:${address.port}`;
  }
  throw new Error("The server has no TCP address");
}

async function stopServer(server: Server): Promise<void> {
  if (!server.listening) return;
  const stopped = once(server, "close");
  server.close();
  server.closeAllConnections();
  await stopped;
}

async function startEdge(directory: string, options: EdgeOptions) {
  const path = join(directory, `${options.name}.toml`);
  const triggerSocket = join(directory, `${options.name}.sock`);
  await writeFile(
    path,
    [
      `observer_id = ${JSON.stringify(options.observerId)}`,
      `edge_token = ${JSON.stringify(options.token)}`,
      `center_url = ${JSON.stringify(options.center)}`,
      `buffer_path = ${JSON.stringify(join(directory, options.buffer ?? `${options.name}.json`))}`,
      `tailscale_socket = ${JSON.stringify(join(directory, "absent.sock"))}`,
      `socket_path = ${JSON.stringify(triggerSocket)}`,
      `interval_ms = ${options.interval ?? 200}`,
      "request_timeout_ms = 400",
      `buffer_capacity = ${options.capacity ?? 24}`,
      ...(options.announce === undefined
        ? []
        : [`announce_addresses = ${JSON.stringify([options.announce])}`]),
      "[attributes]",
      `"sys.name" = ${JSON.stringify(options.name)}`,
      ...(options.extra === undefined ? [] : [options.extra]),
    ].join("\n"),
    { mode: 0o600 },
  );
  const child = spawn(binary, ["run", "--config", path], {
    env: { ...process.env, ...options.env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const lines: string[] = [];
  createInterface({ input: child.stderr }).on("line", (line: string) =>
    lines.push(line),
  );
  child.on("error", (error) => {
    lines.push(error.message);
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code));
  });
  return {
    lines,
    exited,
    path,
    triggerSocket,
    reload() {
      child.kill("SIGHUP");
    },
    async trigger(id?: string) {
      await runCommand(binary, [
        "trigger",
        ...(id === undefined ? [] : [id]),
        "--config",
        path,
      ]);
    },
    async stop() {
      child.kill("SIGTERM");
      await exited;
    },
  };
}

function ingestServer(
  handle: (
    batch: IngestBatch,
    ...rest: Parameters<RequestListener>
  ) => Promise<void>,
): Server {
  return createServer((request, response) => {
    void (async () => {
      const parts: Buffer[] = [];
      for await (const part of request)
        parts.push(Buffer.from(part as Uint8Array));
      const body = Buffer.concat(parts);
      const payload: unknown = JSON.parse(
        (request.headers["content-encoding"] === "gzip"
          ? gunzipSync(body)
          : body
        ).toString("utf8"),
      );
      const single = observationEnvelopeSchema.safeParse(payload);
      const batch = single.success
        ? { envelopes: [single.data] }
        : observationBatchSchema.parse(payload);
      await handle(batch, request, response);
    })().catch((error: unknown) => {
      if (!response.destroyed && !response.headersSent) {
        response.writeHead(422).end(String(error));
      } else {
        response.destroy();
      }
    });
  });
}

function accept(response: ServerResponse): void {
  response.writeHead(202, { "Content-Type": "application/json" });
  response.end('{"ok":true}');
}

void test("retries the same committed observation and replays older samples after a real process restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-edge-e2e-"));
  try {
    const observerId = "restarting-edge";
    const oldName = "Before restart";
    const currentName = "After restart";
    const oldAddress = "previous.example";
    const currentAddress = "current.example";
    let mode: "lose-ack" | "offline" | "recover" = "lose-ack";
    let oldCutoff = 0;
    const attempted: IngestBatch[] = [];
    const forwarded: ObservationEnvelope[] = [];
    const recoveries: DisconnectionReport[] = [];
    const gateway = ingestServer(async (batch, _request, response) => {
      attempted.push(batch);
      if (mode === "lose-ack") {
        mode = "offline";
        forwarded.push(...batch.envelopes);
        // The server has the data but never acknowledges it.
        return;
      }
      if (mode === "offline") {
        response.destroy();
        return;
      }
      const fresh = batch.envelopes.filter(
        ({ observedAt }) => observedAt > oldCutoff,
      );
      const late = batch.envelopes.filter(
        ({ observedAt }) => observedAt <= oldCutoff,
      );
      if (
        late.length > 0 &&
        (!fresh.some(({ collectorId }) => collectorId === "builtin:network") ||
          !fresh.some(({ collectorId }) => collectorId === "builtin:system"))
      ) {
        // Wait for the restarted agent's fresh observations before acknowledging late buffer entries.
        response.destroy();
        return;
      }
      if (fresh.length > 0 && late.length > 0) forwarded.push(...fresh);
      const remaining =
        fresh.length > 0 && late.length > 0
          ? { ...batch, envelopes: late }
          : batch;
      forwarded.push(...remaining.envelopes);
      if (remaining.disconnectionRecord !== undefined) {
        recoveries.push(remaining.disconnectionRecord);
      }
      accept(response);
    });
    const center = await listen(gateway);
    const options = {
      observerId,
      token,
      center,
      buffer: "replay.json",
    };
    try {
      const oldAgent = await startEdge(directory, {
        ...options,
        name: oldName,
        announce: oldAddress,
      });
      let accepted: ObservationEnvelope | undefined;
      try {
        await waitFor(
          () => forwarded[0]?.collectorId === "builtin:system",
          "The center did not receive the first system observation",
        );
        accepted = forwarded[0];
        await waitFor(
          () =>
            oldAgent.lines.some((line) =>
              line.includes('"errorCode":"upload_timeout"'),
            ),
          `The old agent never timed out:\n${oldAgent.lines.join("\n")}`,
        );
        await waitFor(
          () =>
            attempted
              .slice(1)
              .some(
                ({ envelopes }) =>
                  envelopes.some(
                    ({ envelopeId }) => envelopeId === accepted?.envelopeId,
                  ) &&
                  envelopes.some(
                    ({ collectorId, envelopeId }) =>
                      collectorId === "builtin:system" &&
                      envelopeId !== accepted?.envelopeId,
                  ),
              ),
          `The old agent never retried the unacknowledged observation:\n${oldAgent.lines.join("\n")}`,
        );
      } finally {
        await oldAgent.stop();
      }
      if (accepted === undefined)
        throw new Error("Missing acknowledged center commit");
      oldCutoff = Date.now();
      mode = "recover";
      const currentAgent = await startEdge(directory, {
        ...options,
        name: currentName,
        announce: currentAddress,
      });
      try {
        await waitFor(
          () => recoveries.length === 1,
          `The restarted agent never reported its recovery:\n${currentAgent.lines.join("\n")}`,
        );
        await currentAgent.stop();
        const report = recoveries[0];
        if (report === undefined) throw new Error("Missing recovery report");
        assert.ok(report.startedAt >= accepted.observedAt);
        assert.ok(report.recoveredAt > oldCutoff);
        const snapshot = JSON.parse(JSON.stringify(report.frozenSnapshot)) as {
          reason?: string;
          recent?: { observedAt: number; collectorId: string }[];
        };
        assert.equal(snapshot.reason, "upload_timeout");
        assert.ok(
          snapshot.recent?.some(
            ({ observedAt, collectorId }) =>
              observedAt === accepted.observedAt &&
              collectorId === "builtin:system",
          ),
        );
        const later = forwarded.findIndex(
          ({ output }) => output.attributes?.["sys.name"] === currentName,
        );
        const repeated = forwarded.findIndex(
          ({ envelopeId }, index) =>
            index > 0 && envelopeId === accepted?.envelopeId,
        );
        assert.ok(later > 0);
        assert.ok(repeated > later);
        assert.deepEqual(forwarded[repeated], accepted);
        assert.ok(
          forwarded.some(
            ({ observedAt, collectorId }, index) =>
              index > later &&
              observedAt < oldCutoff &&
              collectorId === "builtin:network",
          ),
          "The restarted agent did not replay an older buffered sample",
        );
        assert.ok(
          forwarded.every(
            ({ collectorId }) => collectorId !== "builtin:tailscale",
          ),
        );
      } finally {
        await currentAgent.stop();
      }
    } finally {
      await stopServer(gateway);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("logs eviction while the disconnected agent's ring is full", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-edge-e2e-"));
  try {
    const gateway = createServer((_request, response) =>
      response.writeHead(503).end(),
    );
    const center = await listen(gateway);
    try {
      const agent = await startEdge(directory, {
        observerId: "small-disconnection-ring",
        token,
        center,
        name: "Small ring",
        capacity: 3,
      });
      try {
        await waitFor(
          () =>
            agent.lines.some((line) =>
              line.includes('"errorCode":"buffer_eviction"'),
            ),
          `The agent never evicted while disconnected:\n${agent.lines.join("\n")}`,
        );
      } finally {
        await agent.stop();
      }
    } finally {
      await stopServer(gateway);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("ignores proxy environment variables and never follows ingest redirects", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-edge-e2e-"));
  let reached = 0;
  const target = createServer((_request, response) => {
    reached++;
    response.writeHead(202).end('{"ok":true}');
  });
  const destination = await listen(target);
  const authorizations: (string | undefined)[] = [];
  const redirector = createServer((request, response) => {
    if (request.url === "/api/ingest") {
      authorizations.push(request.headers.authorization);
      response.writeHead(307, { Location: "/outside-ingest" }).end();
    } else {
      reached++;
      response.writeHead(202).end('{"ok":true}');
    }
  });
  const redirectUrl = await listen(redirector);
  try {
    const agent = await startEdge(directory, {
      observerId: "cleartext-guard",
      token,
      center: redirectUrl,
      name: "Redirect test",
      env: { HTTP_PROXY: destination, ALL_PROXY: destination, NO_PROXY: "" },
    });
    try {
      await waitFor(
        () => authorizations.length > 1,
        "The agent did not retry the rejected redirect",
      );
      await waitFor(
        () =>
          agent.lines.some((line) =>
            line.includes('"errorCode":"upload_rejected"'),
          ),
        `The agent never rejected the redirect:\n${agent.lines.join("\n")}`,
      );
      assert.ok(
        authorizations.every(
          (authorization) => authorization === `Bearer ${token}`,
        ),
      );
      assert.equal(reached, 0);
    } finally {
      await agent.stop();
    }
  } finally {
    await Promise.all([stopServer(redirector), stopServer(target)]);
    await rm(directory, { recursive: true, force: true });
  }
});

void test("hot reloads local collectors, isolates failures and replays the original buffer", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-edge-e2e-"));
  try {
    const observerId = "script-edge";
    const name = "js-local";
    const primary = join(directory, "primary.js");
    const source = `export async function collect(ctx) {
    return { attributes: { "script.result": "first", "script.cursor": ctx.meta.lastRunAt } };
  }`;
    await writeFile(primary, source);
    await writeFile(join(directory, "primary.js.bak"), "invalid javascript");
    await writeFile(
      join(directory, "fault.js"),
      "export async function collect() { for (;;) {} }",
    );
    await writeFile(
      join(directory, "healthy.js"),
      `export async function collect() {
    return { attributes: { "script.healthy": true } };
  }`,
    );
    await writeFile(
      join(directory, "invalid.js"),
      `export async function collect() {
      return {
        metrics: [{ key: "net.packet_count", kind: "counter", unit: "count", value: -1 }],
        topology: { anchors: ["machine:invalid"] },
      };
    }`,
    );
    let connected = false;
    const attempted = new Map<string, ObservationEnvelope>();
    const accepted = new Map<string, ObservationEnvelope>();
    const recovered: DisconnectionReport[] = [];
    const gateway = ingestServer(async (batch, _request, response) => {
      for (const envelope of batch.envelopes)
        attempted.set(envelope.envelopeId, envelope);
      if (!connected) {
        response.writeHead(503).end();
        return;
      }
      for (const envelope of batch.envelopes)
        accepted.set(envelope.envelopeId, envelope);
      if (batch.disconnectionRecord !== undefined)
        recovered.push(batch.disconnectionRecord);
      accept(response);
    });
    const center = await listen(gateway);
    const agent = await startEdge(directory, {
      observerId,
      token,
      center,
      name,
      capacity: 30,
      interval: 60_000,
      extra: `[[collectors]]
id = "primary"
path = "primary.js"

[[collectors]]
id = "fault"
path = "fault.js"
timeout_ms = 80

[[collectors]]
id = "invalid"
path = "invalid.js"`,
    });
    try {
      const first = () =>
        [...attempted.values()].find((item) => item.collectorId === "primary");
      await waitFor(
        () => Boolean(first()),
        `The initial script output was not captured:\n${agent.lines.join("\n")}`,
      );
      assert.equal((await stat(agent.triggerSocket)).mode & 0o777, 0o600);
      await assert.rejects(agent.trigger("unknown"));
      const updated = `export async function collect(ctx) {
      return { attributes: { "script.result": "updated script", "script.cursor": ctx.meta.lastRunAt } };
    }`;
      await writeFile(primary, updated);
      await agent.trigger("primary");

      const config = await readFile(agent.path, "utf8");
      await writeFile(
        agent.path,
        `${config}

[[collectors]]
id = "healthy"
path = "healthy.js"`,
      );
      agent.reload();
      connected = true;

      const initial = first();
      if (initial === undefined)
        throw new Error("The initial script output was not captured");
      await waitFor(
        () =>
          [...accepted.values()].filter(
            (item) =>
              item.output.attributes?.["script.healthy"] === true ||
              item.output.attributes?.["script.result"] === "updated script" ||
              item.collectorId === "fault" ||
              item.collectorId === "invalid",
          ).length >= 4,
        `The accepted collector outputs did not arrive:\n${agent.lines.join("\n")}`,
      );
      const invalid = [...accepted.values()].find(
        (item) => item.collectorId === "invalid",
      );
      assert.equal(invalid?.output.attributes?.["script.result"], undefined);
      assert.match(
        String(
          invalid?.output.attributes?.["edge.collector.invalid.last_error"],
        ),
        /output\.metrics\[0\]\.value.+nonnegative/u,
      );
      assert.deepEqual(accepted.get(initial.envelopeId), initial);
      assert.equal(
        initial.collectorVersion,
        createHash("sha256").update(source).digest("hex"),
      );
      const latest = [...accepted.values()].find(
        (item) =>
          item.output.attributes?.["script.result"] === "updated script",
      );
      assert.equal(
        latest?.collectorVersion,
        createHash("sha256").update(updated).digest("hex"),
      );
      assert.equal(
        Date.parse(String(latest?.output.attributes?.["script.cursor"])),
        initial.observedAt,
      );
      await waitFor(
        () => recovered.length === 1,
        `The agent did not report recovery:\n${agent.lines.join("\n")}`,
      );

      const recoveredSource = `export async function collect() {
      return { attributes: { "script.recovered": true } };
    }`;
      await writeFile(join(directory, "fault.js"), recoveredSource);
      await agent.trigger();
      const cleared = () =>
        [...accepted.values()].find(
          (item) => item.output.attributes?.["script.recovered"] === true,
        );
      await waitFor(
        () => Boolean(cleared()),
        `The recovered collector did not publish:\n${agent.lines.join("\n")}`,
      );
      assert.equal(
        cleared()?.output.attributes?.["edge.collector.fault.last_error"],
        null,
      );
    } finally {
      await agent.stop();
      await stopServer(gateway);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

type EdgeStatus = {
  readonly buffer: { readonly count: number; readonly bytes: number };
  readonly upload: {
    readonly lastSuccessAt: number | null;
    readonly lastRttMs: number | null;
    readonly lastError: string | null;
  };
  readonly collectors: readonly {
    readonly id: string;
    readonly lastSteps: number | null;
    readonly lastError: string | null;
  }[];
};

function metricValue(envelope: ObservationEnvelope, key: string) {
  return envelope.output.metrics?.find((metric) => metric.key === key)?.value;
}

async function readStatus(socket: string): Promise<EdgeStatus> {
  const { stdout } = await runCommand(binary, [
    "status",
    "--socket-path",
    socket,
    "--json",
  ]);
  return JSON.parse(stdout) as EdgeStatus;
}

void test("runs collectors on independent cadences with leases, gzip self-observation and micro-batches", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-edge-e2e-"));
  try {
    const received: {
      readonly batch: IngestBatch;
      readonly encoding: string | undefined;
    }[] = [];
    const gateway = ingestServer(async (batch, request, response) => {
      received.push({
        batch,
        encoding: request.headers["content-encoding"] as string | undefined,
      });
      accept(response);
    });
    const center = await listen(gateway);
    await writeFile(
      join(directory, "fast.js"),
      `export async function collect() {
        return { attributes: { "script.fast": true } };
      }`,
    );
    await writeFile(
      join(directory, "slow.js"),
      "export async function collect() { await new Promise(() => {}); }",
    );
    await writeFile(
      join(directory, "large.js"),
      `export async function collect() {
        return { attributes: { "script.large": "x".repeat(2000) } };
      }`,
    );
    const agent = await startEdge(directory, {
      observerId: "cadence-edge",
      token,
      center,
      name: "cadence",
      capacity: 64,
      interval: 100,
      extra: `[[collectors]]
id = "fast"
path = "fast.js"

[[collectors]]
id = "slow"
path = "slow.js"
interval_ms = 60000
timeout_ms = 60000

[[collectors]]
id = "large"
path = "large.js"
interval_ms = 60000`,
    });
    try {
      const envelopes = () => received.flatMap(({ batch }) => batch.envelopes);
      await waitFor(
        () =>
          envelopes().filter(({ collectorId }) => collectorId === "fast")
            .length >= 4,
        `The fast collector did not keep its own cadence:\n${agent.lines.join("\n")}`,
      );
      await waitFor(
        () => envelopes().some(({ collectorId }) => collectorId === "large"),
        `The interval override collector never ran:\n${agent.lines.join("\n")}`,
      );
      await waitFor(
        () => received.some(({ batch }) => batch.envelopes.length >= 2),
        `Collectors on the same tick were not coalesced:\n${agent.lines.join("\n")}`,
      );
      await waitFor(
        () => received.some(({ encoding }) => encoding === "gzip"),
        `A large observation was not compressed:\n${agent.lines.join("\n")}`,
      );
      await waitFor(
        () =>
          envelopes().some(({ output }) =>
            output.metrics?.some(
              ({ key }) => key === "edge.uplink.last_success_at",
            ),
          ),
        `Upload telemetry was not reported:\n${agent.lines.join("\n")}`,
      );

      const fast = envelopes().find(
        ({ collectorId }) => collectorId === "fast",
      );
      const large = envelopes().find(
        ({ collectorId }) => collectorId === "large",
      );
      const system = envelopes().find(
        ({ collectorId }) => collectorId === "builtin:system",
      );
      assert.equal(fast?.leaseMs, 300);
      assert.equal(large?.leaseMs, 180_000);
      assert.equal(system?.leaseMs, 300);
      assert.equal(
        envelopes().filter(({ collectorId }) => collectorId === "slow").length,
        0,
      );

      const systemMetrics = new Set(
        system?.output.metrics?.map(({ key }) => key),
      );
      for (const key of [
        "edge.collector.duration_ms",
        "edge.buffer.backlog_count",
        "edge.buffer.backlog_bytes",
      ])
        assert.ok(systemMetrics.has(key), key);
      assert.equal(systemMetrics.has("edge.collector.steps"), false);
      const fastMetrics = new Set(fast?.output.metrics?.map(({ key }) => key));
      assert.ok(fastMetrics.has("edge.collector.steps"));
    } finally {
      await agent.stop();
      await stopServer(gateway);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("reports local status while the center is unreachable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-edge-e2e-"));
  try {
    await writeFile(
      join(directory, "local.js"),
      `export async function collect() {
        return { attributes: { "script.local": true } };
      }`,
    );
    const agent = await startEdge(directory, {
      observerId: "offline-edge",
      token,
      center: "http://127.0.0.1:1",
      name: "offline",
      capacity: 10,
      interval: 60_000,
      extra: `[[collectors]]
id = "local"
path = "local.js"
interval_ms = 60000`,
    });
    try {
      await waitForAsync(async () => {
        try {
          await stat(agent.triggerSocket);
          return true;
        } catch {
          return false;
        }
      }, "The trigger socket was not bound");
      await agent.trigger();
      await waitForAsync(
        async () => {
          const status = await readStatus(agent.triggerSocket);
          return status.buffer.count > 0 && status.upload.lastError !== null;
        },
        `The unreachable center did not leave buffered status:\n${agent.lines.join("\n")}`,
      );
      const human = await runCommand(binary, [
        "status",
        "--config",
        agent.path,
      ]);
      assert.match(human.stdout, /Buffered: \d+ observations/u);
      assert.match(human.stdout, /Last upload: never/u);
      assert.match(human.stdout, /Upload error: upload_unreachable/u);
      const status = await readStatus(agent.triggerSocket);
      assert.ok(status.buffer.count > 0);
      assert.equal(status.upload.lastSuccessAt, null);
      assert.equal(status.upload.lastError, "upload_unreachable");
      assert.ok(
        status.collectors.some(
          ({ id, lastSteps }) => id === "local" && lastSteps !== null,
        ),
      );
    } finally {
      await agent.stop();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("reports steps when top-level module evaluation hits the step budget", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-edge-e2e-"));
  try {
    await writeFile(join(directory, "toplevel.js"), "for (;;) {}\n");
    const agent = await startEdge(directory, {
      observerId: "top-level-steps",
      token,
      center: "http://127.0.0.1:1",
      name: "steps",
      capacity: 10,
      interval: 60_000,
      extra: `[[collectors]]
id = "toplevel"
path = "toplevel.js"
timeout_ms = 50
interval_ms = 60000`,
    });
    try {
      await waitForAsync(async () => {
        try {
          await stat(agent.triggerSocket);
          return true;
        } catch {
          return false;
        }
      }, "The trigger socket was not bound");
      await waitForAsync(
        async () => {
          const status = await readStatus(agent.triggerSocket);
          const collector = status.collectors.find(
            ({ id }) => id === "toplevel",
          );
          return (
            collector !== undefined &&
            collector.lastSteps !== null &&
            collector.lastSteps > 0 &&
            collector.lastError?.includes("step budget") === true
          );
        },
        `Top-level steps were not retained:\n${agent.lines.join("\n")}`,
      );
      const status = await readStatus(agent.triggerSocket);
      const collector = status.collectors.find(({ id }) => id === "toplevel");
      assert.ok((collector?.lastSteps ?? 0) > 0);
    } finally {
      await agent.stop();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("isolates network and process permits per script collector", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-edge-e2e-"));
  const held: ServerResponse[] = [];
  try {
    const target = createServer((request, response) => {
      if (request.url === "/slow") {
        held.push(response);
        return;
      }
      if (request.url === "/fast") {
        response.writeHead(200, { "Content-Type": "text/plain" });
        response.end("fast");
        return;
      }
      response.writeHead(404).end();
    });
    const targetUrl = await listen(target);
    const accepted = new Map<string, ObservationEnvelope>();
    const gateway = ingestServer(async (batch, _request, response) => {
      for (const envelope of batch.envelopes)
        accepted.set(envelope.envelopeId, envelope);
      accept(response);
    });
    const center = await listen(gateway);
    const marker = join(directory, "exec.marker");
    await writeFile(
      join(directory, "slow.js"),
      `export async function collect(ctx) {
        const url = ${JSON.stringify(`${targetUrl}/slow`)};
        const command = ${JSON.stringify(`echo x >> "${marker}"; sleep 8`)};
        await Promise.all([
          ...Array.from({ length: 4 }, () => ctx.net.httpRequest(url, { timeoutMs: 8000 })),
          ctx.exec("/bin/sh", ["-c", command], { timeoutMs: 8000 }),
          ctx.exec("/bin/sh", ["-c", command], { timeoutMs: 8000 }),
        ]);
        return { attributes: { "slow.done": true } };
      }`,
    );
    await writeFile(
      join(directory, "fast.js"),
      `export async function collect(ctx) {
        const response = await ctx.net.httpRequest(
          ${JSON.stringify(`${targetUrl}/fast`)},
          { timeoutMs: 1000 },
        );
        const command = await ctx.exec("/bin/true", [], { timeoutMs: 1000 });
        return { attributes: {
          "fast.http": response.bodyText,
          "fast.exec": command.exitCode,
        } };
      }`,
    );
    const agent = await startEdge(directory, {
      observerId: "limit-isolation",
      token,
      center,
      name: "limits",
      capacity: 10,
      interval: 60_000,
      extra: `[[collectors]]
id = "slow"
path = "slow.js"
timeout_ms = 15000
interval_ms = 60000
allow_exec = ["/bin/sh"]

[[collectors]]
id = "fast"
path = "fast.js"
timeout_ms = 800
interval_ms = 60000
allow_exec = ["/bin/true"]`,
    });
    try {
      await waitForAsync(
        async () => {
          let markers = "";
          try {
            markers = await readFile(marker, "utf8");
          } catch {
            return false;
          }
          return (
            held.length >= 4 && markers.split("\n").filter(Boolean).length >= 2
          );
        },
        `The slow collector never saturated its permits:\n${agent.lines.join("\n")}`,
      );
      const before = new Set(accepted.keys());
      await agent.trigger("fast");
      await waitFor(
        () =>
          [...accepted.values()].some(
            (envelope) =>
              !before.has(envelope.envelopeId) &&
              envelope.collectorId === "fast" &&
              envelope.output.attributes?.["fast.http"] === "fast" &&
              envelope.output.attributes?.["fast.exec"] === 0,
          ),
        `The fast collector was starved:\n${agent.lines.join("\n")}`,
        3000,
      );
    } finally {
      await agent.stop();
      await Promise.all([stopServer(gateway), stopServer(target)]);
      for (const response of held) response.destroy();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("prunes removed collectors from telemetry after SIGHUP", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-edge-e2e-"));
  try {
    await writeFile(
      join(directory, "keep.js"),
      `export async function collect() { return { attributes: { "keep.value": true } }; }`,
    );
    await writeFile(
      join(directory, "drop.js"),
      `export async function collect() { return { attributes: { "drop.value": true } }; }`,
    );
    const agent = await startEdge(directory, {
      observerId: "prune-edge",
      token,
      center: "http://127.0.0.1:1",
      name: "prune",
      capacity: 10,
      interval: 60_000,
      extra: `[[collectors]]
id = "keep"
path = "keep.js"
interval_ms = 60000

[[collectors]]
id = "drop"
path = "drop.js"
interval_ms = 60000`,
    });
    try {
      await waitForAsync(async () => {
        try {
          await stat(agent.triggerSocket);
          return true;
        } catch {
          return false;
        }
      }, "The trigger socket was not bound");
      await waitForAsync(
        async () => {
          const ids = new Set(
            (await readStatus(agent.triggerSocket)).collectors.map(
              ({ id }) => id,
            ),
          );
          return (
            ids.has("keep") && ids.has("drop") && ids.has("builtin:system")
          );
        },
        `Collectors were not recorded before reload:\n${agent.lines.join("\n")}`,
      );
      const config = await readFile(agent.path, "utf8");
      await writeFile(
        agent.path,
        config.replace(
          '\n[[collectors]]\nid = "drop"\npath = "drop.js"\ninterval_ms = 60000',
          "",
        ),
      );
      agent.reload();
      await waitForAsync(
        async () => {
          const ids = new Set(
            (await readStatus(agent.triggerSocket)).collectors.map(
              ({ id }) => id,
            ),
          );
          return (
            ids.has("keep") && !ids.has("drop") && ids.has("builtin:system")
          );
        },
        `Removed collector telemetry was not pruned:\n${agent.lines.join("\n")}`,
      );
    } finally {
      await agent.stop();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("reads a large status document over the private local socket", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-edge-e2e-"));
  const socketPath = join(directory, "status.sock");
  try {
    const collectors = Array.from({ length: 600 }, (_, index) => ({
      id: `collector-${index}`,
      runs: 1,
      failures: 0,
      lastRunAt: 1,
      lastDurationMs: 1,
      p95DurationMs: 1,
      maxDurationMs: 1,
      lastSteps: null,
      maxSteps: null,
      lastError: "x".repeat(200),
      lastFailureAt: null,
    }));
    const document = {
      observerId: "large",
      startedAt: 1,
      at: 1,
      buffer: { count: 0, bytes: 0, capacity: 1 },
      upload: {
        attempts: 0,
        successes: 0,
        failures: 0,
        consecutiveFailures: 0,
        lastRttMs: null,
        lastSuccessAt: null,
        lastError: null,
      },
      collectors,
    };
    const server = createUnixServer((socket) => {
      socket.once("data", () => socket.end(`${JSON.stringify(document)}\n`));
    });
    server.listen(socketPath);
    await once(server, "listening");
    try {
      const { stdout } = await runCommand(binary, [
        "status",
        "--socket-path",
        socketPath,
        "--json",
      ]);
      assert.ok(Buffer.byteLength(stdout) > 64 * 1024);
      const status = JSON.parse(stdout) as {
        collectors: { id: string }[];
      };
      assert.equal(status.collectors.length, 600);
    } finally {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("drains bounded chunks after acknowledgement and reports offline status over the local socket", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-edge-e2e-"));
  try {
    let mode: "offline" | "accept" = "offline";
    let failFirst = true;
    let failedHead: string | undefined;
    let retriedHead = false;
    const accepted = new Map<string, ObservationEnvelope>();
    const attempted = new Map<string, ObservationEnvelope>();
    const requests: { readonly count: number; readonly bytes: number }[] = [];
    const gateway = ingestServer(async (batch, _request, response) => {
      for (const envelope of batch.envelopes)
        attempted.set(envelope.envelopeId, envelope);
      const bytes = batch.envelopes.reduce(
        (total, envelope) =>
          total + Buffer.byteLength(JSON.stringify(envelope)),
        0,
      );
      requests.push({ count: batch.envelopes.length, bytes });
      if (mode === "offline") {
        response.writeHead(503).end();
        return;
      }
      if (failFirst) {
        failFirst = false;
        failedHead = batch.envelopes[0]?.envelopeId;
        response.writeHead(503).end();
        return;
      }
      if (
        failedHead !== undefined &&
        batch.envelopes.some(({ envelopeId }) => envelopeId === failedHead)
      )
        retriedHead = true;
      await new Promise((resolve) => setTimeout(resolve, 25));
      for (const envelope of batch.envelopes)
        accepted.set(envelope.envelopeId, envelope);
      accept(response);
    });
    const center = await listen(gateway);
    await writeFile(
      join(directory, "bulk.js"),
      `export async function collect() {
        return { attributes: { "script.bulk": "x".repeat(100000) } };
      }`,
    );
    const agent = await startEdge(directory, {
      observerId: "chunk-edge",
      token,
      center,
      name: "chunked",
      capacity: 100,
      interval: 60_000,
      extra: `[[collectors]]
id = "bulk"
path = "bulk.js"
interval_ms = 60000`,
    });
    try {
      await waitForAsync(async () => {
        try {
          await stat(agent.triggerSocket);
          return true;
        } catch {
          return false;
        }
      }, "The trigger socket was not bound");
      for (let index = 0; index < 10; index += 1) await agent.trigger();
      await waitForAsync(
        async () => (await readStatus(agent.triggerSocket)).buffer.count > 10,
        `The offline buffer did not accumulate:\n${agent.lines.join("\n")}`,
      );
      const offline = await readStatus(agent.triggerSocket);
      assert.equal(offline.upload.lastSuccessAt, null);
      assert.notEqual(offline.upload.lastError, null);
      assert.ok(offline.collectors.some(({ id }) => id === "bulk"));
      assert.ok(
        [...attempted.values()].some(
          (envelope) =>
            Number(metricValue(envelope, "edge.buffer.backlog_count")) > 0,
        ),
        "Buffered envelopes never reported a nonzero backlog",
      );

      mode = "accept";
      await waitFor(
        () => accepted.size > 0,
        `The center never acknowledged a drained chunk:\n${agent.lines.join("\n")}`,
      );
      const deadline = Date.now() + 10_000;
      for (;;) {
        const status = await readStatus(agent.triggerSocket);
        if (status.buffer.count === 0) break;
        if (Date.now() > deadline)
          throw new Error(
            `The buffer did not drain:\n${agent.lines.join("\n")}`,
          );
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const online = await readStatus(agent.triggerSocket);
      assert.ok(typeof online.upload.lastSuccessAt === "number");
      assert.equal(online.upload.lastError, null);
      assert.ok(retriedHead, "The failed chunk head was not retried");
      assert.ok(accepted.size > 10);
      for (const { count, bytes } of requests) {
        assert.ok(count <= 64, `Chunk with ${count} envelopes`);
        assert.ok(bytes <= 256 * 1024, `Chunk with ${bytes} bytes`);
      }
      assert.ok(
        requests.filter(({ count }) => count > 1).length >= 2,
        "The backlog was not drained in several chunks",
      );

      const before = new Set(accepted.keys());
      await agent.trigger("bulk");
      await waitFor(
        () =>
          [...accepted.values()].some(
            (envelope) =>
              !before.has(envelope.envelopeId) &&
              envelope.collectorId === "bulk" &&
              metricValue(envelope, "edge.buffer.backlog_count") === 0 &&
              metricValue(envelope, "edge.buffer.backlog_bytes") === 0,
          ),
        `The drained backlog metrics stayed stale:\n${agent.lines.join("\n")}`,
      );
    } finally {
      await agent.stop();
      await stopServer(gateway);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("honors overload retry hints and reports each recovered outage once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-edge-overload-"));
  let status: 429 | 503 | undefined;
  const rejectedAt: number[] = [];
  const acceptedAt: number[] = [];
  const recoveries: DisconnectionReport[] = [];
  const gateway = ingestServer(async (batch, _request, response) => {
    if (status !== undefined) {
      rejectedAt.push(performance.now());
      response.writeHead(status, { "Retry-After": "1" }).end();
      status = undefined;
      return;
    }
    acceptedAt.push(performance.now());
    if (batch.disconnectionRecord !== undefined)
      recoveries.push(batch.disconnectionRecord);
    accept(response);
  });
  const center = await listen(gateway);
  const agent = await startEdge(directory, {
    observerId: "overloaded-edge",
    token,
    center,
    name: "Overload test",
    interval: 100,
  });
  try {
    for (const [index, code] of ([503, 429] as const).entries()) {
      await waitFor(
        () => acceptedAt.length > 0,
        "Initial upload never arrived",
      );
      const previous = acceptedAt.length;
      status = code;
      await waitFor(
        () => recoveries.length > index && acceptedAt.length > previous + 2,
        `No recovery after HTTP ${code}:\n${agent.lines.join("\n")}`,
      );
      assert.equal(recoveries.length, index + 1);
      const actualDelay = acceptedAt[previous]! - rejectedAt[index]!;
      assert.ok(
        actualDelay >= 990,
        `HTTP ${code} retried after only ${actualDelay}ms`,
      );
      const record = recoveries[index]!;
      assert.equal(record.frozenSnapshot.reason, "upload_rejected");
      assert.ok(record.recoveredAt - record.startedAt >= 990);
      if (index > 0)
        assert.ok(record.startedAt > recoveries[index - 1]!.recoveredAt);
    }
  } finally {
    await agent.stop();
    await stopServer(gateway);
    await rm(directory, { recursive: true, force: true });
  }
});

const networkChangeTest =
  "wakes network collection for real links without inventing an upload outage";
void test(networkChangeTest, async (context) => {
  // Own the links under test so the suite does not change host networking.
  if (process.env.ENOKI_EDGE_CONTRACT_NETNS !== "1") {
    try {
      await runCommand("unshare", [
        "--map-root-user",
        "--net",
        "ip",
        "link",
        "set",
        "lo",
        "up",
      ]);
    } catch {
      context.skip(
        "Requires ip and permission to create a private network namespace",
      );
      return;
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ENOKI_EDGE_CONTRACT_NETNS: "1",
    };
    delete env.NODE_TEST_CONTEXT;
    const { stdout } = await runCommand(
      "unshare",
      [
        "--map-root-user",
        "--net",
        process.execPath,
        "--test",
        "--test-reporter=tap",
        `--test-name-pattern=${networkChangeTest}`,
        fileURLToPath(import.meta.url),
      ],
      { env },
    );
    assert.match(stdout, /^# pass 1$/m);
    return;
  }

  await runCommand("ip", ["link", "set", "lo", "up"]);
  await runCommand("ip", ["link", "add", "uplink0", "type", "dummy"]);
  await runCommand("ip", ["link", "set", "uplink0", "up"]);
  await runCommand("ip", ["address", "add", "10.0.0.2/24", "dev", "uplink0"]);
  await runCommand("ip", [
    "-6",
    "address",
    "add",
    "fd00::2/64",
    "dev",
    "uplink0",
    "nodad",
  ]);
  await runCommand("ip", ["link", "add", "lan1", "type", "dummy"]);
  await runCommand("ip", ["link", "set", "lan1", "up"]);
  await runCommand("ip", ["address", "add", "10.0.1.2/24", "dev", "lan1"]);
  await runCommand("ip", [
    "link",
    "add",
    "veth0",
    "type",
    "veth",
    "peer",
    "name",
    "veth1",
  ]);
  await runCommand("ip", ["link", "set", "veth0", "up"]);
  await runCommand("ip", ["link", "set", "veth1", "up"]);
  await runCommand("ip", ["address", "add", "198.18.10.2/24", "dev", "veth0"]);

  const directory = await mkdtemp(join(tmpdir(), "enoki-edge-netns-"));
  const samples: ObservationEnvelope[] = [];
  const recoveries: DisconnectionReport[] = [];
  let disconnectNext = false;
  const gateway = ingestServer(async (batch, _request, response) => {
    if (disconnectNext) {
      disconnectNext = false;
      response.destroy();
      return;
    }
    samples.push(
      ...batch.envelopes.filter(
        ({ collectorId }) => collectorId === "builtin:network",
      ),
    );
    if (batch.disconnectionRecord !== undefined)
      recoveries.push(batch.disconnectionRecord);
    accept(response);
  });
  const center = await listen(gateway);
  const networkMembership = { namespace: "cloud", id: "vpc:subnet/1" };
  const agent = await startEdge(directory, {
    observerId: "network-events",
    token,
    center,
    name: "Network events",
    interval: 60_000,
    extra: `[lan_network_memberships.uplink0]\nnamespace = "${networkMembership.namespace}"\nid = "${networkMembership.id}"`,
  });
  try {
    await waitFor(
      () => samples.length === 1,
      "Initial network observation never arrived",
    );
    const keys = samples[0]!.output.metrics?.map(({ key }) => key);
    assert.ok(keys?.includes("net.uplink0.rx_bytes"));
    assert.ok(keys?.every((key) => !key.startsWith("net.veth")));
    assert.deepEqual(
      samples[0]!.output.topology?.lanInterfaces
        ?.map(({ interface: name, address, networkMembership }) => ({
          interface: name,
          address,
          networkMembership,
        }))
        .toSorted((a, b) => a.address.localeCompare(b.address)),
      [
        { interface: "uplink0", address: "10.0.0.2", networkMembership },
        {
          interface: "lan1",
          address: "10.0.1.2",
          networkMembership: undefined,
        },
        { interface: "uplink0", address: "fd00::2", networkMembership },
      ],
    );
    await runCommand("ip", ["route", "add", "default", "dev", "veth0"]);
    await runCommand("ip", ["link", "set", "veth0", "down"]);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(samples.length, 1);
    assert.equal(recoveries.length, 0);

    await runCommand("ip", ["link", "set", "uplink0", "down"]);
    await waitFor(
      () => samples.length === 2,
      "Carrier change did not wake the network collector",
    );
    assert.equal(recoveries.length, 0);

    disconnectNext = true;
    await agent.trigger("builtin:network");
    await waitFor(
      () => recoveries.length === 1,
      "The failed HTTP request did not produce a recovery",
    );
    assert.equal(recoveries[0]!.frozenSnapshot.reason, "upload_unreachable");
    assert.deepEqual(recoveries[0]!.frozenSnapshot.networkEvent, {
      kind: "carrier",
      interface: "uplink0",
      carrierUp: false,
    });
  } finally {
    await agent.stop();
    await stopServer(gateway);
    await rm(directory, { recursive: true, force: true });
  }
});

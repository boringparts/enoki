import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { TestWorld } from "@enoki/api/testing";
import {
  metricWindowSchema,
  nodeSurfaceSchema,
  observationBatchSchema,
  observationEnvelopeSchema,
  timelineSurfaceSchema,
  topologySurfaceSchema,
  type DisconnectionReport,
  type ObservationEnvelope,
} from "@enoki/core";
import {
  createScenarioClient,
  loadNetworkScenario,
  standardHomeSamples,
} from "@enoki/test-scenarios";

import { expect, test as base } from "./fixtures.ts";

const runCommand = promisify(execFile);
const binary = fileURLToPath(import.meta.resolve("@enoki/enoki-edge/binary"));

type EdgeOptions = {
  readonly observerId: string;
  readonly token: string;
  readonly center: string;
  readonly name: string;
  readonly announce?: string;
  readonly socket?: string;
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

const test = base.extend<{ readonly directory: string }>({
  directory: async ({ world: _world }, use) => {
    const directory = await mkdtemp(join(tmpdir(), "enoki-edge-e2e-"));
    try {
      await use(directory);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
});

async function listen(server: Server, socket?: string): Promise<string> {
  const ready = once(server, "listening");
  if (socket === undefined) server.listen(0, "127.0.0.1");
  else server.listen(socket);
  await ready;
  const address = server.address();
  if (typeof address === "object" && address !== null) {
    return `http://127.0.0.1:${address.port}`;
  }
  return "";
}

async function stopServer(server: Server): Promise<void> {
  if (!server.listening) return;
  const stopped = once(server, "close");
  server.close();
  server.closeAllConnections();
  await stopped;
}

async function startEdge(
  world: TestWorld,
  directory: string,
  options: EdgeOptions,
) {
  const path = join(directory, `${options.name}.toml`);
  const triggerSocket = join(directory, `${options.name}.sock`);
  await writeFile(
    path,
    [
      `observer_id = ${JSON.stringify(options.observerId)}`,
      `edge_token = ${JSON.stringify(options.token)}`,
      `center_url = ${JSON.stringify(options.center)}`,
      `buffer_path = ${JSON.stringify(join(directory, options.buffer ?? `${options.name}.json`))}`,
      `tailscale_socket = ${JSON.stringify(options.socket ?? join(directory, "absent.sock"))}`,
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
  const child = world.track(
    spawn(binary, ["run", "--config", path], {
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "ignore", "pipe"],
    }),
  );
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
    headers: Headers,
    ...rest: Parameters<RequestListener>
  ) => Promise<void>,
): Server {
  return createServer((request, response) => {
    void (async () => {
      const parts: Buffer[] = [];
      for await (const part of request)
        parts.push(Buffer.from(part as Uint8Array));
      const payload: unknown = JSON.parse(
        Buffer.concat(parts).toString("utf8"),
      );
      const single = observationEnvelopeSchema.safeParse(payload);
      const batch = single.success
        ? { envelopes: [single.data] }
        : observationBatchSchema.parse(payload);
      const headers = new Headers();
      const authorization = request.headers.authorization;
      if (authorization !== undefined)
        headers.set("Authorization", authorization);
      await handle(batch, headers, request, response);
    })().catch((error: unknown) => {
      if (!response.destroyed && !response.headersSent) {
        response.writeHead(422).end(String(error));
      } else {
        response.destroy();
      }
    });
  });
}

async function forward(
  center: string,
  headers: Headers,
  payload: ObservationEnvelope | IngestBatch,
): Promise<{ readonly status: number; readonly text: string }> {
  headers.set("Content-Type", "application/json");
  const response = await fetch(new URL("/api/ingest", center), {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  return { status: response.status, text: await response.text() };
}

async function readCenter(world: TestWorld, path: string): Promise<unknown> {
  const response = await fetch(new URL(path, world.url), {
    headers: { Authorization: `Bearer ${world.adminToken}` },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as unknown;
}

test("joins a discovered node through the real edge and samples the Linux host", async ({
  directory,
  world,
}) => {
  world.clock.advance(Date.now() - world.clock.now());
  await loadNetworkScenario(world, "standard-home");
  const sample = standardHomeSamples.anchorUpgrade;
  const discovery = topologySurfaceSchema.parse(
    await readCenter(world, "/api/topology"),
  );
  const original = discovery.nodes.find(
    (node) => node.title === sample.discoveredTitle,
  );
  expect(original).toBeDefined();
  if (original === undefined) throw new Error("Missing discovered node");
  const originalLinks = discovery.links.filter(
    (link) => link.targetId === original.nodeId,
  );
  expect(originalLinks.length).toBeGreaterThan(0);

  const socket = join(directory, "tail.sock");
  const localAddress =
    sample.self.output.topology?.globalAddresses?.[0]?.address;
  expect(localAddress).toBeDefined();
  const statuses: string[] = [];
  let directAddress = "100.64.0.75";
  const tailscale = createServer((request, response) => {
    statuses.push(`${request.method} ${request.headers.host} ${request.url}`);
    response.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        BackendState: "Running",
        Self: {
          ID: sample.anchor.slice("tailnet:".length),
          TailscaleIPs: [localAddress],
          DNSName: "LIVING-ROOM.Enoki.Example.",
          Relay: "sea",
          Online: true,
          PrimaryRoutes: ["192.168.10.37/24"],
        },
        Peer: {
          "nodekey:direct": {
            NodeID: 849,
            DNSName: "direct.example.",
            TailscaleIPs: [directAddress],
            CurAddr: "192.168.10.33:41641",
            Online: true,
          },
          "nodekey:relayed": {
            ID: "relay-stable-id",
            DNSName: "relayed.example.",
            TailscaleIPs: ["100.64.0.76"],
            Relay: "fra",
            Active: true,
            LastSeen: "2025-04-06T08:12:09.123Z",
            Online: false,
          },
        },
      }),
    );
  });
  await listen(tailscale, socket);
  const batches: IngestBatch[] = [];
  const gateway = ingestServer(async (batch, headers, _request, response) => {
    const result = await forward(String(world.url), headers, batch);
    response
      .writeHead(result.status, { "Content-Type": "application/json" })
      .end(result.text);
    if (result.status === 202) batches.push(batch);
  });
  const before = await statfs("/", { bigint: true });
  const center = await listen(gateway);
  try {
    const { edgeToken } = await createScenarioClient(world).issueEdgeToken(
      sample.self.observerId,
    );
    const agent = await startEdge(world, directory, {
      observerId: sample.self.observerId,
      token: edgeToken,
      center: center.replace("127.0.0.1", "localhost"),
      name: sample.enrolledTitle,
      socket,
      announce: "HOME.Example.",
      extra: '"sys.role" = "Workstation"',
    });
    try {
      await expect
        .poll(
          () =>
            batches
              .flatMap((batch) => batch.envelopes)
              .some((envelope) =>
                envelope.output.metrics?.some(
                  (metric) => metric.key === "sys.cpu_usage_pct",
                ),
              ),
          { message: agent.lines.join("\n") },
        )
        .toBe(true);
      const envelopes = batches.flatMap((batch) => batch.envelopes);
      world.clock.advance(
        Math.max(...envelopes.map(({ observedAt }) => observedAt)) -
          world.clock.now(),
      );
      const enrolled = nodeSurfaceSchema.parse(
        await readCenter(world, `/api${original.href}`),
      );
      expect(enrolled).toMatchObject({
        nodeId: original.nodeId,
        href: original.href,
        title: sample.enrolledTitle,
        claimAuthority: "self",
        role: "Workstation",
        attributes: {
          "overlay.dns_name": "living-room.enoki.example",
          "overlay.tailnet.home_derp": "sea",
          "overlay.tailnet.primary_routes": "192.168.10.0/24",
        },
      });
      expect(enrolled.addresses).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            address: localAddress,
            addressRole: "owned",
            scope: "global",
            claimAuthority: "self",
          }),
          expect.objectContaining({
            address: "home.example",
            addressRole: "owned",
            scope: "global",
          }),
        ]),
      );
      const topology = topologySurfaceSchema.parse(
        await readCenter(world, "/api/topology"),
      );
      expect(topology.links).toEqual(expect.arrayContaining(originalLinks));
      expect(
        topology.nodes.find(({ title }) => title === "direct")?.attributes,
      ).toMatchObject({ "overlay.tailnet.transport": "direct" });
      expect(
        topology.nodes.find(({ title }) => title === "relayed")?.attributes,
      ).toMatchObject({
        "overlay.tailnet.transport": "relay",
        "overlay.tailnet.home_derp": "fra",
        "overlay.tailnet.last_seen_at": Date.parse("2025-04-06T08:12:09.123Z"),
      });
      expect(statuses).toContain(
        "GET local-tailscaled.sock /localapi/v0/status",
      );

      const system = envelopes.find(
        ({ collectorId }) => collectorId === "builtin:system",
      );
      const network = envelopes.find(
        ({ collectorId }) => collectorId === "builtin:network",
      );
      expect(system?.leaseMs).toBeUndefined();
      expect(system?.output.topology).toBeUndefined();
      expect(system?.output.attributes?.["sys.hostname"]).toBe(
        (await readFile("/proc/sys/kernel/hostname", "utf8")).trimEnd(),
      );
      const cpuCount = (await readFile("/proc/stat", "utf8")).match(
        /^cpu\d+ /gmu,
      )?.length;
      expect(system?.output.metrics).toEqual(
        expect.arrayContaining([
          {
            key: "sys.cpu_count",
            kind: "gauge",
            unit: "count",
            value: cpuCount,
          },
          {
            key: "sys.uptime_seconds",
            kind: "gauge",
            unit: "s",
            value: expect.any(Number),
          },
          {
            key: "sys.mem_total_bytes",
            kind: "gauge",
            unit: "bytes",
            value: expect.any(Number),
          },
        ]),
      );
      const disk = system?.output.metrics?.find(
        ({ key }) => key === "sys.disk_avail_bytes",
      )?.value;
      expect(disk).toBeDefined();
      const after = await statfs("/", { bigint: true });
      const earlier = Number(before.bavail * before.bsize);
      const later = Number(after.bavail * after.bsize);
      const tolerance = 32 * 1024 * 1024;
      expect(disk).toBeGreaterThanOrEqual(Math.min(earlier, later) - tolerance);
      expect(disk).toBeLessThanOrEqual(Math.max(earlier, later) + tolerance);
      expect(network?.leaseMs).toBeGreaterThan(0);
      expect(network?.output.metrics).toContainEqual({
        key: "net.lo.rx_bytes",
        kind: "counter",
        unit: "bytes",
        value: expect.any(Number),
      });
      const privateAddress = Object.values(networkInterfaces())
        .flat()
        .find(
          (address) =>
            address !== undefined &&
            !address.internal &&
            address.family === "IPv4" &&
            /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(
              address.address,
            ),
        );
      if (privateAddress !== undefined) {
        expect(network?.output.topology?.lanInterfaces).toContainEqual(
          expect.objectContaining({
            address: privateAddress.address,
            mac: privateAddress.mac,
          }),
        );
      }
      directAddress = "https://direct.example/path";
      await expect
        .poll(() =>
          agent.lines.some(
            (line) =>
              line.includes('"errorCode":"invalid_collector_output"') &&
              line.includes("output.topology.neighbors[0].globalAddresses[0]"),
          ),
        )
        .toBe(true);
      await stopServer(tailscale);
      await expect
        .poll(() =>
          batches
            .flatMap(({ envelopes }) => envelopes)
            .some(
              (envelope) =>
                envelope.collectorId === "builtin:tailscale" &&
                envelope.output.topology?.anchors?.length === 0,
            ),
        )
        .toBe(true);
      const withdrawal = batches
        .flatMap(({ envelopes }) => envelopes)
        .find(
          (envelope) =>
            envelope.collectorId === "builtin:tailscale" &&
            envelope.output.topology?.anchors?.length === 0,
        );
      expect(withdrawal?.output.topology).toEqual({
        anchors: [],
        globalAddresses: [],
        neighbors: [],
      });
      expect(withdrawal?.leaseMs).toBeGreaterThan(0);
      if (withdrawal === undefined)
        throw new Error("Missing topology withdrawal");
      world.clock.advance(withdrawal.observedAt - world.clock.now());
      const afterWithdrawal = topologySurfaceSchema.parse(
        await readCenter(world, "/api/topology"),
      );
      const tailscaleLinks = topology.links.filter(
        ({ sourceId, kind }) =>
          sourceId === original.nodeId && kind === "neighbor",
      );
      expect(tailscaleLinks.length).toBeGreaterThan(0);
      for (const link of tailscaleLinks)
        expect(afterWithdrawal.links).not.toContainEqual(link);
    } finally {
      await agent.stop();
    }
  } finally {
    await Promise.all([stopServer(gateway), stopServer(tailscale)]);
  }
});

test("retries the same committed observation and replays older samples after a real process restart", async ({
  directory,
  world,
}) => {
  world.clock.advance(Date.now() - world.clock.now());
  const { old, current } = standardHomeSamples.reordered;
  const observerId = old.observerId;
  const { edgeToken } =
    await createScenarioClient(world).issueEdgeToken(observerId);
  const oldName = old.output.attributes?.["sys.name"];
  const oldAddress = old.output.topology?.globalAddresses?.[0]?.address;
  const currentName = current.output.attributes?.["sys.name"];
  const currentAddress = current.output.topology?.globalAddresses?.[0]?.address;
  if (
    typeof oldName !== "string" ||
    typeof currentName !== "string" ||
    oldAddress === undefined ||
    currentAddress === undefined
  ) {
    throw new Error("Missing standard-home replay inputs");
  }

  let mode: "lose-ack" | "offline" | "recover" = "lose-ack";
  let oldCutoff = 0;
  const attempted: IngestBatch[] = [];
  const forwarded: ObservationEnvelope[] = [];
  const recoveries: DisconnectionReport[] = [];
  const gateway = ingestServer(async (batch, headers, _request, response) => {
    attempted.push(batch);
    if (mode === "lose-ack") {
      mode = "offline";
      const result = await forward(String(world.url), headers, batch);
      if (result.status !== 202) {
        response.writeHead(result.status).end(result.text);
        return;
      }
      forwarded.push(...batch.envelopes);
      // The center committed this request. The agent receives no acknowledgement.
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
      // Wait for this agent to collect the new state before forwarding the delayed batch.
      response.destroy();
      return;
    }
    if (fresh.length > 0 && late.length > 0) {
      const first = await forward(String(world.url), headers, {
        envelopes: fresh,
      });
      if (first.status !== 202) {
        response.writeHead(first.status).end(first.text);
        return;
      }
      forwarded.push(...fresh);
    }
    const remaining =
      fresh.length > 0 && late.length > 0
        ? { ...batch, envelopes: late }
        : batch;
    const posted = await forward(String(world.url), headers, remaining);
    if (posted.status === 202) {
      forwarded.push(...remaining.envelopes);
      if (remaining.disconnectionRecord !== undefined) {
        recoveries.push(remaining.disconnectionRecord);
      }
    }
    response
      .writeHead(posted.status, { "Content-Type": "application/json" })
      .end(posted.text);
  });
  const center = await listen(gateway);
  const options = {
    observerId,
    token: edgeToken,
    center,
    buffer: "replay.json",
  };
  try {
    const oldAgent = await startEdge(world, directory, {
      ...options,
      name: oldName,
      announce: oldAddress,
    });
    let accepted: ObservationEnvelope | undefined;
    try {
      await expect.poll(() => forwarded[0]?.collectorId).toBe("builtin:system");
      accepted = forwarded[0];
      await expect
        .poll(() =>
          oldAgent.lines.some((line) =>
            line.includes('"errorCode":"upload_timeout"'),
          ),
        )
        .toBe(true);
      await expect
        .poll(() =>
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
        )
        .toBe(true);
    } finally {
      await oldAgent.stop();
    }
    if (accepted === undefined)
      throw new Error("Missing acknowledged center commit");
    oldCutoff = Date.now();
    mode = "recover";
    const currentAgent = await startEdge(world, directory, {
      ...options,
      name: currentName,
      announce: currentAddress,
    });
    try {
      await expect.poll(() => recoveries.length, { timeout: 10_000 }).toBe(1);
      await currentAgent.stop();
      const report = recoveries[0];
      if (report === undefined) throw new Error("Missing recovery report");
      expect(report.startedAt).toBeGreaterThanOrEqual(accepted.observedAt);
      expect(report.recoveredAt).toBeGreaterThan(oldCutoff);
      expect(report.frozenSnapshot).toMatchObject({
        reason: "upload_timeout",
        recent: expect.arrayContaining([
          expect.objectContaining({
            observedAt: accepted.observedAt,
            collectorId: "builtin:system",
          }),
        ]),
      });
      const later = forwarded.findIndex(
        ({ output }) => output.attributes?.["sys.name"] === currentName,
      );
      const repeated = forwarded.findIndex(
        ({ envelopeId }, index) =>
          index > 0 && envelopeId === accepted?.envelopeId,
      );
      expect(later).toBeGreaterThan(0);
      expect(repeated).toBeGreaterThan(later);
      expect(forwarded[repeated]).toEqual(accepted);
      expect(
        forwarded.some(
          ({ observedAt, collectorId }, index) =>
            index > later &&
            observedAt < oldCutoff &&
            collectorId === "builtin:network",
        ),
      ).toBe(true);
      expect(
        forwarded.every(
          ({ collectorId }) => collectorId !== "builtin:tailscale",
        ),
      ).toBe(true);

      const at = Math.max(
        report.recoveredAt,
        ...forwarded.map(({ observedAt }) => observedAt),
      );
      world.clock.advance(at - world.clock.now());
      const now = topologySurfaceSchema.parse(
        await readCenter(world, "/api/topology"),
      );
      const currentNode = now.nodes.find(({ title }) => title === currentName);
      expect(currentNode).toBeDefined();
      if (currentNode === undefined) throw new Error("Missing current router");
      expect(currentNode.addresses.map(({ address }) => address)).toContain(
        currentAddress,
      );
      expect(currentNode.addresses.map(({ address }) => address)).not.toContain(
        oldAddress,
      );

      const newestOldNetwork = Math.max(
        ...forwarded
          .filter(
            ({ collectorId, observedAt }) =>
              collectorId === "builtin:network" && observedAt <= oldCutoff,
          )
          .map(({ observedAt }) => observedAt),
      );
      const previousNode = nodeSurfaceSchema.parse(
        await readCenter(
          world,
          `/api${currentNode.href}?at=${newestOldNetwork}`,
        ),
      );
      expect(previousNode).toMatchObject({
        title: oldName,
        nodeId: currentNode.nodeId,
      });
      expect(previousNode.addresses.map(({ address }) => address)).toContain(
        oldAddress,
      );

      const timeline = timelineSurfaceSchema.parse(
        await readCenter(world, `/api/timeline?from=${accepted.observedAt}`),
      );
      expect(
        timeline.events.filter(({ kind }) => kind === "disconnectionRecord"),
      ).toEqual([
        {
          kind: "disconnectionRecord",
          nodeId: currentNode.nodeId,
          observedAt: report.recoveredAt,
          observerId,
          ...report,
        },
      ]);
      expect(
        timeline.events.filter(
          (event) =>
            event.kind === "attributeRevision" && event.key === "sys.name",
        ),
      ).toMatchObject([
        { revision: { value: currentName, previousValue: oldName } },
        { revision: { value: oldName } },
      ]);

      const window = metricWindowSchema.parse(
        await readCenter(
          world,
          `/api${currentNode.href}/metrics/sys.uptime_seconds?from=${accepted.observedAt}`,
        ),
      );
      const points = window.segments.flatMap((segment) =>
        segment.granularity === "raw" ? segment.points : [],
      );
      const uniqueAccepted = new Map(
        forwarded
          .filter(({ collectorId }) => collectorId === "builtin:system")
          .map((envelope) => [envelope.envelopeId, envelope]),
      );
      expect(points.map(({ observedAt }) => observedAt)).toEqual(
        [...uniqueAccepted.values()]
          .map(({ observedAt }) => observedAt)
          .toSorted((a, b) => a - b),
      );
    } finally {
      await currentAgent.stop();
    }
  } finally {
    await stopServer(gateway);
  }
});

test("evicts the oldest observations when the disconnection ring fills", async ({
  directory,
  world,
}) => {
  const observerId = "small-disconnection-ring";
  const { edgeToken } =
    await createScenarioClient(world).issueEdgeToken(observerId);
  const capacity = 3;
  const attempted: IngestBatch[] = [];
  const seenEnvelopeIds = new Set<string>();
  let recovered: IngestBatch | undefined;
  let recoveryAccepted = false;
  const gateway = ingestServer(async (batch, headers, _request, response) => {
    attempted.push(batch);
    if (recovered === undefined) {
      for (const { envelopeId } of batch.envelopes) {
        seenEnvelopeIds.add(envelopeId);
      }
      if (seenEnvelopeIds.size <= capacity) {
        response.writeHead(503).end();
        return;
      }
    }
    const result = await forward(String(world.url), headers, batch);
    if (result.status === 202) {
      recovered ??= batch;
      recoveryAccepted ||= batch.disconnectionRecord !== undefined;
    }
    response
      .writeHead(result.status, { "Content-Type": "application/json" })
      .end(result.text);
  });
  const center = await listen(gateway);
  try {
    const agent = await startEdge(world, directory, {
      observerId,
      token: edgeToken,
      center,
      name: "Small ring",
      capacity,
    });
    try {
      await expect.poll(() => recoveryAccepted).toBe(true);
      expect(
        attempted.every(({ envelopes }) => envelopes.length <= capacity),
      ).toBe(true);
      const first = attempted[0]?.envelopes[0];
      if (recovered === undefined || first === undefined)
        throw new Error("Missing ring recovery");
      expect(recovered.envelopes).toHaveLength(capacity);
      expect(
        recovered.envelopes.map(({ envelopeId }) => envelopeId),
      ).not.toContain(first.envelopeId);
      // Different collectors can sample in the same millisecond.
      for (const { observedAt } of recovered.envelopes) {
        expect(observedAt).toBeGreaterThanOrEqual(first.observedAt);
      }
      expect(
        agent.lines.some((line) =>
          line.includes('"errorCode":"buffer_eviction"'),
        ),
      ).toBe(true);
    } finally {
      await agent.stop();
    }
  } finally {
    await stopServer(gateway);
  }
});

test("ignores proxy environment variables and never follows ingest redirects", async ({
  directory,
  world,
}) => {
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
    const observerId = "cleartext-guard";
    const { edgeToken } =
      await createScenarioClient(world).issueEdgeToken(observerId);
    const agent = await startEdge(world, directory, {
      observerId,
      token: edgeToken,
      center: redirectUrl,
      name: "Redirect test",
      env: { HTTP_PROXY: destination, ALL_PROXY: destination, NO_PROXY: "" },
    });
    try {
      await expect.poll(() => authorizations.length).toBeGreaterThan(1);
      await expect
        .poll(() =>
          agent.lines.some((line) =>
            line.includes('"errorCode":"upload_rejected"'),
          ),
        )
        .toBe(true);
      expect(
        authorizations.every(
          (authorization) => authorization === `Bearer ${edgeToken}`,
        ),
      ).toBe(true);
      expect(reached).toBe(0);
    } finally {
      await agent.stop();
    }
  } finally {
    await Promise.all([stopServer(redirector), stopServer(target)]);
  }
});

test("hot reloads local collectors, isolates failures and replays the original buffer", async ({
  directory,
  world,
}) => {
  const observerId = "script-edge";
  const name = "js-local";
  const { edgeToken } =
    await createScenarioClient(world).issueEdgeToken(observerId);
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
  let connected = false;
  const attempted = new Map<string, ObservationEnvelope>();
  const accepted = new Map<string, ObservationEnvelope>();
  const recovered: DisconnectionReport[] = [];
  const gateway = ingestServer(async (batch, headers, _request, response) => {
    for (const envelope of batch.envelopes)
      attempted.set(envelope.envelopeId, envelope);
    if (!connected) {
      response.writeHead(503).end();
      return;
    }
    const result = await forward(String(world.url), headers, batch);
    if (result.status === 202) {
      for (const envelope of batch.envelopes)
        accepted.set(envelope.envelopeId, envelope);
      if (batch.disconnectionRecord !== undefined)
        recovered.push(batch.disconnectionRecord);
    }
    response.writeHead(result.status).end(result.text);
  });
  const center = await listen(gateway);
  const agent = await startEdge(world, directory, {
    observerId,
    token: edgeToken,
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
timeout_ms = 80`,
  });
  try {
    const first = () =>
      [...attempted.values()].find((item) => item.collectorId === "primary");
    await expect
      .poll(() => Boolean(first()), { message: agent.lines.join("\n") })
      .toBe(true);
    expect((await stat(agent.triggerSocket)).mode & 0o777).toBe(0o600);
    await expect(agent.trigger("unknown")).rejects.toThrow();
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
    await expect
      .poll(
        () =>
          [...accepted.values()].filter(
            (item) =>
              item.output.attributes?.["script.healthy"] === true ||
              item.output.attributes?.["script.result"] === "updated script" ||
              item.collectorId === "fault",
          ).length,
      )
      .toBe(3);
    expect(accepted.get(initial.envelopeId)).toEqual(initial);
    expect(initial.collectorVersion).toBe(
      createHash("sha256").update(source).digest("hex"),
    );
    const latest = [...accepted.values()].find(
      (item) => item.output.attributes?.["script.result"] === "updated script",
    );
    expect(latest?.collectorVersion).toBe(
      createHash("sha256").update(updated).digest("hex"),
    );
    expect(
      Date.parse(String(latest?.output.attributes?.["script.cursor"])),
    ).toBe(initial.observedAt);
    await expect.poll(() => recovered.length).toBe(1);

    world.clock.advance(
      Math.max(...[...accepted.values()].map(({ observedAt }) => observedAt)) -
        world.clock.now(),
    );
    const topology = topologySurfaceSchema.parse(
      await readCenter(world, "/api/topology"),
    );
    const node = topology.nodes.find((candidate) => candidate.title === name);
    if (node === undefined)
      throw new Error("The observing node was not published");
    const observed = nodeSurfaceSchema.parse(
      await readCenter(world, `/api${node.href}`),
    );
    expect(observed.attributes).toMatchObject({
      "script.result": "updated script",
      "script.healthy": true,
      "edge.collector.fault.last_error": expect.stringMatching(/timed out/),
    });

    const recoveredSource = `export async function collect() {
      return { attributes: { "script.recovered": true } };
    }`;
    await writeFile(join(directory, "fault.js"), recoveredSource);
    await agent.trigger();
    const cleared = () =>
      [...accepted.values()].find(
        (item) => item.output.attributes?.["script.recovered"] === true,
      );
    await expect.poll(() => Boolean(cleared())).toBe(true);
    const recoveredAt = cleared()?.observedAt;
    if (recoveredAt === undefined)
      throw new Error("The recovered collector did not publish");
    world.clock.advance(recoveredAt - world.clock.now());
    const afterRecovery = nodeSurfaceSchema.parse(
      await readCenter(world, `/api${node.href}`),
    );
    expect(afterRecovery.attributes).toMatchObject({
      "script.recovered": true,
      "edge.collector.fault.last_error": null,
    });
  } finally {
    await agent.stop();
    await stopServer(gateway);
  }
});

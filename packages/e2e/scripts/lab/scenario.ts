import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import type {
  ActiveAlert,
  BriefSurface,
  ProbeLink,
  ProbeResultCollectionItem,
} from "@enoki/core";
import type { ScenarioArchive } from "@enoki/test-scenarios";

import { docker, command, secret, until } from "./command.ts";
import { bridge, connect } from "./network.ts";
import { packedCli, productionBuild } from "./production.ts";
import type { LabRun } from "./run.ts";

export interface BriefNode {
  nodeId: string;
  title: string;
  claimAuthority: string;
  onlineState: string;
  nodeIndicator: string;
  activeAlerts?: ActiveAlert[];
  highestAlertSeverity?: "warning" | "critical";
  lanScopes: string[];
  addresses: { address: string; scope: string; scopeKey?: string }[];
}
export interface NodeView extends BriefNode {
  parentId?: string;
  topologyConflicts: (
    | { kind: "address"; address: string; nodeIds: string[] }
    | { kind: "anchor" | "parent"; nodeIds: string[] }
  )[];
  addresses: {
    address: string;
    scope: string;
    scopeKey: string;
    claimAuthority: string;
    addressRole: string;
  }[];
}
export interface IngestEncodingEntry {
  receivedAt: number;
  observerId: string;
  contentEncoding: string;
  compressedBytes: number;
  uncompressedBytes: number;
}
export interface CapturedSmtpMessage {
  receivedAt: number;
  encrypted: boolean;
  starttlsUpgraded: boolean;
  mailFrom: string;
  rcptTo: string[];
  headers: Record<string, string>;
  body: string;
  raw: string;
}
export interface CapturedWebhookRequest {
  receivedAt: number;
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}
export interface Recovery {
  startedAt: number;
  recoveredAt: number;
  frozenSnapshot: {
    reason: string;
    networkEvent?: {
      kind: string;
      carrierUp?: boolean;
      interface?: string;
      action?: string;
      nextHops?: { gateway?: string }[];
    };
    recent: { collectorId: string; observedAt: number }[];
  };
}
export interface Envelope {
  observerId: string;
  collectorId: string;
  observedAt: number;
  envelopeId: string;
  output: {
    attributes?: Record<string, unknown>;
    metrics?: { key: string; value: number; unit: string }[];
    topology?: {
      lanInterfaces?: { address: string; gatewayIp?: string }[];
      hostedGuestMacs?: { mac: string; interface: string }[];
      anchors?: string[];
      globalAddresses?: unknown[];
      neighbors?: {
        anchors: string[];
        contact?: { active: boolean; lastSeenAt?: number };
        lanAddresses?: { address: string; mac?: string }[];
      }[];
    };
  };
}

type System = "systemd" | "openwrt" | "volatile-init";
export type RecordedBatch =
  ScenarioArchive["phases"][number]["batches"][number] & {
    acceptedAt: number;
  };

export async function createScenario(run: LabRun, switchRoutes = true) {
  const { image } = await productionBuild();
  const {
    systemd,
    openwrt,
    "volatile-init": volatileInit,
  } = JSON.parse(
    await readFile(
      new URL("../../.local/lab/images.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, string>;
  assert.ok(
    systemd && openwrt && volatileInit,
    "Missing node image preparation",
  );
  const adminToken = secret(randomBytes(32).toString("base64url"));
  const net = run.container("management");
  const data = await run.volume("data");
  await docker("network", "create", ...run.labels, net);
  await run.start(
    "switch",
    systemd,
    ["--network=none", "--entrypoint=sleep"],
    ["infinity"],
  );
  await bridge(run, "services");
  if (switchRoutes) {
    await run.ns(
      "switch",
      "ip",
      "addr",
      "add",
      "10.77.0.1/24",
      "dev",
      "services",
    );
    await run.ns("switch", "sysctl", "-w", "net.ipv4.ip_forward=1");
  }
  const startCenter = async (role: string) => {
    const name = await run.start(role, image, [
      "--network",
      net,
      "-p",
      "127.0.0.1::3000",
      "-v",
      `${data}:/data`,
      "-e",
      `ENOKI_ADMIN_TOKEN=${adminToken}`,
    ]);
    // Preserve replies through Docker's published port. Only the isolated lab
    // service segment can originate connections from the application.
    await run.ns(
      role,
      "iptables",
      "-I",
      "OUTPUT",
      "-o",
      "eth0",
      "-m",
      "conntrack",
      "--ctstate",
      "NEW",
      "-j",
      "REJECT",
    );
    await connect(run, role, "services", "lab0", "10.77.0.2/24");
    const port = await docker("port", name, "3000/tcp");
    assert.match(port, /^127\.0\.0\.1:\d+$/);
    const url = `http://${port}`;
    await until(
      "published center health",
      async () =>
        (
          await fetch(`${url}/api/health`, {
            signal: AbortSignal.timeout(1200),
          })
        ).status,
      (status) => status === 200,
    );
    return { url, name };
  };
  const center = await startCenter("center");
  const recorder = fileURLToPath(new URL("./record.ts", import.meta.url));
  await run.start(
    "recorder",
    image,
    [
      "--network=none",
      "--no-healthcheck",
      "--tmpfs=/data",
      "--entrypoint=node",
      "--mount",
      `type=bind,src=${recorder},dst=/tmp/record.ts,readonly`,
    ],
    ["/tmp/record.ts"],
  );
  await connect(run, "recorder", "services", "lab0", "10.77.0.3/24");
  await run.ns("recorder", "ip", "route", "add", "default", "via", "10.77.0.1");
  const base = ["--network=none", "--privileged", "--cgroupns=private"];
  const systems = new Map<string, System>();
  const startNode = async (
    role: string,
    system: System,
    options: string[] = [],
    args: string[] = [],
  ) => {
    systems.set(role, system);
    const name = run.container(role);
    if (system === "openwrt") {
      await run.start(
        role,
        openwrt,
        [
          "--network=none",
          "--cgroupns=private",
          "--cap-add=NET_ADMIN",
          "--device=/dev/net/tun",
          ...options,
        ],
        args,
      );
      await until(
        "OpenWrt service bus",
        () => docker("exec", name, "ubus", "call", "service", "list"),
        Boolean,
      );
      assert.equal(await docker("exec", name, "cat", "/proc/1/comm"), "procd");
    } else if (system === "volatile-init") {
      await run.start(role, volatileInit, [
        ...base,
        "--read-only",
        "-v",
        `${await run.volume(role + "-boot")}:/boot`,
      ]);
      await until(
        "volatile init and persistent boot volume",
        () =>
          docker(
            "exec",
            name,
            "sh",
            "-ec",
            'test "$(cat /proc/1/comm)" = init && test "$(stat -f -c %T /)" = tmpfs && test -x /boot/restore-edge',
          ).then(() => true),
        Boolean,
      );
    } else {
      await run.start(role, systemd, [
        ...base,
        "--tmpfs",
        "/run",
        "--tmpfs",
        "/run/lock",
      ]);
      await until(
        `${role} systemd`,
        () =>
          docker("exec", name, "systemctl", "show", "-p", "Version", "--value"),
        Boolean,
      );
      assert.equal(
        await docker("exec", name, "cat", "/proc/1/comm"),
        "systemd",
      );
    }
  };
  const arch = await docker("version", "--format", "{{.Server.Arch}}");
  assert.ok(
    arch === "amd64" || arch === "arm64",
    `Unsupported Docker architecture: ${arch}`,
  );
  const artifact = arch === "amd64" ? "x86_64" : "aarch64";
  const edgeArchive = await readFile(
    fileURLToPath(import.meta.resolve(`@enoki/enoki-edge/archive/${artifact}`)),
  );
  const unpackEdge = (role: string) =>
    command(
      "docker",
      ["exec", "-i", run.container(role), "tar", "-xzf", "-", "-C", "/tmp"],
      edgeArchive,
    );
  const installed = new Set<string>();
  const install = async (
    role: string,
    options: {
      title: string;
      config?: string;
      collectors?: {
        id: string;
        allowExec?: string[];
        readRoots?: string[];
        intervalMs?: number;
      }[];
      intervalMs?: number;
      attributes?: Record<string, string | number>;
      configDir?: string;
      installNative?: () => Promise<void>;
    },
  ) => {
    const system = systems.get(role);
    assert.ok(system, "Node must be started before installing its service");
    const name = run.container(role);
    const response = await fetch(`${center.url}/api/edge-tokens`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ observerId: role }),
    });
    assert.equal(response.status, 201);
    const { edgeToken } = await response.json();
    installed.add(role);
    secret(edgeToken);
    // An empty recovery batch has no observer field. Bind its authenticated
    // bearer to the issued role without persisting the credential.
    const digest = createHash("sha256").update(edgeToken).digest("hex");
    await command(
      "docker",
      [
        "exec",
        "-i",
        run.container("recorder"),
        "sh",
        "-ec",
        "cat > /tmp/observer-" + digest,
      ],
      role,
    );
    const dir =
      options.configDir ??
      (system === "volatile-init" ? "/boot/enoki" : "/etc/enoki");
    const collectorConfig: string[] = [];
    for (const {
      id,
      allowExec = [],
      readRoots,
      intervalMs,
    } of options.collectors ?? []) {
      const path = fileURLToPath(
        import.meta.resolve(`@enoki/test-scenarios/collectors/${id}.js`),
      );
      await docker("exec", name, "mkdir", "-p", dir);
      // OpenWrt pivots to its small disk after boot. Write through the live root.
      await command(
        "docker",
        ["exec", "-i", name, "sh", "-ec", 'cat >"$1"', "sh", `${dir}/${id}.js`],
        await readFile(path),
      );
      collectorConfig.push(
        "[[collectors]]",
        `id = "${id}"`,
        `path = "${id}.js"`,
        `allow_exec = ${JSON.stringify(allowExec)}`,
      );
      if (intervalMs !== undefined) {
        collectorConfig.push(`interval_ms = ${intervalMs}`);
      }
      if (readRoots)
        collectorConfig.push(`read_roots = ${JSON.stringify(readRoots)}`);
    }
    const config = [
      `observer_id = "${role}"`,
      `edge_token = "${edgeToken}"`,
      'center_url = "http://10.77.0.3:3000"',
      `interval_ms = ${options.intervalMs ?? 10000}`,
      options.config ?? "",
      ...collectorConfig,
      "[attributes]",
      `"sys.name" = ${JSON.stringify(options.title)}`,
      ...Object.entries(options.attributes ?? {}).map(
        ([key, value]) => JSON.stringify(key) + " = " + JSON.stringify(value),
      ),
    ].join("\n");
    if (options.installNative === undefined) await unpackEdge(role);
    await command(
      "docker",
      [
        "exec",
        "-i",
        name,
        "sh",
        "-ec",
        'umask 077; mkdir -p "$1"; cat >"$1/edge.toml"',
        "sh",
        dir,
      ],
      config,
    );
    if (system === "volatile-init") {
      await docker(
        "exec",
        name,
        "sh",
        "-ec",
        "cp /tmp/enoki-edge /boot/enoki-edge && /boot/restore-edge && kill -HUP 1",
      );
    } else if (options.installNative !== undefined) {
      await options.installNative();
    } else {
      await docker(
        "exec",
        name,
        "/tmp/enoki-edge",
        "service",
        "install",
        "--config-dir",
        dir,
      );
    }
    if (system === "openwrt") {
      await until(
        "procd edge instance",
        async () =>
          JSON.parse(
            await docker(
              "exec",
              name,
              "ubus",
              "call",
              "service",
              "list",
              '{"name":"enoki-edge"}',
            ),
          ),
        (result) =>
          Object.values(result["enoki-edge"]?.instances ?? {}).some(
            (instance) => (instance as { running: boolean }).running,
          ),
      );
    } else if (system === "systemd") {
      await until(
        `${role} installed unit`,
        () => docker("exec", name, "systemctl", "is-active", "enoki-edge"),
        (state) => state === "active",
      );
    }
    await until(
      `${role} trigger socket`,
      () =>
        docker(
          "exec",
          name,
          "/usr/local/bin/enoki-edge",
          "trigger",
          "--config",
          dir + "/edge.toml",
        ).then(() => true),
      Boolean,
    );
  };
  const topology = async () => {
    const [response, probesResponse] = await Promise.all([
      fetch(center.url + "/api/topology?include=status,probeLinks", {
        headers: { authorization: `Bearer ${adminToken}` },
      }),
      fetch(center.url + "/api/probe-results", {
        headers: { authorization: `Bearer ${adminToken}` },
      }),
    ]);
    assert.equal(response.status, 200);
    assert.equal(probesResponse.status, 200);
    const graph = (await response.json()) as {
      nodes: { nodeId: string }[];
      probeLinks: ProbeLink[];
      links: { sourceId: string; targetId: string; kind: string }[];
    };
    const probeResults = (await probesResponse.json()) as {
      items: ProbeResultCollectionItem[];
    };
    const nodes = await Promise.all(
      graph.nodes.map(async ({ nodeId }) => {
        const detailResponse = await fetch(
          `${center.url}/api/nodes/${encodeURIComponent(nodeId)}`,
          { headers: { authorization: `Bearer ${adminToken}` } },
        );
        assert.equal(detailResponse.status, 200);
        return (await detailResponse.json()) as NodeView;
      }),
    );
    return {
      nodes,
      probes: probeResults.items,
      probeLinks: graph.probeLinks,
      links: graph.links,
    };
  };
  const briefSurface = async (at?: number): Promise<BriefSurface> =>
    JSON.parse(
      await packedCli(center.url, adminToken, [
        "brief",
        ...(at === undefined ? [] : ["--at", new Date(at).toISOString()]),
        "--output=structured",
      ]),
    ).data;
  const brief = async (): Promise<BriefNode[]> =>
    (await briefSurface()).nodes as unknown as BriefNode[];
  const readRecorderNdjson = async <T>(file: string): Promise<T[]> =>
    (await docker("exec", run.container("recorder"), "cat", file))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as T);
  const recorded = (): Promise<RecordedBatch[]> =>
    readRecorderNdjson<RecordedBatch>("/tmp/accepted.ndjson");
  const ingestEncodings = () =>
    readRecorderNdjson<IngestEncodingEntry>("/tmp/ingest-encodings.ndjson");
  const smtpMessages = () =>
    readRecorderNdjson<CapturedSmtpMessage>("/tmp/smtp-messages.ndjson");
  const webhookRequests = () =>
    readRecorderNdjson<CapturedWebhookRequest>("/tmp/webhook-requests.ndjson");
  const edgeStatus = async (
    role: string,
    options: { configPath?: string; socketPath?: string } = {},
  ): Promise<{
    observerId: string;
    startedAt: number;
    at: number;
    buffer: { count: number; bytes: number; capacity: number };
    upload: {
      attempts: number;
      successes: number;
      failures: number;
      consecutiveFailures: number;
      lastRttMs: number | null;
      lastSuccessAt: number | null;
      lastError: string | null;
    };
    collectors: Array<{
      id: string;
      runs: number;
      failures: number;
      lastRunAt: number;
      lastDurationMs: number;
      p95DurationMs: number;
      maxDurationMs: number;
      lastSteps: number | null;
      maxSteps: number | null;
      lastError: string | null;
      lastFailureAt: number | null;
    }>;
  }> => {
    const args = ["/usr/local/bin/enoki-edge", "status", "--json"];
    if (options.socketPath !== undefined) {
      args.push("--socket-path", options.socketPath);
    } else if (options.configPath !== undefined) {
      args.push("--config", options.configPath);
    } else {
      const dir =
        systems.get(role) === "volatile-init" ? "/boot/enoki" : "/etc/enoki";
      args.push("--config", `${dir}/edge.toml`);
    }
    return JSON.parse(await docker("exec", run.container(role), ...args));
  };
  const phases: ScenarioArchive["phases"] = [];
  let cursor = 0;
  const checkpoint = async (name: string) => {
    const batches = await recorded();
    phases.push({
      name,
      batches: batches
        .slice(cursor)
        .map(({ receivedAt, observerId, body }) => ({
          receivedAt,
          observerId,
          body,
        })),
    });
    cursor = batches.length;
  };
  const acceptedBatches = async () =>
    (await recorded()).map(
      ({ body }) =>
        body as
          | Envelope
          | { envelopes: Envelope[]; disconnectionRecord?: Recovery },
    );
  const archive = async (
    name: string,
    sleeping: readonly string[] = [],
  ): Promise<ScenarioArchive> => {
    // CPU utilization needs two kernel samples from each enrolled observer.
    await until(
      "a fresh CPU measurement from every enrolled observer",
      recorded,
      (batches) => {
        const fresh = batches
          .slice(cursor)
          .flatMap(({ body }) =>
            "envelopes" in body ? body.envelopes : [body],
          );
        const all = batches.flatMap(({ body }) =>
          "envelopes" in body ? body.envelopes : [body],
        );
        return [...installed].every((role) => {
          const samples = sleeping.includes(role) ? all : fresh;
          return samples.some(
            (e) =>
              e.observerId === role &&
              e.output.metrics?.some((m) => m.key === "sys.cpu_usage_pct"),
          );
        });
      },
    );
    await checkpoint(name);
    return { phases };
  };
  const accepted = async () =>
    (await acceptedBatches()).flatMap((body) =>
      "envelopes" in body ? body.envelopes : [body],
    );
  return {
    center,
    adminToken,
    images: { systemd, openwrt, "volatile-init": volatileInit },
    startNode,
    unpackEdge,
    install,
    accepted,
    acceptedBatches,
    recorded,
    archive,
    checkpoint,
    brief,
    briefSurface,
    ingestEncodings,
    smtpMessages,
    webhookRequests,
    edgeStatus,
    topology,
    restart: () => startCenter("center2"),
  };
}

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import {
  activeAlertsResponseSchema,
  caseRecordSchema,
  diagnosticsSnapshotSchema,
  edgeTokenListResponseSchema,
  issuedEdgeTokenSchema,
  probeResultsCollectionSchema,
  topologyGraphSchema,
} from "@enoki/core";
import { readScenarioSamples } from "@enoki/test-scenarios";

import { command, redact, secret, until } from "./command.ts";
import { withSignalGuard } from "./lifecycle.ts";
import { productionBuild } from "./production.ts";
import { LabRun, reapComposeResources } from "./run.ts";

const emptyProject = { containers: [], networks: [], volumes: [] } as const;

type ComposeCenter = {
  readonly project: string;
  readonly composeFile: string;
  readonly envFile: string;
  readonly env: NodeJS.ProcessEnv;
  readonly url: URL;
  readonly token: string;
};

export type ComposeVerificationResult = {
  readonly project: string;
  readonly envDir: string;
  readonly evidence: string;
  readonly lockFile: string;
};

export type ComposeVerificationOptions = {
  readonly onReady?: (
    info: ComposeVerificationResult,
    signal: AbortSignal,
  ) => Promise<void>;
};

function composeEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    "ENOKI_ADMIN_TOKEN",
    "ENOKI_BIND",
    "ENOKI_IMAGE",
    "COMPOSE_ENV_FILES",
    "COMPOSE_FILE",
    "COMPOSE_PROJECT_NAME",
  ])
    delete env[key];
  return env;
}

function compose(
  center: Pick<ComposeCenter, "project" | "composeFile" | "envFile" | "env">,
  args: string[],
  timeout = 120_000,
  signal?: AbortSignal,
): Promise<string> {
  return command(
    "docker",
    [
      "compose",
      "--project-name",
      center.project,
      "--file",
      center.composeFile,
      "--env-file",
      center.envFile,
      ...args,
    ],
    undefined,
    {
      env: center.env,
      timeout,
      ...(signal === undefined ? {} : { signal }),
    },
  );
}

async function loopbackPort(): Promise<number> {
  const server = createServer();
  server.listen({ host: "127.0.0.1", port: 0, exclusive: true });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.close((error) =>
      error === undefined ? resolvePromise() : rejectPromise(error),
    );
  });
  return address.port;
}

export async function composeProjectResources(project: string) {
  const filter = `label=com.docker.compose.project=${project}`;
  const list = async (kind: "container" | "network" | "volume") =>
    (
      await command("docker", [
        kind,
        "ls",
        ...(kind === "container" ? ["-a"] : []),
        "--filter",
        filter,
        "--format",
        kind === "container" ? "{{.Names}}" : "{{.Name}}",
      ])
    )
      .split("\n")
      .filter(Boolean);
  return {
    containers: await list("container"),
    networks: await list("network"),
    volumes: await list("volume"),
  };
}

function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timer = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timer : AbortSignal.any([timer, signal]);
}

async function waitHealthy(center: ComposeCenter, signal?: AbortSignal) {
  return until(
    "compose center health",
    async () => {
      const response = await fetch(new URL("/api/health", center.url), {
        signal: requestSignal(2000, signal),
      });
      return { status: response.status, body: await response.json() };
    },
    ({ status, body }) =>
      status === 200 &&
      typeof body === "object" &&
      body !== null &&
      "ok" in body &&
      body.ok === true,
    90_000,
  );
}

function adminHeaders(center: ComposeCenter) {
  return { Authorization: `Bearer ${center.token}` };
}

async function json<T>(
  center: ComposeCenter,
  path: string,
  headers: Record<string, string> = adminHeaders(center),
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(new URL(path, center.url), {
    headers,
    signal: requestSignal(10_000, signal),
  });
  assert.equal(response.status, 200, `GET ${path}`);
  return (await response.json()) as T;
}

async function verifyMissingToken(
  center: ComposeCenter,
  envFile: string,
  signal: AbortSignal,
) {
  let failure: unknown;
  try {
    await compose(
      { ...center, envFile },
      ["up", "-d", "--wait", "--wait-timeout", "5"],
      60_000,
      signal,
    );
  } catch (error) {
    failure = error;
  }
  signal.throwIfAborted();
  assert.ok(
    failure instanceof Error,
    "Compose must reject a missing ENOKI_ADMIN_TOKEN",
  );
  assert.match(failure.message, /ENOKI_ADMIN_TOKEN/u);
  assert.match(failure.message, /set ENOKI_ADMIN_TOKEN in \.env/u);
  assert.deepEqual(
    await composeProjectResources(center.project),
    emptyProject,
    "A rejected compose configuration must not create project resources",
  );
}

async function verifyHttpSurface(center: ComposeCenter, signal: AbortSignal) {
  const index = await fetch(new URL("/", center.url), {
    signal: requestSignal(10_000, signal),
  });
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type") ?? "", /text\/html/u);
  const html = await index.text();
  assert.match(html, /<div id="app">/u);
  const assetPath = /src="(\/assets\/[^"]+\.js)"/u.exec(html)?.[1];
  assert.ok(assetPath, "Static index must reference a built JavaScript asset");
  const asset = await fetch(new URL(assetPath, center.url), {
    signal: requestSignal(10_000, signal),
  });
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type") ?? "", /javascript/u);
  await asset.body?.cancel();

  const unauthorized = await fetch(new URL("/api/topology", center.url), {
    signal: requestSignal(10_000, signal),
  });
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(await unauthorized.json(), { code: "unauthorized" });
  const unauthorizedDiag = await fetch(
    new URL("/api/diagnostics", center.url),
    { signal: requestSignal(10_000, signal) },
  );
  assert.equal(unauthorizedDiag.status, 401);
  const authorized = await fetch(
    new URL("/api/topology?include=status,probeLinks", center.url),
    {
      headers: adminHeaders(center),
      signal: requestSignal(10_000, signal),
    },
  );
  assert.equal(authorized.status, 200);
  topologyGraphSchema.parse(await authorized.json());
  activeAlertsResponseSchema.parse(
    await json(center, "/api/alerts", undefined, signal),
  );
  probeResultsCollectionSchema.parse(
    await json(center, "/api/probe-results", undefined, signal),
  );
  diagnosticsSnapshotSchema.parse(
    await json(center, "/api/diagnostics", undefined, signal),
  );
}

async function writeData(center: ComposeCenter, signal: AbortSignal) {
  const [sample] = readScenarioSamples(
    "all-in-one",
    { observerId: "router", collectorId: "builtin:system" },
    Date.now(),
  );
  assert.ok(sample, "Missing recorded all-in-one sample");
  const issuance = await fetch(new URL("/api/edge-tokens", center.url), {
    method: "POST",
    headers: { ...adminHeaders(center), "Content-Type": "application/json" },
    body: JSON.stringify({ observerId: sample.observerId }),
    signal: requestSignal(10_000, signal),
  });
  assert.equal(issuance.status, 201);
  const { edgeToken } = issuedEdgeTokenSchema.parse(await issuance.json());
  secret(edgeToken);
  const ingestion = await fetch(new URL("/api/ingest", center.url), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${edgeToken}`,
      "Content-Type": "application/json",
      "Content-Encoding": "gzip",
    },
    body: gzipSync(JSON.stringify(sample)),
    signal: requestSignal(10_000, signal),
  });
  assert.equal(ingestion.status, 202);
  assert.deepEqual(await ingestion.json(), { ok: true });

  const graph = await until(
    "compose center recorded node",
    async () =>
      topologyGraphSchema.parse(
        await json(center, "/api/topology?include=status", undefined, signal),
      ),
    (value) => value.nodes.length > 0,
    30_000,
  );
  const nodeId = graph.nodes[0]!.nodeId;
  const created = await fetch(new URL("/api/cases", center.url), {
    method: "POST",
    headers: { ...adminHeaders(center), "Content-Type": "application/json" },
    body: JSON.stringify({
      caseId: "compose-gate",
      title: "Compose deployment gate",
      verdict: "Observation and knowledge data survive a compose restart",
      nodeIds: [nodeId],
    }),
    signal: requestSignal(10_000, signal),
  });
  assert.equal(created.status, 201);
  const entry = await fetch(
    new URL("/api/cases/compose-gate/entries", center.url),
    {
      method: "POST",
      headers: { ...adminHeaders(center), "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "finding",
        text: "Written before the compose restart",
      }),
      signal: requestSignal(10_000, signal),
    },
  );
  assert.equal(entry.status, 201);
  return { nodeId, observerId: sample.observerId };
}

async function verifyPersistentData(
  center: ComposeCenter,
  expected: Awaited<ReturnType<typeof writeData>>,
  signal: AbortSignal,
) {
  const tokens = edgeTokenListResponseSchema.parse(
    await json(center, "/api/edge-tokens", undefined, signal),
  );
  assert.ok(
    tokens.tokens.some((token) => token.observerId === expected.observerId),
    "Edge credential must survive the compose restart",
  );
  const graph = topologyGraphSchema.parse(
    await json(center, "/api/topology?include=status", undefined, signal),
  );
  assert.ok(
    graph.nodes.some((node) => node.nodeId === expected.nodeId),
    "Observed node must survive the compose restart",
  );
  const record = caseRecordSchema.parse(
    await json(center, "/api/cases/compose-gate", undefined, signal),
  );
  assert.deepEqual(record.nodeIds, [expected.nodeId]);
  assert.equal(
    record.verdict,
    "Observation and knowledge data survive a compose restart",
  );
  assert.equal(record.entries.length, 1);
  assert.equal(record.entries[0]?.text, "Written before the compose restart");
}

async function saveEvidence(
  center: ComposeCenter,
  evidenceDir: string,
  failure: unknown,
) {
  await mkdir(evidenceDir, { recursive: true, mode: 0o700 });
  const message =
    failure instanceof Error
      ? (failure.stack ?? failure.message)
      : String(failure);
  await writeFile(join(evidenceDir, "failure.log"), redact(message) + "\n", {
    flag: "a",
  });
  for (const [name, args] of [
    ["ps.log", ["ps", "--all"]],
    ["logs.log", ["logs", "--no-color"]],
  ] as const) {
    try {
      const output = await compose(center, [...args], 60_000);
      await writeFile(join(evidenceDir, name), redact(output));
    } catch (error) {
      await writeFile(
        join(evidenceDir, name),
        redact(`Could not capture compose ${args[0]}: ${String(error)}\n`),
      );
    }
  }
}

/**
 * Deploys the production image through the root compose file, then verifies its HTTP surface,
 * restart persistence and teardown. The root image preparation task records the compose path.
 *
 * When `options.onReady` is provided, it runs after `compose up --wait` and `/api/health` succeed,
 * receiving the run metadata and interruption `AbortSignal`. Returns the resolved project and path
 * metadata once teardown succeeds cleanly.
 */
export async function verifyComposeDeployment(
  options: ComposeVerificationOptions = {},
): Promise<ComposeVerificationResult> {
  const { image, composeFile } = await productionBuild();
  const lease = await LabRun.reserveCompose();
  const info: ComposeVerificationResult = {
    project: lease.project,
    envDir: lease.envDir,
    evidence: lease.evidence,
    lockFile: lease.lockFile,
  };
  const token = secret(randomBytes(32).toString("base64url"));
  const port = await loopbackPort();
  const envFile = join(lease.envDir, "center.env");
  const missingTokenFile = join(lease.envDir, "missing-token.env");
  const center: ComposeCenter = {
    project: lease.project,
    composeFile,
    envFile,
    env: composeEnvironment(),
    url: new URL(`http://127.0.0.1:${port}`),
    token,
  };
  let envPrepared = false;

  return withSignalGuard(
    async (signal) => {
      await mkdir(lease.envDir, { recursive: true, mode: 0o700 });
      const baseEnvironment = [
        `ENOKI_IMAGE=${image}`,
        `ENOKI_BIND=127.0.0.1:${port}`,
      ].join("\n");
      await writeFile(
        envFile,
        `${baseEnvironment}\nENOKI_ADMIN_TOKEN=${token}\n`,
        { mode: 0o600 },
      );
      await writeFile(missingTokenFile, `${baseEnvironment}\n`, {
        mode: 0o600,
      });
      envPrepared = true;

      await verifyMissingToken(center, missingTokenFile, signal);
      await compose(
        center,
        ["up", "-d", "--wait", "--wait-timeout", "90"],
        180_000,
        signal,
      );
      const mapping = await compose(
        center,
        ["port", "center", "3000"],
        120_000,
        signal,
      );
      assert.equal(mapping, `127.0.0.1:${port}`);
      await waitHealthy(center, signal);

      if (options.onReady !== undefined) {
        await options.onReady(info, signal);
      }

      const [container] = (
        await compose(center, ["ps", "-q", "center"], 120_000, signal)
      ).split("\n");
      assert.ok(container, "Compose must expose the center container");
      const mounts = await command(
        "docker",
        [
          "inspect",
          "-f",
          "{{range .Mounts}}{{.Type}}:{{.Name}}:{{.Destination}} {{end}}",
          container,
        ],
        undefined,
        { signal },
      );
      assert.ok(
        mounts.includes(`volume:${lease.project}_enoki-data:/data`),
        `Expected the named data volume, got: ${mounts}`,
      );
      const processStatus = await command(
        "docker",
        ["exec", container, "cat", "/proc/1/status"],
        undefined,
        { signal },
      );
      assert.match(processStatus, /^Uid:\s+[1-9]\d*\s+[1-9]\d*\s+/mu);

      await verifyHttpSurface(center, signal);
      const expected = await writeData(center, signal);
      await compose(center, ["restart"], 120_000, signal);
      await waitHealthy(center, signal);
      await verifyPersistentData(center, expected, signal);

      await compose(center, ["stop", "--timeout", "30"], 60_000, signal);
      assert.equal(
        await command(
          "docker",
          ["inspect", "-f", "{{.State.ExitCode}}", container],
          undefined,
          { signal },
        ),
        "0",
        "SIGTERM must stop the center gracefully",
      );
      await compose(
        center,
        ["down", "--volumes", "--remove-orphans"],
        120_000,
        signal,
      );
      assert.deepEqual(
        await composeProjectResources(lease.project),
        emptyProject,
        "Compose teardown must remove containers, networks and temporary volumes",
      );
      return info;
    },
    async (failure) => {
      let cleanTeardown = failure === undefined;
      try {
        if (failure !== undefined) {
          try {
            await saveEvidence(center, lease.evidence, failure);
          } catch (evidenceError) {
            process.stderr.write(
              `Could not save compose evidence: ${String(evidenceError)}\n`,
            );
          }
          try {
            if (envPrepared) {
              await compose(
                center,
                ["down", "--volumes", "--remove-orphans"],
                120_000,
              );
            }
          } catch (cleanupError) {
            process.stderr.write(
              `Could not clean the compose project via compose down: ${String(cleanupError)}\n`,
            );
          }
          const remaining = await reapComposeResources(lease.project);
          if (remaining.length > 0) {
            process.stderr.write(
              `Could not clean residual compose resources: ${remaining.join("\n")}\n`,
            );
          }
          const resources = await composeProjectResources(lease.project);
          cleanTeardown =
            resources.containers.length === 0 &&
            resources.networks.length === 0 &&
            resources.volumes.length === 0;
        }
      } finally {
        await lease.release(cleanTeardown);
      }
    },
  );
}

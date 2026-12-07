import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
import { productionBuild } from "./production.ts";

const local = fileURLToPath(new URL("../../.local/", import.meta.url));
const evidence = fileURLToPath(
  new URL("../../test-results/compose-gate/", import.meta.url),
);
const emptyProject = { containers: [], networks: [], volumes: [] } as const;

type ComposeCenter = {
  readonly project: string;
  readonly composeFile: string;
  readonly envFile: string;
  readonly env: NodeJS.ProcessEnv;
  readonly url: URL;
  readonly token: string;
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
    { env: center.env, timeout },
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

async function projectResources(project: string) {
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

async function waitHealthy(center: ComposeCenter) {
  return until(
    "compose center health",
    async () => {
      const response = await fetch(new URL("/api/health", center.url), {
        signal: AbortSignal.timeout(2000),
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
): Promise<T> {
  const response = await fetch(new URL(path, center.url), {
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200, `GET ${path}`);
  return (await response.json()) as T;
}

async function verifyMissingToken(center: ComposeCenter, envFile: string) {
  let failure: unknown;
  try {
    await compose(
      { ...center, envFile },
      ["up", "-d", "--wait", "--wait-timeout", "5"],
      60_000,
    );
  } catch (error) {
    failure = error;
  }
  assert.ok(
    failure instanceof Error,
    "Compose must reject a missing ENOKI_ADMIN_TOKEN",
  );
  assert.match(failure.message, /ENOKI_ADMIN_TOKEN/u);
  assert.match(failure.message, /set ENOKI_ADMIN_TOKEN in \.env/u);
  assert.deepEqual(
    await projectResources(center.project),
    emptyProject,
    "A rejected compose configuration must not create project resources",
  );
}

async function verifyHttpSurface(center: ComposeCenter) {
  const index = await fetch(new URL("/", center.url), {
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type") ?? "", /text\/html/u);
  const html = await index.text();
  assert.match(html, /<div id="app">/u);
  const assetPath = /src="(\/assets\/[^"]+\.js)"/u.exec(html)?.[1];
  assert.ok(assetPath, "Static index must reference a built JavaScript asset");
  const asset = await fetch(new URL(assetPath, center.url), {
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type") ?? "", /javascript/u);
  await asset.body?.cancel();

  const unauthorized = await fetch(new URL("/api/topology", center.url), {
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(await unauthorized.json(), { code: "unauthorized" });
  const unauthorizedDiag = await fetch(
    new URL("/api/diagnostics", center.url),
    { signal: AbortSignal.timeout(10_000) },
  );
  assert.equal(unauthorizedDiag.status, 401);
  const authorized = await fetch(
    new URL("/api/topology?include=status,probeLinks", center.url),
    { headers: adminHeaders(center), signal: AbortSignal.timeout(10_000) },
  );
  assert.equal(authorized.status, 200);
  topologyGraphSchema.parse(await authorized.json());
  activeAlertsResponseSchema.parse(await json(center, "/api/alerts"));
  probeResultsCollectionSchema.parse(await json(center, "/api/probe-results"));
  diagnosticsSnapshotSchema.parse(await json(center, "/api/diagnostics"));
}

async function writeData(center: ComposeCenter) {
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
    signal: AbortSignal.timeout(10_000),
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
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(ingestion.status, 202);
  assert.deepEqual(await ingestion.json(), { ok: true });

  const graph = await until(
    "compose center recorded node",
    async () =>
      topologyGraphSchema.parse(
        await json(center, "/api/topology?include=status"),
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
    signal: AbortSignal.timeout(10_000),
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
      signal: AbortSignal.timeout(10_000),
    },
  );
  assert.equal(entry.status, 201);
  return { nodeId, observerId: sample.observerId };
}

async function verifyPersistentData(
  center: ComposeCenter,
  expected: Awaited<ReturnType<typeof writeData>>,
) {
  const tokens = edgeTokenListResponseSchema.parse(
    await json(center, "/api/edge-tokens"),
  );
  assert.ok(
    tokens.tokens.some((token) => token.observerId === expected.observerId),
    "Edge credential must survive the compose restart",
  );
  const graph = topologyGraphSchema.parse(
    await json(center, "/api/topology?include=status"),
  );
  assert.ok(
    graph.nodes.some((node) => node.nodeId === expected.nodeId),
    "Observed node must survive the compose restart",
  );
  const record = caseRecordSchema.parse(
    await json(center, "/api/cases/compose-gate"),
  );
  assert.deepEqual(record.nodeIds, [expected.nodeId]);
  assert.equal(
    record.verdict,
    "Observation and knowledge data survive a compose restart",
  );
  assert.equal(record.entries.length, 1);
  assert.equal(record.entries[0]?.text, "Written before the compose restart");
}

async function saveEvidence(center: ComposeCenter, failure: unknown) {
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  const message =
    failure instanceof Error
      ? (failure.stack ?? failure.message)
      : String(failure);
  await writeFile(join(evidence, "failure.log"), redact(message) + "\n", {
    flag: "a",
  });
  for (const [name, args] of [
    ["ps.log", ["ps", "--all"]],
    ["logs.log", ["logs", "--no-color"]],
  ] as const) {
    try {
      const output = await compose(center, [...args], 60_000);
      await writeFile(join(evidence, name), redact(output));
    } catch (error) {
      await writeFile(
        join(evidence, name),
        redact(`Could not capture compose ${args[0]}: ${String(error)}\n`),
      );
    }
  }
}

/**
 * Deploys the production image through the root compose file, then verifies its HTTP surface,
 * restart persistence and teardown. The root image preparation task records the compose path.
 */
export async function verifyComposeDeployment(): Promise<void> {
  const { image, composeFile } = await productionBuild();
  const project = `enoki-gate-${randomUUID()}`;
  const token = secret(randomBytes(32).toString("base64url"));
  const port = await loopbackPort();
  await mkdir(local, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(local, "compose-"));
  const baseEnvironment = [
    `ENOKI_IMAGE=${image}`,
    `ENOKI_BIND=127.0.0.1:${port}`,
  ].join("\n");
  const envFile = join(directory, "center.env");
  const missingTokenFile = join(directory, "missing-token.env");
  await writeFile(envFile, `${baseEnvironment}\nENOKI_ADMIN_TOKEN=${token}\n`, {
    mode: 0o600,
  });
  await writeFile(missingTokenFile, `${baseEnvironment}\n`, { mode: 0o600 });
  const center: ComposeCenter = {
    project,
    composeFile,
    envFile,
    env: composeEnvironment(),
    url: new URL(`http://127.0.0.1:${port}`),
    token,
  };

  let failure: unknown;
  try {
    await verifyMissingToken(center, missingTokenFile);
    await compose(
      center,
      ["up", "-d", "--wait", "--wait-timeout", "90"],
      180_000,
    );
    const mapping = await compose(center, ["port", "center", "3000"]);
    assert.equal(mapping, `127.0.0.1:${port}`);
    await waitHealthy(center);
    const [container] = (await compose(center, ["ps", "-q", "center"])).split(
      "\n",
    );
    assert.ok(container, "Compose must expose the center container");
    const mounts = await command("docker", [
      "inspect",
      "-f",
      "{{range .Mounts}}{{.Type}}:{{.Name}}:{{.Destination}} {{end}}",
      container,
    ]);
    assert.ok(
      mounts.includes(`volume:${project}_enoki-data:/data`),
      `Expected the named data volume, got: ${mounts}`,
    );
    const processStatus = await command("docker", [
      "exec",
      container,
      "cat",
      "/proc/1/status",
    ]);
    assert.match(processStatus, /^Uid:\s+[1-9]\d*\s+[1-9]\d*\s+/mu);

    await verifyHttpSurface(center);
    const expected = await writeData(center);
    await compose(center, ["restart"], 120_000);
    await waitHealthy(center);
    await verifyPersistentData(center, expected);

    await compose(center, ["stop", "--timeout", "30"], 60_000);
    assert.equal(
      await command("docker", [
        "inspect",
        "-f",
        "{{.State.ExitCode}}",
        container,
      ]),
      "0",
      "SIGTERM must stop the center gracefully",
    );
    await compose(center, ["down", "--volumes", "--remove-orphans"], 120_000);
    assert.deepEqual(
      await projectResources(project),
      emptyProject,
      "Compose teardown must remove containers, networks and temporary volumes",
    );
  } catch (error) {
    failure = error;
    try {
      await saveEvidence(center, error);
    } catch (evidenceError) {
      process.stderr.write(
        `Could not save compose evidence: ${String(evidenceError)}\n`,
      );
    }
    try {
      await compose(center, ["down", "--volumes", "--remove-orphans"], 120_000);
    } catch (cleanupError) {
      process.stderr.write(
        `Could not clean the compose project: ${String(cleanupError)}\n`,
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  if (failure !== undefined) throw failure;
}

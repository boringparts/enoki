import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { packedCli } from "./production.ts";

type Center = { name: string; url: string };
type EdgeTokenInfo = { observerId: string; createdAt: number };
type MetricWindow = {
  segments: {
    granularity: string;
    points: { observedAt?: number; value?: number }[];
  }[];
};
const run = promisify(execFile);

async function docker(...args: string[]): Promise<string> {
  return (await run("docker", args, { timeout: 30_000 })).stdout.trim();
}

async function json<T>(
  center: Center,
  token: string,
  route: string,
): Promise<T> {
  const response = await fetch(new URL(route, center.url), {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200, `GET ${route}`);
  return (await response.json()) as T;
}

async function verifyDistribution(center: Center, token: string) {
  const image = await docker("inspect", "-f", "{{.Image}}", center.name);
  assert.equal(
    await docker(
      "image",
      "inspect",
      "-f",
      "{{json .Config.ExposedPorts}} {{json .Config.Volumes}}",
      image,
    ),
    '{"3000/tcp":{}} {"/data":{}}',
  );
  const [containerId, volume, health] = (
    await docker(
      "inspect",
      "-f",
      '{{.Id}} {{range .Mounts}}{{if eq .Destination "/data"}}{{.Type}}:{{.Name}}{{end}}{{end}} {{.State.Health.Status}}',
      center.name,
    )
  ).split(" ");
  assert.match(volume ?? "", /^volume:.+/u);
  assert.equal(health, "healthy");
  const status = await docker("exec", center.name, "cat", "/proc/1/status");
  assert.match(status, /^Uid:\s+[1-9]\d*\s+[1-9]\d*\s+/mu);
  assert.deepEqual(await json(center, token, "/api/health"), { ok: true });

  const fetchPage = (route: string) =>
    fetch(new URL(route, center.url), {
      headers: { Authorization: `Bearer ${token}`, Accept: "text/html" },
      signal: AbortSignal.timeout(10_000),
    });
  const page = await fetchPage("/nodes/n1?at=1");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /text\/html/u);
  const html = await page.text();
  assert.match(html, /<div id="app">/u);
  const script = /src="(\/assets\/[^"]+\.js)"/u.exec(html)?.[1];
  assert(script);
  const asset = await fetchPage(script);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type") ?? "", /javascript/u);
  await asset.body?.cancel();
  for (const route of ["/api/not-a-route", "/assets/missing.js"]) {
    const absent = await fetchPage(route);
    assert.equal(absent.status, 404);
    await absent.body?.cancel();
  }
  return { containerId, volume, image };
}

/** A fresh health connection must fail while the admitted request is still open. */
async function waitForClosedListener(url: string) {
  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    const health = request(new URL("/api/health", url), {
      agent: false,
      signal: AbortSignal.timeout(1500),
    });
    try {
      const response = once(health, "response");
      health.end();
      const [message] = (await response) as [IncomingMessage];
      message.resume();
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "ECONNREFUSED" || error.code === "ECONNRESET")
      )
        return;
      throw error;
    } finally {
      health.destroy();
    }
    await delay(50);
  }
  throw new Error("Center kept accepting new connections after SIGTERM");
}

async function drain(center: Center, token: string): Promise<EdgeTokenInfo> {
  const observerId = "drained-on-shutdown";
  const body = JSON.stringify({ observerId });
  const writing = request(new URL("/api/edge-tokens", center.url), {
    method: "POST",
    agent: false,
    signal: AbortSignal.timeout(30_000),
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
      Expect: "100-continue",
    },
  });
  const continued = once(writing, "continue");
  const response = once(writing, "response") as Promise<[IncomingMessage]>;
  void response.catch(() => {});
  try {
    writing.flushHeaders();
    await continued;
    await docker("kill", "--signal=SIGTERM", center.name);
    await waitForClosedListener(center.url);
    writing.end(body);
    const [message] = await response;
    assert.equal(message.statusCode, 201);
    const chunks: Buffer[] = [];
    for await (const chunk of message) chunks.push(chunk as Buffer);
    assert(message.complete, "Incomplete admitted write response");
    const created = JSON.parse(
      Buffer.concat(chunks).toString(),
    ) as EdgeTokenInfo & { edgeToken: string };
    assert.equal(created.observerId, observerId);
    assert(
      Number.isSafeInteger(created.createdAt) && created.edgeToken.length > 0,
    );
    assert.equal(await docker("wait", center.name), "0");
    return { observerId, createdAt: created.createdAt };
  } finally {
    writing.destroy();
  }
}

/** The scenario supplies a self-observed node and a healthy replacement on the same data volume. */
export async function verifyPersistence(
  center: Center,
  adminToken: string,
  nodeId: string,
  restart: () => Promise<Center>,
): Promise<void> {
  const original = await verifyDistribution(center, adminToken);
  const route = `/api/nodes/${encodeURIComponent(nodeId)}`;
  const at = Date.now();
  const node = await json<{ nodeId: string; claimAuthority: string }>(
    center,
    adminToken,
    `${route}?at=${at}`,
  );
  assert.equal(node.nodeId, nodeId);
  assert.equal(node.claimAuthority, "self");
  // Freeze both bounds before shutdown so a later sample cannot stand in for a lost point.
  const metric = `${route}/metrics/sys.uptime_seconds?from=${at - 3_600_000}&at=${at}`;
  const series = await json<MetricWindow>(center, adminToken, metric);
  assert(
    series.segments.some(
      (segment) =>
        segment.granularity === "raw" &&
        segment.points.some(
          (point) =>
            Number.isSafeInteger(point.observedAt) &&
            Number.isFinite(point.value),
        ),
    ),
    "Expected a real raw uptime sample before shutdown",
  );
  const { tokens } = await json<{ tokens: EdgeTokenInfo[] }>(
    center,
    adminToken,
    "/api/edge-tokens",
  );
  assert(
    tokens.length > 0,
    "Expected an installed edge credential before shutdown",
  );

  const directory = await mkdtemp(path.join(tmpdir(), "enoki-rule-workspace-"));
  try {
    await packedCli(center.url, adminToken, ["pull", directory]);
    const rulePath = "checks/container.ts";
    const source = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Container readiness", source: ${JSON.stringify(nodeId)}, ttlSeconds: 60,
  evaluate(ctx) { return ctx.up(); }
} satisfies CheckDefinition;
`;
    await mkdir(path.join(directory, "checks"), { recursive: true });
    await writeFile(path.join(directory, rulePath), source);
    await packedCli(center.url, adminToken, ["push", directory]);
    const saved = await drain(center, adminToken);
    const replacement = await restart();
    const current = await verifyDistribution(replacement, adminToken);
    assert.notEqual(original.containerId, current.containerId);
    assert.equal(current.volume, original.volume);
    assert.equal(current.image, original.image);
    const actual = await json<{ tokens: EdgeTokenInfo[] }>(
      replacement,
      adminToken,
      "/api/edge-tokens",
    );
    const byId = (a: EdgeTokenInfo, b: EdgeTokenInfo) =>
      a.observerId.localeCompare(b.observerId);
    assert.deepEqual(actual.tokens.sort(byId), [...tokens, saved].sort(byId));
    assert.equal(
      (
        await json<{ nodeId: string }>(
          replacement,
          adminToken,
          `${route}?at=${at}`,
        )
      ).nodeId,
      nodeId,
    );
    assert.deepEqual(await json(replacement, adminToken, metric), series);
    const recovered = path.join(directory, "recovered");
    await packedCli(replacement.url, adminToken, ["pull", recovered]);
    assert.equal(
      await readFile(path.join(recovered, rulePath), "utf8"),
      source,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

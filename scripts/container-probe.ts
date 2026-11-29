import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const [, phase, url] = process.argv;
const token = process.env.ENOKI_ADMIN_TOKEN;
assert(url && token);
const headers = { Authorization: `Bearer ${token}`, Connection: "close" };
const jsonHeaders = { ...headers, "Content-Type": "application/json" };

if (phase === "after") {
  const tokens = await fetch(new URL("/api/edge-tokens", url), { headers });
  assert.equal(tokens.status, 200);
  const listing = (await tokens.json()) as {
    tokens: { observerId: string }[];
  };
  assert.deepEqual(listing.tokens.map(({ observerId }) => observerId).sort(), [
    "already-written",
    "drained-on-shutdown",
  ]);
  const response = await fetch(new URL("/api/workspace/pull", url), {
    headers,
  });
  assert.equal(response.status, 200);
  const workspace = (await response.json()) as {
    files: Record<string, string>;
  };
  assert.match(
    workspace.files["checks/container.ts"] ?? "",
    /Container readiness/u,
  );
} else {
  assert.equal(phase, "before");
  assert.deepEqual(await (await fetch(new URL("/api/health", url))).json(), {
    ok: true,
  });
  const page = await fetch(new URL("/nodes/n1?at=1", url), {
    headers: { Accept: "text/html" },
  });
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /text\/html/u);
  const html = await page.text();
  assert.match(html, /<div id="app">/u);
  const script = /src="(\/assets\/[^"]+\.js)"/u.exec(html)?.[1];
  assert(script);
  const asset = await fetch(new URL(script, url));
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type") ?? "", /javascript/u);
  await asset.body?.cancel();
  for (const path of ["/api/not-a-route", "/assets/missing.js"]) {
    const absent: Response = await fetch(new URL(path, url), {
      headers: { ...headers, Accept: "text/html" },
    });
    assert.equal(absent.status, 404);
    await absent.body?.cancel();
  }

  const observerId = "already-written";
  const written = await fetch(new URL("/api/edge-tokens", url), {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ observerId }),
  });
  assert.equal(written.status, 201);
  const { edgeToken } = (await written.json()) as { edgeToken: string };
  const ingest = await fetch(new URL("/api/ingest", url), {
    method: "POST",
    headers: { ...jsonHeaders, Authorization: `Bearer ${edgeToken}` },
    body: JSON.stringify({
      observerId,
      envelopeId: "container-observation",
      collectorId: "test:container",
      collectorVersion: "1",
      observedAt: Date.now(),
      leaseMs: 60_000,
      output: {
        topology: { anchors: ["container:write"] },
        attributes: { "sys.name": "Production container" },
      },
    }),
  });
  assert.equal(ingest.status, 202);
  await ingest.body?.cancel();

  const pull = await fetch(new URL("/api/workspace/pull", url), { headers });
  assert.equal(pull.status, 200);
  const { state, files } = (await pull.json()) as {
    state: object;
    files: Record<string, string>;
  };
  files["checks/container.ts"] =
    `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Container readiness", source: "Production container", ttlSeconds: 60,
  evaluate(ctx) { return ctx.up(); }
} satisfies CheckDefinition;`;
  const push = await fetch(new URL("/api/workspace/push", url), {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ state, files }),
  });
  assert.equal(push.status, 200, await push.text());

  const body = JSON.stringify({ observerId: "drained-on-shutdown" });
  const inFlight = request(new URL("/api/edge-tokens", url), {
    method: "POST",
    headers: {
      ...jsonHeaders,
      Expect: "100-continue",
      "Content-Length": Buffer.byteLength(body),
    },
    signal: AbortSignal.timeout(25_000),
  });
  const continued = once(inFlight, "continue");
  const finished = once(inFlight, "response");
  void finished.catch(() => {});
  try {
    inFlight.flushHeaders();
    await continued;
    process.stdout.write("Request accepted\n");

    // New requests stop while the request admitted before SIGTERM can still write.
    const deadline = performance.now() + 15_000;
    while (true) {
      try {
        const health = await fetch(new URL("/api/health", url), {
          headers,
          signal: AbortSignal.timeout(500),
        });
        await health.body?.cancel();
      } catch {
        break;
      }
      assert(
        performance.now() < deadline,
        "Center kept accepting requests after SIGTERM",
      );
      await delay(50);
    }

    inFlight.end(body);
    const [saved] = await finished;
    assert.equal(saved.statusCode, 201);
    saved.resume();
    await once(saved, "end");
  } finally {
    inFlight.destroy();
    await finished.catch(() => {});
  }
}

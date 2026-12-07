import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createTestWorld } from "@enoki/api/testing";
import {
  checkEvaluationsResponseSchema,
  checkResultsCollectionSchema,
  diagnosticsSnapshotSchema,
  type ObservationEnvelope,
} from "@enoki/core";
import { createScenarioClient } from "@enoki/test-scenarios";

import { centerRequest } from "./center.ts";

function probeEnvelope(
  observerId: string,
  envelopeId: string,
  observedAt: number,
  ok: boolean,
  leaseMs = 60_000,
): ObservationEnvelope {
  return {
    observerId,
    collectorId: "builtin:system",
    collectorVersion: "1",
    envelopeId,
    observedAt,
    leaseMs,
    output: {
      topology: { anchors: [`wg:${observerId}`] },
      attributes: { "sys.hostname": observerId },
      metrics: [
        { key: "probe.ok", kind: "gauge", unit: "count", value: ok ? 1 : 0 },
      ],
    },
  };
}

async function startWebhookRecorder(t: import("node:test").TestContext) {
  const deliveries: Array<{ body: string; parsed: unknown }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    deliveries.push({ body, parsed: JSON.parse(body) });
    res.writeHead(204).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}/webhook`,
    deliveries,
  };
}

void it("commits L1 synchronously, catches up historical backfill asynchronously in slices, and suppresses stale notifications", async (t) => {
  const webhook = await startWebhookRecorder(t);
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken } = await client.issueEdgeToken("edge-catchup");

    const t0 = world.clock.now();
    // Initial live baseline establishes healthy check state synchronously.
    await client.ingest(
      edgeToken,
      probeEnvelope("edge-catchup", "e-0", t0, true),
    );

    const sinkPut = await request("/api/notification-sink", "PUT", {
      url: webhook.url,
    });
    assert.equal(sinkPut.status, 204);

    const pulled = await (await request("/api/workspace/pull")).json();
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "checks/probe-ok.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Probe ok",
  source: "edge-catchup",
  ttlSeconds: 120,
  debounce: 1,
  evaluate(ctx) {
    return ctx.self.metric("probe.ok") === 1 ? ctx.up("ok") : ctx.down("down");
  }
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    // Simulate a disconnection buffering 36 chronological samples that dip down and recover before reconnect.
    const startedAt = t0 + 10_000;
    const backfill: ObservationEnvelope[] = [];
    for (let index = 1; index <= 36; index++) {
      const observedAt = t0 + index * 10_000;
      const ok = index < 5 || index > 25;
      backfill.push(
        probeEnvelope("edge-catchup", `e-${index}`, observedAt, ok),
      );
    }
    const recoveredAt = t0 + 360_000;
    world.clock.advance(recoveredAt - world.clock.now());

    const ingestRes = await fetch(new URL("/api/ingest", world.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        envelopes: backfill,
        disconnectionRecord: {
          startedAt,
          recoveredAt,
          frozenSnapshot: {
            networkEvent: "wan_flap",
            bufferedCount: backfill.length,
          },
        },
      }),
    });
    assert.equal(ingestRes.status, 202);

    // L1 raw observations & disconnectionRecord are committed synchronously before catchup finishes.
    const nodesRes = await (await request("/api/nodes")).json();
    const edgeNode = nodesRes.nodes.find(
      (n: { title: string }) => n.title === "edge-catchup",
    );
    assert.ok(edgeNode);

    const metricAt200s = await request(
      `/api/nodes/${edgeNode.nodeId}/metrics/probe.ok/value?at=${t0 + 200_000}`,
    );
    assert.equal(metricAt200s.status, 200);
    assert.equal((await metricAt200s.json()).sample.value, 0);

    const timeline = await (await request("/api/timeline")).json();
    assert.equal(
      timeline.events.some(
        (event: { kind: string }) => event.kind === "disconnectionRecord",
      ),
      true,
    );

    const initialDiag = diagnosticsSnapshotSchema.parse(
      await (await request("/api/diagnostics")).json(),
    );
    const initialCatchup = initialDiag.entries.find(
      (entry) => entry.category === "catchup" && entry.key === "catchup",
    );
    assert.ok(initialCatchup, "Expected catchup telemetry entry after 202");

    await world.waitForCatchupIdle();

    const settledDiag = diagnosticsSnapshotSchema.parse(
      await (await request("/api/diagnostics")).json(),
    );
    const settledCatchup = settledDiag.entries.find(
      (entry) => entry.category === "catchup" && entry.key === "catchup",
    );
    assert.ok(settledCatchup);
    assert.ok(settledCatchup.stats.calls >= 2);
    assert.equal(settledCatchup.gauges.depth, 0);
    assert.equal(settledCatchup.gauges.bytes, 0);

    // Historical check evaluations were backfilled, while stale down->up webhook notifications were suppressed.
    const evals = checkEvaluationsResponseSchema.parse(
      await (
        await request(
          `/api/checks/probe-ok/evaluations?from=${t0}&at=${recoveredAt}&limit=100`,
        )
      ).json(),
    );
    assert.ok(
      evals.evaluations.some(
        (item) =>
          item.outcome.status === "evaluated" &&
          item.outcome.verdict.state === "down",
      ),
    );
    const checkResults = checkResultsCollectionSchema.parse(
      await (await request(`/api/check-results?at=${recoveredAt}`)).json(),
    );
    const result = checkResults.items[0];
    assert.ok(result?.status === "evaluated");
    assert.equal(result.verdict.state, "up");
    assert.equal(webhook.deliveries.length, 0);
  });
});

void it("emits a live frontier transition on catchup convergence when outage remains active at now, and evaluates single live envelopes synchronously", async (t) => {
  const webhook = await startWebhookRecorder(t);
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken } = await client.issueEdgeToken("edge-frontier");

    const t0 = world.clock.now();
    await client.ingest(
      edgeToken,
      probeEnvelope("edge-frontier", "f-0", t0, true),
    );

    await request("/api/notification-sink", "PUT", { url: webhook.url });
    const pulled = await (await request("/api/workspace/pull")).json();
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "checks/probe-ok.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Probe ok",
  source: "edge-frontier",
  ttlSeconds: 120,
  debounce: 1,
  evaluate(ctx) {
    return ctx.self.metric("probe.ok") === 1 ? ctx.up("ok") : ctx.down("down");
  }
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(push.status, 200);

    // Backfill whose latest sample at now is DOWN -> emits a single live alert notification on convergence.
    const t20 = t0 + 20_000;
    world.clock.advance(20_000);
    const batchRes = await fetch(new URL("/api/ingest", world.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        envelopes: [
          probeEnvelope("edge-frontier", "f-1", t0 + 10_000, true),
          probeEnvelope("edge-frontier", "f-2", t20, false),
        ],
      }),
    });
    assert.equal(batchRes.status, 202);
    await world.waitForCatchupIdle();
    await delay(30);
    assert.equal(webhook.deliveries.length, 1);

    // Single real-time recovery envelope refreshes synchronously before returning 202 (without waitForCatchupIdle).
    const t30 = t0 + 30_000;
    world.clock.advance(10_000);
    const singleRes = await fetch(new URL("/api/ingest", world.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(probeEnvelope("edge-frontier", "f-3", t30, true)),
    });
    assert.equal(singleRes.status, 202);
    const results = checkResultsCollectionSchema.parse(
      await (await request(`/api/check-results?at=${t30}`)).json(),
    );
    assert.ok(results.items[0]?.status === "evaluated");
    assert.equal(results.items[0].verdict.state, "up");
    await delay(30);
    assert.equal(webhook.deliveries.length, 2);
  });
});

void it("cancels pending catchup cleanly on graceful shutdown without database-closed errors", async () => {
  const internalErrors: string[] = [];
  const world = await createTestWorld({
    log(event) {
      if (event.event === "internal_error") {
        internalErrors.push(event.errorCode);
      }
    },
  });
  const client = createScenarioClient(world);
  const request = centerRequest(world);
  const { edgeToken } = await client.issueEdgeToken("edge-shutdown");
  const t0 = world.clock.now();
  await client.ingest(
    edgeToken,
    probeEnvelope("edge-shutdown", "s-init", t0, true),
  );
  const pulled = await (await request("/api/workspace/pull")).json();
  const push = await request("/api/workspace/push", "POST", {
    state: pulled.state,
    files: {
      ...pulled.files,
      "checks/probe-ok.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Probe ok",
  source: "edge-shutdown",
  ttlSeconds: 120,
  debounce: 1,
  evaluate(ctx) {
    return ctx.self.metric("probe.ok") === 1 ? ctx.up("ok") : ctx.down("down");
  }
} satisfies CheckDefinition;`,
    },
  });
  assert.equal(push.status, 200);
  const batch: ObservationEnvelope[] = [];
  for (let i = 1; i <= 64; i++) {
    batch.push(
      probeEnvelope("edge-shutdown", `s-${i}`, t0 + i * 1_000, i % 2 === 0),
    );
  }
  world.clock.advance(64_000);
  const res = await fetch(new URL("/api/ingest", world.url), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${edgeToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ envelopes: batch }),
  });
  assert.equal(res.status, 202);
  // Immediately close without awaiting waitForCatchupIdle().
  await world.close();
  assert.deepEqual(internalErrors, []);
});

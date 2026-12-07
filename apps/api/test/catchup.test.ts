import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createTestWorld } from "@enoki/api/testing";
import {
  diagnosticsSnapshotSchema,
  probeEvaluationsResponseSchema,
  probeResultsCollectionSchema,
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
      probeEnvelope("edge-catchup", "e-0", t0, true, 400_000),
    );

    const sinkPut = await request("/api/notification-sinks/ops-hook", "PUT", {
      kind: "webhook",
      url: webhook.url,
    });
    assert.equal(sinkPut.status, 200);

    const pulled = await (await request("/api/workspace/pull")).json();
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/probe-ok.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Probe ok",
  source: "edge-catchup",
  ttlSeconds: 120,
  evaluate(ctx) {
    return ctx.self.metric("probe.ok") === 1 ? ctx.up() : ctx.down({ value: "down" });
  }
} satisfies ProbeDefinition;`,
        "alerts/probe-ok.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Probe ok",
  debounce: 1,
  ttlSeconds: 120,
  evaluate(ctx) {
    if (ctx.self.title !== "edge-catchup") return ctx.notApplicable();
    return ctx.probe("probe-ok").state === "down" ? ctx.critical({ value: "down" }) : ctx.ok();
  }
} satisfies AlertDefinition;`,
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

    // Historical probe evaluations were backfilled, while stale critical->ok webhook notifications were suppressed.
    const evals = probeEvaluationsResponseSchema.parse(
      await (
        await request(
          `/api/probes/probe-ok/evaluations?from=${t0}&at=${recoveredAt}&limit=100`,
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
    const probeResults = probeResultsCollectionSchema.parse(
      await (await request(`/api/probe-results?at=${recoveredAt}`)).json(),
    );
    const result = probeResults.items[0];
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

    await request("/api/notification-sinks/ops-hook", "PUT", {
      kind: "webhook",
      url: webhook.url,
    });
    const pulled = await (await request("/api/workspace/pull")).json();
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/probe-ok.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Probe ok",
  source: "edge-frontier",
  ttlSeconds: 120,
  evaluate(ctx) {
    return ctx.self.metric("probe.ok") === 1 ? ctx.up() : ctx.down({ value: "down" });
  }
} satisfies ProbeDefinition;`,
        "alerts/probe-ok.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Probe ok",
  debounce: 1,
  ttlSeconds: 120,
  evaluate(ctx) {
    if (ctx.self.title !== "edge-frontier") return ctx.notApplicable();
    return ctx.probe("probe-ok").state === "down" ? ctx.critical({ value: "down" }) : ctx.ok();
  }
} satisfies AlertDefinition;`,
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
    const results = probeResultsCollectionSchema.parse(
      await (await request(`/api/probe-results?at=${t30}`)).json(),
    );
    assert.ok(results.items[0]?.status === "evaluated");
    assert.equal(results.items[0].verdict.state, "up");
    await delay(50);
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
      "probes/probe-ok.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Probe ok",
  source: "edge-shutdown",
  ttlSeconds: 120,
  evaluate(ctx) {
    return ctx.self.metric("probe.ok") === 1 ? ctx.up() : ctx.down({ value: "down" });
  }
} satisfies ProbeDefinition;`,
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

void it("treats distinct-collector active micro-batches as live ticks and deduplicates debounce per rule", async (t) => {
  const webhook = await startWebhookRecorder(t);
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken } = await client.issueEdgeToken("micro-edge");

    const sysCollector = (
      id: string,
      observedAt: number,
      temp: number,
    ): ObservationEnvelope => ({
      observerId: "micro-edge",
      collectorId: "builtin:system",
      collectorVersion: "1",
      envelopeId: id,
      observedAt,
      leaseMs: 30_000,
      output: {
        topology: { anchors: ["wg:micro-edge"] },
        attributes: { "sys.hostname": "micro-edge" },
        metrics: [
          { key: "cpu.temp", kind: "gauge", unit: "celsius", value: temp },
        ],
      },
    });
    const netCollector = (
      id: string,
      observedAt: number,
      rtt: number,
    ): ObservationEnvelope => ({
      observerId: "micro-edge",
      collectorId: "builtin:network",
      collectorVersion: "1",
      envelopeId: id,
      observedAt,
      leaseMs: 30_000,
      output: {
        attributes: { "net.link": "up" },
        metrics: [{ key: "net.rtt", kind: "gauge", unit: "ms", value: rtt }],
      },
    });
    const overlayCollector = (
      id: string,
      observedAt: number,
      status: string,
    ): ObservationEnvelope => ({
      observerId: "micro-edge",
      collectorId: "custom:overlay",
      collectorVersion: "1",
      envelopeId: id,
      observedAt,
      leaseMs: 30_000,
      output: {
        attributes: { "overlay.status": status },
      },
    });
    const postBatch = async (envelopes: ObservationEnvelope[]) => {
      const res = await fetch(new URL("/api/ingest", world.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${edgeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ envelopes }),
      });
      assert.equal(res.status, 202);
    };

    const t0 = world.clock.now();
    await postBatch([
      sysCollector("init-sys", t0, 45),
      netCollector("init-net", t0, 10),
      overlayCollector("init-ov", t0, "ok"),
    ]);

    await request("/api/notification-sinks/ops-hook", "PUT", {
      kind: "webhook",
      url: webhook.url,
    });
    const pulled = await (await request("/api/workspace/pull")).json();
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        // Counterexample A: debounce: 2 rule reading sys + net, triggered by 50ms micro-batches (observedAt = now - 60ms).
        "alerts/micro-debounce2.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Micro debounce 2",
  ttlSeconds: 60,
  debounce: 2,
  evaluate(ctx) {
    if (ctx.self.title !== "micro-edge") return ctx.notApplicable();
    const temp = ctx.self.metric("cpu.temp");
    const link = ctx.self.attr("net.link");
    return link === "up" && temp < 80 ? ctx.ok() : ctx.critical({ value: temp });
  }
} satisfies AlertDefinition;`,
        // Counterexample B: debounce: 3 rule touching all 3 distinct collectors in the same micro-batch.
        "alerts/micro-debounce3.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Micro debounce 3",
  ttlSeconds: 60,
  debounce: 3,
  evaluate(ctx) {
    if (ctx.self.title !== "micro-edge") return ctx.notApplicable();
    const temp = ctx.self.metric("cpu.temp");
    const rtt = ctx.self.metric("net.rtt");
    const status = ctx.self.attr("overlay.status");
    return temp < 80 && rtt < 100 && status === "ok"
      ? ctx.ok()
      : ctx.critical({ value: temp });
  }
} satisfies AlertDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    const transitions = async () =>
      (await (await request("/api/timeline")).json()).events.filter(
        (e: { kind: string; alertId?: string }) =>
          e.kind === "transitionEvent" && typeof e.alertId === "string",
      );

    // Tick 1: micro-batch observed 60ms before now with all collector leases active.
    // Both checks advance debounce by strictly 1 (0 -> 1), NO async catchup queued, NO transitions.
    world.clock.advance(10_000);
    const t1 = world.clock.now();
    await postBatch([
      sysCollector("t1-sys", t1 - 60, 95),
      netCollector("t1-net", t1 - 60, 250),
      overlayCollector("t1-ov", t1 - 60, "slow"),
    ]);
    await delay(30);
    assert.equal((await transitions()).length, 0);
    assert.equal(webhook.deliveries.length, 0);
    const diagAfterTick1 = diagnosticsSnapshotSchema.parse(
      await (await request("/api/diagnostics")).json(),
    );
    assert.equal(
      diagAfterTick1.entries.some((e) => e.category === "catchup"),
      false,
    );

    // Tick 2: second micro-batch synchronously triggers micro-debounce2 (debounce: 2),
    // while micro-debounce3 is at pendingCount=2 (< 3) and must NOT transition yet!
    world.clock.advance(10_000);
    const t2 = world.clock.now();
    await postBatch([
      sysCollector("t2-sys", t2 - 60, 96),
      netCollector("t2-net", t2 - 60, 260),
      overlayCollector("t2-ov", t2 - 60, "slow"),
    ]);
    await delay(30);
    const transitionsAfterTick2 = await transitions();
    assert.equal(transitionsAfterTick2.length, 1);
    assert.equal(transitionsAfterTick2[0].alertId, "micro-debounce2");
    assert.equal(webhook.deliveries.length, 1);

    // Tick 3: third micro-batch confirms micro-debounce3 cleanly on tick 3.
    world.clock.advance(10_000);
    const t3 = world.clock.now();
    await postBatch([
      sysCollector("t3-sys", t3, 97),
      netCollector("t3-net", t3, 270),
      overlayCollector("t3-ov", t3, "slow"),
    ]);
    await delay(30);
    assert.equal((await transitions()).length, 2);
    assert.equal(webhook.deliveries.length, 2);
  });
});

void it("does not advance live state or flush notifications on intermediate historical backfill chunks before the final recovery chunk", async (t) => {
  const webhook = await startWebhookRecorder(t);
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken } = await client.issueEdgeToken("chunked-edge");

    const t0 = world.clock.now();
    await client.ingest(
      edgeToken,
      probeEnvelope("chunked-edge", "c-0", t0, true, 30_000),
    );

    await request("/api/notification-sinks/ops-hook", "PUT", {
      kind: "webhook",
      url: webhook.url,
    });
    const pulled = await (await request("/api/workspace/pull")).json();
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/wan-ok.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "WAN ok",
  source: "chunked-edge",
  ttlSeconds: 600,
  evaluate(ctx) {
    return ctx.self.metric("probe.ok") === 1 ? ctx.up() : ctx.down({ value: "down" });
  }
} satisfies ProbeDefinition;`,
        "alerts/wan-ok.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "WAN ok",
  ttlSeconds: 600,
  debounce: 1,
  evaluate(ctx) {
    if (ctx.self.title !== "chunked-edge") return ctx.notApplicable();
    return ctx.probe("wan-ok").state === "down" ? ctx.critical({ value: "down" }) : ctx.ok();
  }
} satisfies AlertDefinition;`,
        "notifications.ts": `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (ctx.event.alertId === "wan-ok") return { sinks: ["ops-hook"] };
    return ctx.suppress("ignore-builtin");
  }
} satisfies NotificationPolicyDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    // Advance 5 minutes while edge was disconnected and buffered down + recovery across two chunks.
    const tNow = t0 + 300_000;
    world.clock.advance(300_000);

    // Chunk 1: intermediate expired historical chunk (observedAt + 30s <= tNow, NO disconnectionRecord).
    const chunk1: ObservationEnvelope[] = [];
    for (let i = 1; i <= 10; i++) {
      chunk1.push(
        probeEnvelope("chunked-edge", `c-${i}`, t0 + i * 10_000, false, 30_000),
      );
    }
    const res1 = await fetch(new URL("/api/ingest", world.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ envelopes: chunk1 }),
    });
    assert.equal(res1.status, 202);
    await world.waitForCatchupIdle();
    await delay(30);

    const transitions = async () =>
      (await (await request("/api/timeline")).json()).events.filter(
        (e: { kind: string; alertId?: string }) =>
          e.kind === "transitionEvent" && e.alertId === "wan-ok",
      );

    // Intermediate historical chunk wrote historical evaluations, WITHOUT flushing notifications!
    const evalsAfterChunk1 = probeEvaluationsResponseSchema.parse(
      await (
        await request(
          `/api/probes/wan-ok/evaluations?from=${t0}&at=${tNow}&limit=100`,
        )
      ).json(),
    );
    assert.ok(
      evalsAfterChunk1.evaluations.some(
        (item) =>
          item.outcome.status === "evaluated" &&
          item.outcome.verdict.state === "down",
      ),
    );
    assert.equal(webhook.deliveries.length, 0);

    // Chunk 2: final recovery chunk reaching tNow with disconnectionRecord.
    const chunk2: ObservationEnvelope[] = [
      probeEnvelope("chunked-edge", "c-11", tNow - 20_000, true, 30_000),
      probeEnvelope("chunked-edge", "c-12", tNow, true, 30_000),
    ];
    const res2 = await fetch(new URL("/api/ingest", world.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        envelopes: chunk2,
        disconnectionRecord: {
          startedAt: t0 + 10_000,
          recoveredAt: tNow,
          frozenSnapshot: { networkEvent: "chunked_gap", chunks: 2 },
        },
      }),
    });
    assert.equal(res2.status, 202);
    await world.waitForCatchupIdle();
    await delay(30);

    const results = probeResultsCollectionSchema.parse(
      await (await request(`/api/probe-results?at=${tNow}`)).json(),
    );
    assert.ok(results.items[0]?.status === "evaluated");
    assert.equal(results.items[0].verdict.state, "up");
    const activeAlertsAfter = await (
      await request(`/api/alerts?at=${tNow}`)
    ).json();
    assert.equal(
      activeAlertsAfter.alerts.some(
        (a: { alertId: string }) => a.alertId === "wan-ok",
      ),
      false,
    );
    assert.ok((await transitions()).length >= 2);
    assert.equal(webhook.deliveries.length, 0);
  });
});

import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createTestWorld } from "@enoki/api/testing";
import {
  activeAlertsResponseSchema,
  diagnosticsSnapshotSchema,
  notificationWebhookPayloadSchema,
  probeEvaluationsResponseSchema,
  probeResultsCollectionSchema,
  timelineSurfaceSchema,
  workspacePullSchema,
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
  extras?: {
    readonly load?: number;
    readonly attributes?: Record<string, string | null>;
  },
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
      attributes: { "sys.hostname": observerId, ...extras?.attributes },
      metrics: [
        { key: "probe.ok", kind: "gauge", unit: "count", value: ok ? 1 : 0 },
        ...(extras?.load === undefined
          ? []
          : [
              {
                key: "sys.load",
                kind: "gauge" as const,
                unit: "count" as const,
                value: extras.load,
              },
            ]),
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

void it("isolates concurrent live heartbeats from offline backfill timestamps, pending frontier convergence, and historical builtin anomalies", async (t) => {
  const webhook = await startWebhookRecorder(t);
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken: liveToken } = await client.issueEdgeToken("live-node");
    const { edgeToken: backfillToken } =
      await client.issueEdgeToken("backfill-node");

    const t0 = world.clock.now();
    await client.ingest(
      liveToken,
      probeEnvelope("live-node", "ln-0", t0, true, 40_000, { load: 10 }),
    );
    await client.ingest(
      backfillToken,
      probeEnvelope("backfill-node", "bn-0", t0, true, 40_000, { load: 10 }),
    );

    const nodesRes = await (await request("/api/nodes")).json();
    const backfillNodeId = (
      nodesRes.nodes as Array<{ nodeId: string; title: string }>
    ).find((n) => n.title === "backfill-node")?.nodeId;
    assert.ok(backfillNodeId);

    const sinkRes = await request("/api/notification-sinks/ops-hook", "PUT", {
      kind: "webhook",
      url: webhook.url,
    });
    assert.equal(sinkRes.status, 200);

    const pulled = await (await request("/api/workspace/pull")).json();
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/node-b-wan.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Node B WAN",
  source: "backfill-node",
  ttlSeconds: 600,
  evaluate(ctx) {
    return ctx.self.metric("probe.ok") === 1 ? ctx.up() : ctx.down({ value: "down" });
  }
} satisfies ProbeDefinition;`,
        "alerts/node-b-load.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Node B Load",
  ttlSeconds: 600,
  debounce: 1,
  evaluate(ctx) {
    const load = ctx.self.metric("sys.load");
    if (load === undefined) return ctx.notApplicable();
    return load >= 80 ? ctx.critical({ value: load }) : ctx.ok();
  }
} satisfies AlertDefinition;`,
        "alerts/global-node-b-wan.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  subject: "backfill-node",
  title: "Global Node B WAN",
  ttlSeconds: 600,
  debounce: 1,
  evaluate(ctx) {
    const probe = ctx.probe("node-b-wan");
    if (probe.status !== "evaluated") return ctx.unknown();
    return probe.state === "down" ? ctx.critical({ value: "down" }) : ctx.ok();
  }
} satisfies AlertDefinition;`,
        "notifications.ts": `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (
      ctx.event.alertId === "node-b-load" ||
      ctx.event.alertId === "global-node-b-wan" ||
      ctx.event.alertId === "builtin:collector-error"
    ) {
      return { sinks: ["ops-hook"] };
    }
    return ctx.suppress("ignore-other");
  }
} satisfies NotificationPolicyDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    const postCatchupBatch = async (
      token: string,
      payload: {
        envelopes: readonly ObservationEnvelope[];
        disconnectionRecord?: {
          startedAt: number;
          recoveredAt: number;
          frozenSnapshot: Record<string, unknown>;
        };
      },
    ) => {
      const response = await fetch(new URL("/api/ingest", world.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      assert.equal(response.status, 202);
      await world.waitForCatchupIdle();
      await delay(20);
    };

    const readTransitions = async (from = t0) =>
      timelineSurfaceSchema
        .parse(
          await (
            await request(
              `/api/timeline?kind=transitionEvent&from=${from}&limit=200`,
            )
          ).json(),
        )
        .events.flatMap((ev) => (ev.kind === "transitionEvent" ? [ev] : []));

    // 1. Live node sends heartbeats while backfill-node is disconnected (t0+60s).
    world.clock.advance(60_000);
    await client.ingest(
      liveToken,
      probeEnvelope("live-node", "ln-1", t0 + 60_000, true, 30_000, {
        load: 10,
      }),
    );

    // 2. Backfill chunk 1 (t0+10s..t0+30s, !reachesLiveFrontier): outage + collector error.
    world.clock.advance(1_000);
    await postCatchupBatch(backfillToken, {
      envelopes: [
        probeEnvelope("backfill-node", "bn-1", t0 + 10_000, false, 10_000, {
          load: 95,
          attributes: { "edge.collector.network.last_error": "dial timeout" },
        }),
        probeEnvelope("backfill-node", "bn-2", t0 + 20_000, false, 10_000, {
          load: 95,
          attributes: { "edge.collector.network.last_error": "dial timeout" },
        }),
        probeEnvelope("backfill-node", "bn-3", t0 + 30_000, false, 10_000, {
          load: 95,
          attributes: { "edge.collector.network.last_error": "dial timeout" },
        }),
      ],
    });
    assert.equal(webhook.deliveries.length, 0);

    // 3. Online node sends live heartbeat RIGHT BETWEEN backfill-node's chunk 1 and chunk 2!
    world.clock.advance(1_000);
    await client.ingest(
      liveToken,
      probeEnvelope("live-node", "ln-2", t0 + 62_000, true, 30_000, {
        load: 10,
      }),
    );
    await delay(20);
    assert.equal(
      webhook.deliveries.length,
      0,
      "Live node heartbeat must not flush pending catchup notifications for another node",
    );

    // 4. Backfill chunk 2 (t0+40s..t0+50s, recovered + disconnectionRecord -> reachesLiveFrontier).
    world.clock.advance(1_000);
    await postCatchupBatch(backfillToken, {
      envelopes: [
        probeEnvelope("backfill-node", "bn-4", t0 + 40_000, true, 25_000, {
          load: 10,
          attributes: { "edge.collector.network.last_error": null },
        }),
        probeEnvelope("backfill-node", "bn-5", t0 + 50_000, true, 25_000, {
          load: 10,
          attributes: { "edge.collector.network.last_error": null },
        }),
      ],
      disconnectionRecord: {
        startedAt: t0 + 10_000,
        recoveredAt: t0 + 63_000,
        frozenSnapshot: { phase: "recovered" },
      },
    });

    assert.equal(
      webhook.deliveries.length,
      0,
      "Recovered historical backfill must emit zero stale open or orphan recover webhooks",
    );
    const recoveredTimeline = await readTransitions(t0 + 1);
    for (const [alertId, openState] of [
      ["node-b-load", "critical"],
      ["global-node-b-wan", "critical"],
      ["builtin:collector-error", "warning"],
    ] as const) {
      assert.ok(
        recoveredTimeline.some(
          (e) =>
            e.kind === "transitionEvent" &&
            e.alertId === alertId &&
            e.observedAt === t0 + 10_000 &&
            e.toState === openState &&
            (alertId === "global-node-b-wan" ||
              e.subjectNodeId === backfillNodeId),
        ),
        `Expected historical open transition for ${alertId} at t0+10s`,
      );
      assert.ok(
        recoveredTimeline.some(
          (e) =>
            e.kind === "transitionEvent" &&
            e.alertId === alertId &&
            e.observedAt === t0 + 40_000 &&
            e.fromState === openState &&
            e.toState === "ok" &&
            (alertId === "global-node-b-wan" ||
              e.subjectNodeId === backfillNodeId),
        ),
        `Expected historical recovery transition for ${alertId} at t0+40s`,
      );
    }

    // 5. Ongoing outage through chunk 2 up to `now`: must emit ONE live open notification each at convergence.
    const t2 = t0 + 120_000;
    world.clock.advance(t2 - world.clock.now());
    await client.ingest(
      liveToken,
      probeEnvelope("live-node", "ln-3", t2, true, 60_000, { load: 10 }),
    );
    await postCatchupBatch(backfillToken, {
      envelopes: [
        probeEnvelope("backfill-node", "bn-6", t0 + 70_000, false, 10_000, {
          load: 96,
          attributes: { "edge.collector.network.last_error": "socket lost" },
        }),
        probeEnvelope("backfill-node", "bn-7", t0 + 80_000, false, 10_000, {
          load: 96,
          attributes: { "edge.collector.network.last_error": "socket lost" },
        }),
      ],
    });
    assert.equal(webhook.deliveries.length, 0);

    // Intervening live heartbeat between chunk 1 and live-reaching chunk 2:
    await client.ingest(
      liveToken,
      probeEnvelope("live-node", "ln-4", t2 + 1_000, true, 60_000, {
        load: 10,
      }),
    );
    await delay(20);
    assert.equal(webhook.deliveries.length, 0);

    const tEnd = world.clock.advance(1_000);
    await postCatchupBatch(backfillToken, {
      envelopes: [
        probeEnvelope("backfill-node", "bn-8", t0 + 95_000, false, 10_000, {
          load: 96,
          attributes: { "edge.collector.network.last_error": "socket lost" },
        }),
        probeEnvelope("backfill-node", "bn-9", tEnd, false, 30_000, {
          load: 96,
          attributes: { "edge.collector.network.last_error": "socket lost" },
        }),
      ],
      disconnectionRecord: {
        startedAt: t0 + 70_000,
        recoveredAt: tEnd,
        frozenSnapshot: { phase: "ongoing" },
      },
    });

    await t.waitFor(() => {
      const deliveredAlerts = webhook.deliveries.map((d) => {
        const payload = notificationWebhookPayloadSchema.parse(d.parsed);
        return `${payload.action}:${payload.alertId}:${payload.toState}`;
      });
      assert.deepEqual(deliveredAlerts.sort(), [
        "open:builtin:collector-error:warning",
        "open:global-node-b-wan:critical",
        "open:node-b-load:critical",
      ]);
    });
  });
});

void it("rewinds and converges cross-node/global alerts and pure-probe rules behind concurrent live heartbeats without duplicating existing transitions", async (t) => {
  const webhook = await startWebhookRecorder(t);
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken: tokenA } = await client.issueEdgeToken("node-a");
    const { edgeToken: tokenB } = await client.issueEdgeToken("node-b");

    const t0 = world.clock.now();
    await client.ingest(
      tokenA,
      probeEnvelope("node-a", "a-0", t0, true, 120_000, { load: 10 }),
    );
    await client.ingest(
      tokenB,
      probeEnvelope("node-b", "b-0", t0, true, 60_000, { load: 10 }),
    );

    const sinkRes = await request("/api/notification-sinks/ops-hook", "PUT", {
      kind: "webhook",
      url: webhook.url,
    });
    assert.equal(sinkRes.status, 200);

    const pulled = await (await request("/api/workspace/pull")).json();
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/wan-b.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "WAN B",
  source: "node-b",
  ttlSeconds: 600,
  evaluate(ctx) {
    return ctx.self.metric("probe.ok") === 1 ? ctx.up() : ctx.down({ value: "down" });
  }
} satisfies ProbeDefinition;`,
        "alerts/fleet-cpu.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "Fleet Load",
  ttlSeconds: 600,
  debounce: 1,
  evaluate(ctx) {
    const hot = ctx.nodes().find((n) => (n.metric("sys.load") ?? 0) >= 90);
    if (hot !== undefined) {
      return ctx.critical({ value: hot.metric("sys.load") ?? 90 });
    }
    return ctx.ok();
  }
} satisfies AlertDefinition;`,
        "alerts/a-watches-b.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "A Watches B",
  ttlSeconds: 600,
  debounce: 1,
  evaluate(ctx) {
    if (ctx.self.title !== "node-a") return ctx.notApplicable();
    const loadB = ctx.node("node-b").metric("sys.load");
    if (loadB === undefined) return ctx.unknown();
    return loadB >= 90 ? ctx.critical({ value: loadB }) : ctx.ok();
  }
} satisfies AlertDefinition;`,
        "alerts/probe-fleet.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "Probe Fleet",
  ttlSeconds: 600,
  debounce: 1,
  evaluate(ctx) {
    const p = ctx.probe("wan-b");
    if (p.status !== "evaluated") return ctx.unknown();
    return p.state === "down" ? ctx.critical({ value: "down" }) : ctx.ok();
  }
} satisfies AlertDefinition;`,
        "notifications.ts": `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (
      ctx.event.alertId === "fleet-cpu" ||
      ctx.event.alertId === "a-watches-b" ||
      ctx.event.alertId === "probe-fleet"
    ) {
      return { sinks: ["ops-hook"] };
    }
    return ctx.suppress("ignore-other");
  }
} satisfies NotificationPolicyDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    const postCatchupBatch = async (
      token: string,
      payload: {
        envelopes: readonly ObservationEnvelope[];
        disconnectionRecord?: {
          startedAt: number;
          recoveredAt: number;
          frozenSnapshot: Record<string, unknown>;
        };
      },
    ) => {
      const response = await fetch(new URL("/api/ingest", world.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      assert.equal(response.status, 202);
      await world.waitForCatchupIdle();
      await delay(20);
    };

    const readTransitions = async (from = t0) =>
      timelineSurfaceSchema
        .parse(
          await (
            await request(
              `/api/timeline?kind=transitionEvent&from=${from}&limit=200`,
            )
          ).json(),
        )
        .events.flatMap((ev) => (ev.kind === "transitionEvent" ? [ev] : []));

    // 1. Live heartbeat on node-a at t0+60s (+ brief live spike at t0+45s..t0+55s) advances lastObservationAt.
    world.clock.advance(45_000);
    await client.ingest(
      tokenA,
      probeEnvelope("node-a", "a-1", t0 + 45_000, true, 60_000, { load: 95 }),
    );
    world.clock.advance(10_000);
    await client.ingest(
      tokenA,
      probeEnvelope("node-a", "a-2", t0 + 55_000, true, 60_000, { load: 10 }),
    );
    world.clock.advance(5_000);
    await client.ingest(
      tokenA,
      probeEnvelope("node-a", "a-3", t0 + 60_000, true, 60_000, { load: 10 }),
    );
    await delay(20);
    // Clear live open/recover deliveries from node-a's live spike before node-b backfills.
    webhook.deliveries.length = 0;

    // 2. node-b backfills recovered outage [t0+20s, t0+35s] wrapping before node-a's t0+45s/55s live transitions.
    world.clock.advance(5_000);
    await postCatchupBatch(tokenB, {
      envelopes: [
        probeEnvelope("node-b", "b-1", t0 + 20_000, false, 60_000, {
          load: 99,
        }),
        probeEnvelope("node-b", "b-2", t0 + 35_000, true, 60_000, { load: 12 }),
      ],
      disconnectionRecord: {
        startedAt: t0 + 20_000,
        recoveredAt: t0 + 65_000,
        frozenSnapshot: { phase: "recovered-overlap" },
      },
    });

    assert.equal(
      webhook.deliveries.length,
      0,
      "Recovered historical backfill behind online heartbeat must emit zero stale notifications",
    );
    assert.deepEqual(
      activeAlertsResponseSchema.parse(
        await (await request("/api/alerts")).json(),
      ).alerts,
      [],
    );

    const recoveredTransitions = await readTransitions(t0 + 1);
    const fleetAt45 = recoveredTransitions.filter(
      (ev) => ev.alertId === "fleet-cpu" && ev.observedAt === t0 + 45_000,
    );
    const fleetAt55 = recoveredTransitions.filter(
      (ev) => ev.alertId === "fleet-cpu" && ev.observedAt === t0 + 55_000,
    );
    assert.equal(
      fleetAt45.length,
      1,
      "Existing live transition at t0+45s must not be duplicated on rewind",
    );
    assert.equal(
      fleetAt55.length,
      1,
      "Existing live recovery at t0+55s must not be duplicated on rewind",
    );
    for (const id of ["fleet-cpu", "a-watches-b", "probe-fleet"]) {
      assert.ok(
        recoveredTransitions.some(
          (ev) =>
            ev.alertId === id &&
            ev.observedAt === t0 + 20_000 &&
            ev.toState === "critical",
        ),
        `Expected historical critical transition for ${id} at t0+20s`,
      );
      assert.ok(
        recoveredTransitions.some(
          (ev) =>
            ev.alertId === id &&
            ev.observedAt === t0 + 35_000 &&
            ev.toState === "ok",
        ),
        `Expected historical recovery transition for ${id} at t0+35s`,
      );
    }

    // 3. Ongoing backfill outage: node-a advances lastObservationAt to t0+120s; node-b backfills [t0+90s, t0+110s] + live frontier at now=t0+125s.
    world.clock.advance(55_000); // t0 + 120_000
    await client.ingest(
      tokenA,
      probeEnvelope("node-a", "a-4", t0 + 120_000, true, 60_000, { load: 10 }),
    );
    await delay(20);
    webhook.deliveries.length = 0;

    const nowStillCritical = world.clock.advance(5_000); // t0 + 125_000
    await postCatchupBatch(tokenB, {
      envelopes: [
        probeEnvelope("node-b", "b-3", t0 + 90_000, false, 60_000, {
          load: 99,
        }),
        probeEnvelope("node-b", "b-4", t0 + 110_000, false, 60_000, {
          load: 99,
        }),
      ],
      disconnectionRecord: {
        startedAt: t0 + 90_000,
        recoveredAt: nowStillCritical,
        frozenSnapshot: { phase: "still-critical" },
      },
    });

    const activeNow = activeAlertsResponseSchema.parse(
      await (await request("/api/alerts")).json(),
    ).alerts;
    const activeIds = activeNow.map((a) => `${a.alertId}:${a.severity}`).sort();
    assert.deepEqual(activeIds, [
      "a-watches-b:critical",
      "fleet-cpu:critical",
      "probe-fleet:critical",
    ]);

    const deliveredNow = webhook.deliveries
      .map((d) => {
        const payload = notificationWebhookPayloadSchema.parse(d.parsed);
        return `${payload.action}:${payload.alertId}:${payload.toState}`;
      })
      .sort();
    assert.deepEqual(deliveredNow, [
      "open:a-watches-b:critical",
      "open:fleet-cpu:critical",
      "open:probe-fleet:critical",
    ]);
  });
});

void it("evicts stalled mid-chunk catchup states after 60s and never leaks stale skipped instances into frontierOrigin", async (t) => {
  const webhook = await startWebhookRecorder(t);
  await (
    await createTestWorld({ leaseExpiryGraceMs: 0 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken: tokenA } = await client.issueEdgeToken("node-a");
    const { edgeToken: tokenB } = await client.issueEdgeToken("node-b");
    const { edgeToken: tokenC } = await client.issueEdgeToken("node-c");

    const t0 = world.clock.now();
    await client.ingest(
      tokenA,
      probeEnvelope("node-a", "a-0", t0, true, 300_000, {
        load: 10,
        attributes: { "sys.lifecycle": "alwaysOn" },
      }),
    );
    await client.ingest(
      tokenB,
      probeEnvelope("node-b", "b-0", t0, true, 30_000, {
        load: 10,
        attributes: { "sys.lifecycle": "alwaysOn" },
      }),
    );

    const sinkRes = await request("/api/notification-sinks/ops-hook", "PUT", {
      kind: "webhook",
      url: webhook.url,
    });
    assert.equal(sinkRes.status, 200);

    const pulled = await (await request("/api/workspace/pull")).json();
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "alerts/fleet-load.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "Fleet Load",
  ttlSeconds: 600,
  debounce: 1,
  evaluate(ctx) {
    const hot = ctx.nodes().find((n) => (n.metric("sys.load") ?? 0) >= 90);
    return hot !== undefined ? ctx.critical({ value: hot.metric("sys.load") ?? 90 }) : ctx.ok();
  }
} satisfies AlertDefinition;`,
        "notifications.ts": `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (
      ctx.event.alertId === "fleet-load" ||
      ctx.event.alertId === "builtin:node-offline"
    ) {
      return { sinks: ["ops-hook"] };
    }
    return ctx.suppress("ignore-other");
  }
} satisfies NotificationPolicyDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    // 1. Advance node-a live heartbeat so node-b's Chunk 1 topology timestamp is strictly older than node-a's.
    world.clock.advance(20_000);
    await client.ingest(
      tokenA,
      probeEnvelope("node-a", "a-1", t0 + 20_000, true, 300_000, {
        load: 10,
        attributes: { "sys.lifecycle": "alwaysOn" },
      }),
    );

    // 2. node-b sends Chunk 1 at t0+25s with historical t0+5s (no disconnectionRecord -> !reachesLiveFrontier) and stalls forever.
    world.clock.advance(5_000);
    const chunk1Res = await fetch(new URL("/api/ingest", world.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokenB}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        envelopes: [
          probeEnvelope("node-b", "b-1", t0 + 5_000, true, 10_000, {
            load: 10,
            attributes: { "sys.lifecycle": "alwaysOn" },
          }),
        ],
      }),
    });
    assert.equal(chunk1Res.status, 202);
    await world.waitForCatchupIdle();
    await delay(20);

    // 3. Stale skipped evaluation of builtin:topology-conflict on node-a during Chunk 1 must NOT block live conflict alerts on node-a!
    const tConflict = world.clock.advance(1_000); // t0 + 26_000
    await client.ingest(tokenC, {
      observerId: "node-c",
      collectorId: "builtin:system",
      collectorVersion: "1",
      envelopeId: "c-0",
      observedAt: tConflict,
      leaseMs: 300_000,
      output: {
        topology: { anchors: ["wg:node-a"] },
        attributes: { "sys.hostname": "node-c", "sys.lifecycle": "alwaysOn" },
      },
    });
    const conflictAlerts = activeAlertsResponseSchema.parse(
      await (await request("/api/alerts?node=node-a")).json(),
    ).alerts;
    assert.ok(
      conflictAlerts.some((a) => a.alertId === "builtin:topology-conflict"),
      "Online node-a builtin:topology-conflict must remain responsive while node-b is mid-chunk",
    );

    // 4. Online node-a sends high load; shared global fleet-load defers while Chunk 1 is still within 60s window.
    const tHot = world.clock.advance(1_000); // t0 + 27_000
    await client.ingest(
      tokenA,
      probeEnvelope("node-a", "a-hot", tHot, true, 300_000, { load: 95 }),
    );
    await delay(20);
    assert.equal(webhook.deliveries.length, 0);

    // 5. Advance +34s (now = t0+61s, only 36s since Chunk 1 <= 60s): still inside stalled grace timeout -> zero deliveries.
    world.clock.advance(34_000);
    await delay(20);
    assert.equal(webhook.deliveries.length, 0);

    // 6. Advance +26s (now = t0+87s, only 26s < sweepInterval since last sweep, BUT 62s > 60s since Chunk 1!):
    // Cooldown bypass evicts stalled node-b catchup state -> builtin:node-offline fires on node-b & fleet-load unblocks!
    world.clock.advance(26_000);
    await delay(20);
    const nodesAfter = (await (await request("/api/nodes")).json()) as {
      nodes: Array<{ nodeId: string; title: string }>;
    };
    const nodeBId = nodesAfter.nodes.find((n) => n.title === "node-b")?.nodeId;
    assert.ok(nodeBId);
    const activeAfterEviction = activeAlertsResponseSchema.parse(
      await (await request("/api/alerts")).json(),
    ).alerts;
    assert.ok(
      activeAfterEviction.some((a) => a.alertId === "fleet-load"),
      "Shared fleet-load must unblock once stalled catchup evicts after 60s",
    );
    assert.ok(
      activeAfterEviction.some(
        (a) =>
          a.alertId === "builtin:node-offline" && a.subjectNodeId === nodeBId,
      ),
      "node-b must exit skipNodeIds on >60s eviction so builtin:node-offline fires",
    );
    const deliveredAfterEviction = webhook.deliveries
      .map((d) => {
        const payload = notificationWebhookPayloadSchema.parse(d.parsed);
        return `${payload.action}:${payload.alertId}`;
      })
      .sort();
    assert.deepEqual(deliveredAfterEviction, [
      "open:builtin:node-offline",
      "open:fleet-load",
    ]);
  });
});

const deferredDebounceCases: readonly {
  label: string;
  batches: readonly (readonly [number, number])[];
  confirmedAt?: number;
  completes?: boolean;
  historicalConfirmation?: number;
  batchesAfterTimeout?: number;
}[] = [
  {
    label: "counts consecutive batches on timeout",
    batches: [
      [27_000, 95],
      [28_000, 95],
    ],
    confirmedAt: 28_000,
  },
  {
    label: "counts consecutive batches when catchup reaches the live frontier",
    batches: [
      [27_000, 95],
      [28_000, 95],
    ],
    confirmedAt: 28_000,
    completes: true,
  },
  {
    label: "resets the streak when a recovery separates abnormal batches",
    batches: [
      [27_000, 95],
      [28_000, 10],
      [29_000, 95],
    ],
  },
  {
    label: "counts observations at the same millisecond once",
    batches: [
      [27_000, 95],
      [27_000, 95],
    ],
  },
  {
    label: "preserves the incident already confirmed by replay on completion",
    batches: [
      [27_000, 95],
      [28_000, 95],
    ],
    confirmedAt: 6_000,
    completes: true,
    historicalConfirmation: 6_000,
  },
  {
    label: "preserves the incident already confirmed by replay on timeout",
    batches: [
      [27_000, 95],
      [28_000, 95],
    ],
    confirmedAt: 6_000,
    historicalConfirmation: 6_000,
  },
  {
    label: "opens a new incident after a confirmed recovery during replay",
    batches: [
      [31_000, 10],
      [32_000, 10],
      [33_000, 95],
      [34_000, 95],
    ],
    confirmedAt: 34_000,
    historicalConfirmation: 6_000,
  },
  {
    label: "drops the incident start when a staged opening becomes unknown",
    batches: [
      [27_000, 95],
      [28_000, 95],
      [29_000, 7],
      [30_000, 7],
    ],
    batchesAfterTimeout: 2,
  },
];
for (const {
  label,
  batches,
  confirmedAt,
  completes,
  historicalConfirmation,
  batchesAfterTimeout = 1,
} of deferredDebounceCases) {
  void it(`defers a live alert during catchup and ${label}`, async (t) => {
    const webhook = await startWebhookRecorder(t);
    await (
      await createTestWorld({ leaseExpiryGraceMs: 0 })
    ).run(async (world) => {
      const client = createScenarioClient(world);
      const request = centerRequest(world);
      const { edgeToken: tokenA } = await client.issueEdgeToken("node-a");
      const { edgeToken: tokenB } = await client.issueEdgeToken("node-b");
      const t0 = world.clock.now();
      const transitions = async () => {
        const timeline = timelineSurfaceSchema.parse(
          await (await request("/api/timeline?alert=fleet-load")).json(),
        );
        return timeline.events.flatMap((event) =>
          event.kind === "transitionEvent"
            ? [[event.toState, event.observedAt, event.activeSince]]
            : [],
        );
      };
      await client.ingest(
        tokenA,
        probeEnvelope("node-a", "a-0", t0, true, 300_000, { load: 10 }),
      );
      await client.ingest(
        tokenB,
        probeEnvelope("node-b", "b-0", t0, true, 30_000, { load: 10 }),
      );
      const sink = await request("/api/notification-sinks/ops-hook", "PUT", {
        kind: "webhook",
        url: webhook.url,
      });
      assert.equal(sink.status, 200);
      const pulled = workspacePullSchema.parse(
        await (await request("/api/workspace/pull")).json(),
      );
      const pushed = await request("/api/workspace/push", "POST", {
        state: pulled.state,
        files: {
          ...pulled.files,
          "alerts/fleet-load.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "Fleet Load",
  ttlSeconds: 600,
  debounce: 2,
  evaluate(ctx) {
    if (ctx.node("node-a").metric("sys.load") === 7) return ctx.unknown();
    let hot = false;
    for (const n of ctx.nodes()) {
      if (n.isFresh("sys.load") && n.metric("sys.load") >= 90) hot = true;
    }
    return hot ? ctx.critical() : ctx.ok();
  }
} satisfies AlertDefinition;`,
          "notifications.ts": `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (ctx.event.alertId === "fleet-load") return { sinks: ["ops-hook"] };
    return ctx.suppress("Unrelated alert");
  }
} satisfies NotificationPolicyDefinition;`,
        },
      });
      assert.equal(pushed.status, 200, await pushed.clone().text());

      world.clock.advance(20_000);
      await client.ingest(
        tokenA,
        probeEnvelope("node-a", "a-1", t0 + 20_000, true, 300_000, {
          load: 10,
        }),
      );
      world.clock.advance(5_000);
      const history =
        historicalConfirmation === undefined
          ? [5_000]
          : [5_000, historicalConfirmation];
      for (const at of history) {
        await client.ingest(
          tokenB,
          probeEnvelope("node-b", `history-${at}`, t0 + at, true, 10_000, {
            load: historicalConfirmation === undefined ? 10 : 95,
          }),
        );
      }
      await world.waitForCatchupIdle();

      for (const [index, [at, load]] of batches.entries()) {
        world.clock.advance(t0 + at - world.clock.now());
        await client.ingest(
          tokenA,
          probeEnvelope("node-a", `live-${index}`, t0 + at, true, 300_000, {
            load,
          }),
        );
      }
      await delay(20);
      assert.equal(webhook.deliveries.length, 0);
      assert.deepEqual(
        await transitions(),
        historicalConfirmation === undefined
          ? []
          : [
              [
                "critical",
                t0 + historicalConfirmation,
                t0 + historicalConfirmation,
              ],
            ],
      );

      if (completes) {
        const now = world.clock.advance(t0 + 40_000 - world.clock.now());
        const tail = await fetch(new URL("/api/ingest", world.url), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tokenB}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            envelopes: [],
            disconnectionRecord: {
              startedAt: t0 + 5_000,
              recoveredAt: now,
              frozenSnapshot: {},
            },
          }),
        });
        assert.equal(tail.status, 202);
        await world.waitForCatchupIdle();
      } else {
        world.clock.advance(t0 + 87_000 - world.clock.now());
      }

      const expectedAt =
        t0 + (confirmedAt ?? 87_000 + batchesAfterTimeout * 1_000);
      if (confirmedAt === undefined) {
        for (let index = 0; index < batchesAfterTimeout; index++) {
          assert.deepEqual(await transitions(), []);
          assert.equal(webhook.deliveries.length, 0);
          const at = world.clock.advance(1_000);
          await client.ingest(
            tokenA,
            probeEnvelope("node-a", `next-${index}`, at, true, 300_000, {
              load: 95,
            }),
          );
        }
      }
      const expectedTransitions = [["critical", expectedAt, expectedAt]];
      if (
        historicalConfirmation !== undefined &&
        historicalConfirmation !== confirmedAt
      ) {
        const at = t0 + historicalConfirmation;
        expectedTransitions.push(["critical", at, at]);
      }
      assert.deepEqual(await transitions(), expectedTransitions);
      world.clock.advance(30_000);
      await delay(20);
      assert.deepEqual(
        webhook.deliveries.map(({ parsed }) => {
          const { action, alertId, observedAt, activeSince } =
            notificationWebhookPayloadSchema.parse(parsed);
          return [action, alertId, observedAt, activeSince];
        }),
        [["open", "fleet-load", expectedAt, expectedAt]],
      );
    });
  });
}

void it("evaluates builtin:node-offline only at live convergence so cross-collector timestamp skew during backfill never causes false offline alarms", async () => {
  await (
    await createTestWorld({ leaseExpiryGraceMs: 0 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken } = await client.issueEdgeToken("node-b");

    const sysEnvelope = (
      id: string,
      observedAt: number,
      leaseMs: number,
    ): ObservationEnvelope => ({
      observerId: "node-b",
      collectorId: "builtin:system",
      collectorVersion: "1",
      envelopeId: id,
      observedAt,
      leaseMs,
      output: {
        attributes: { "sys.hostname": "node-b", "sys.lifecycle": "alwaysOn" },
        metrics: [{ key: "sys.load", kind: "gauge", unit: "count", value: 10 }],
      },
    });
    const netEnvelope = (
      id: string,
      observedAt: number,
      leaseMs: number,
    ): ObservationEnvelope => ({
      observerId: "node-b",
      collectorId: "builtin:network",
      collectorVersion: "1",
      envelopeId: id,
      observedAt,
      leaseMs,
      output: {
        topology: { anchors: ["wg:node-b"] },
        metrics: [],
      },
    });

    const t0 = world.clock.now();
    // Advance 10s without any prior lease on node-b and backfill skewed collectors (sys @ t0+1_001, net @ t0+1_015).
    // If builtin:node-offline ran on histAt=t0+1_001 before t0+1_015, alwaysOn sys-1 without topology would false-alarm!
    const tRecover1 = world.clock.advance(10_000);
    const res1 = await fetch(new URL("/api/ingest", world.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        envelopes: [
          sysEnvelope("sys-1", t0 + 1_001, 90_000),
          netEnvelope("net-1", t0 + 1_015, 90_000),
        ],
        disconnectionRecord: {
          startedAt: t0 + 1_000,
          recoveredAt: tRecover1,
          frozenSnapshot: { phase: "skewed-backfill" },
        },
      }),
    });
    assert.equal(res1.status, 202);
    await world.waitForCatchupIdle();

    const transitions = timelineSurfaceSchema
      .parse(
        await (
          await request(
            `/api/timeline?kind=transitionEvent&from=${t0}&limit=100`,
          )
        ).json(),
      )
      .events.flatMap((ev) => (ev.kind === "transitionEvent" ? [ev] : []));
    assert.equal(
      transitions.some((ev) => ev.alertId === "builtin:node-offline"),
      false,
      "Historical collector timestamp skew must produce zero builtin:node-offline transitions",
    );
    assert.deepEqual(
      activeAlertsResponseSchema.parse(
        await (await request("/api/alerts")).json(),
      ).alerts,
      [],
    );

    // Advance past 90s lease expiry and upload another stale backfill ending at t0+2_015 (expired at now=t0+120s):
    // live convergence must still fire builtin:node-offline with current now timestamp rather than skipping as stale.
    const tRecover2 = world.clock.advance(110_000); // t0 + 120_000
    const res2 = await fetch(new URL("/api/ingest", world.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        envelopes: [
          sysEnvelope("sys-2", t0 + 2_001, 90_000),
          netEnvelope("net-2", t0 + 2_015, 90_000),
        ],
        disconnectionRecord: {
          startedAt: t0 + 2_000,
          recoveredAt: tRecover2,
          frozenSnapshot: { phase: "expired-backfill" },
        },
      }),
    });
    assert.equal(res2.status, 202);
    await world.waitForCatchupIdle();

    const nodes = (await (await request("/api/nodes")).json()) as {
      nodes: Array<{ nodeId: string; title: string }>;
    };
    const nodeBId = nodes.nodes.find((n) => n.title === "node-b")?.nodeId;
    assert.ok(nodeBId);
    const activeAfterExpiry = activeAlertsResponseSchema.parse(
      await (await request("/api/alerts")).json(),
    ).alerts;
    assert.ok(
      activeAfterExpiry.some(
        (a) =>
          a.alertId === "builtin:node-offline" &&
          a.severity === "critical" &&
          a.subjectNodeId === nodeBId,
      ),
      "Genuinely expired lease at live convergence must activate builtin:node-offline",
    );
  });
});

void it("rejects over-budget historical ingest atomically and keeps live ingest available", async () => {
  await (
    await createTestWorld({ catchupMaxItems: 2 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken } = await client.issueEdgeToken("edge-budget");
    const now = world.clock.now();
    const live = probeEnvelope("edge-budget", "live", now, true);
    await client.ingest(edgeToken, live);
    const first = probeEnvelope("edge-budget", "first", now - 100_000, false);
    const second = probeEnvelope("edge-budget", "second", now - 90_000, false);
    const report = {
      startedAt: now - 100_000,
      recoveredAt: now,
      frozenSnapshot: { networkEvent: "wan_flap", bufferedCount: 2 },
    };
    const ingest = (body: unknown) =>
      fetch(new URL("/api/ingest", world.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${edgeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    const rejected = await ingest({
      envelopes: [first, second],
      disconnectionRecord: report,
    });
    assert.equal(rejected.status, 503);
    assert.match(rejected.headers.get("Retry-After") ?? "", /^[1-9][0-9]*$/u);
    const rejectedTimeline = timelineSurfaceSchema.parse(
      await (await request("/api/timeline")).json(),
    );
    assert.equal(
      rejectedTimeline.events.some(
        (event) => event.kind === "disconnectionRecord",
      ),
      false,
    );
    const nodes = (await (await request("/api/nodes")).json()) as {
      nodes: Array<{ nodeId: string; title: string }>;
    };
    const node = nodes.nodes.find(({ title }) => title === "edge-budget");
    assert.ok(node);
    assert.equal(
      (
        await request(
          `/api/nodes/${node.nodeId}/metrics/probe.ok/value?at=${first.observedAt}`,
        )
      ).status,
      404,
    );
    assert.equal((await ingest(first)).status, 202);
    await world.waitForCatchupIdle();
    assert.equal(
      (
        await request(
          `/api/nodes/${node.nodeId}/metrics/probe.ok/value?at=${first.observedAt}`,
        )
      ).status,
      200,
    );
    assert.equal((await ingest({ envelopes: [first, live] })).status, 202);
    assert.equal(
      (
        await ingest({
          envelopes: [first, second],
          disconnectionRecord: report,
        })
      ).status,
      202,
    );
    await world.waitForCatchupIdle();
    const timeline = timelineSurfaceSchema.parse(
      await (await request("/api/timeline")).json(),
    );
    assert.equal(
      timeline.events.filter((event) => event.kind === "disconnectionRecord")
        .length,
      1,
    );
    const diagnostics = diagnosticsSnapshotSchema.parse(
      await (await request("/api/diagnostics")).json(),
    );
    const queue = diagnostics.entries.find(
      ({ category }) => category === "catchup",
    );
    assert.equal(queue?.gauges.depth, 0);
    assert.equal(queue?.gauges.bytes, 0);
    assert.equal(queue?.counters.rejected, 1);
  });
});

void it("retains a batch's bytes across slices and admits the edge recovery-only tail", async () => {
  const callbacks = new Set<() => void>();
  const runSlice = () => {
    const next = callbacks.values().next().value;
    assert.ok(next);
    callbacks.delete(next);
    next();
  };
  const startedAt = Date.UTC(2025, 0, 1);
  const observerId = "edge-byte-budget";
  const envelopes = Array.from({ length: 20 }, (_, index) =>
    probeEnvelope(
      observerId,
      `history-${index}`,
      startedAt - 120_000 + index,
      false,
      60_000,
      { attributes: index === 0 ? { "sys.padding": "x".repeat(1000) } : {} },
    ),
  );
  const body = JSON.stringify({ envelopes });
  await (
    await createTestWorld({
      now: startedAt,
      catchupMaxBytes: Buffer.byteLength(body),
      scheduleCatchupSlice(slice) {
        callbacks.add(slice);
        return () => {
          callbacks.delete(slice);
        };
      },
    })
  ).run(async (world) => {
    const request = centerRequest(world);
    const { edgeToken } =
      await createScenarioClient(world).issueEdgeToken(observerId);
    const ingest = (json: string) =>
      fetch(new URL("/api/ingest", world.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${edgeToken}`,
          "Content-Type": "application/json",
        },
        body: json,
      });
    const diagnostics = async () => {
      const snapshot = diagnosticsSnapshotSchema.parse(
        await (await request("/api/diagnostics")).json(),
      );
      return snapshot.entries.find(({ category }) => category === "catchup");
    };
    assert.equal((await ingest(body)).status, 202);
    assert.equal((await diagnostics())?.gauges.depth, 40);
    assert.equal((await diagnostics())?.gauges.bytes, Buffer.byteLength(body));

    runSlice();
    assert.equal((await diagnostics())?.gauges.depth, 8);
    assert.equal((await diagnostics())?.gauges.bytes, Buffer.byteLength(body));
    const report = {
      startedAt: startedAt - 120_000,
      recoveredAt: startedAt,
      frozenSnapshot: { networkEvent: "wan_flap", bufferedCount: 20 },
    };
    const tail = JSON.stringify({ envelopes: [], disconnectionRecord: report });
    assert.equal((await ingest(tail)).status, 503);
    const live = probeEnvelope(observerId, "live", startedAt, true);
    assert.equal(
      (await ingest(JSON.stringify({ envelopes: [envelopes[0], live] })))
        .status,
      202,
    );
    assert.equal((await ingest(body)).status, 202);

    // A second outage chunk leaves a pending frontier after its slices drain.
    runSlice();
    await world.waitForCatchupIdle();
    const extra = probeEnvelope(
      observerId,
      "more-history",
      startedAt - 100_000,
      false,
    );
    assert.equal((await ingest(JSON.stringify(extra))).status, 202);
    runSlice();
    assert.equal((await ingest(tail)).status, 202);
    assert.equal((await diagnostics())?.gauges.depth, 1);
    assert.equal((await ingest(tail)).status, 202);
    assert.equal((await diagnostics())?.gauges.depth, 1);
    runSlice();
    await world.waitForCatchupIdle();
    const settled = await diagnostics();
    assert.equal(settled?.gauges.depth, 0);
    assert.equal(settled?.gauges.bytes, 0);
    assert.equal(settled?.counters.rejected, 1);
    const timeline = timelineSurfaceSchema.parse(
      await (await request("/api/timeline")).json(),
    );
    assert.equal(
      timeline.events.filter((event) => event.kind === "disconnectionRecord")
        .length,
      1,
    );
  });
});

for (const interruption of ["restart", "clock jump"] as const) {
  void it(`allows live recovery during the lease grace period after a ${interruption}`, async (t) => {
    const webhook = await startWebhookRecorder(t);
    await (
      await createTestWorld()
    ).run(async (world) => {
      const client = createScenarioClient(world);
      const request = centerRequest(world);
      const { edgeToken: tokenA } = await client.issueEdgeToken("grace-a");
      const { edgeToken: tokenB } = await client.issueEdgeToken("grace-b");
      const { edgeToken: tokenC } = await client.issueEdgeToken("grace-c");
      const offline = async () => {
        const timeline = timelineSurfaceSchema.parse(
          await (
            await request(
              "/api/timeline?kind=transitionEvent&alert=builtin:node-offline",
            )
          ).json(),
        );
        return timeline.events.filter(
          (event) => event.kind === "transitionEvent",
        );
      };
      assert.equal(
        (
          await request("/api/notification-sinks/ops-hook", "PUT", {
            kind: "webhook",
            url: webhook.url,
          })
        ).status,
        200,
      );

      world.clock.advance(30_000);
      const baseline = world.clock.advance(30_000);
      await client.ingest(
        tokenA,
        probeEnvelope("grace-a", "base-a", baseline, true, 60_000),
      );
      await client.ingest(
        tokenB,
        probeEnvelope("grace-b", "base-b", baseline, true, 60_000),
      );
      await client.ingest(
        tokenC,
        probeEnvelope("grace-c", "base-c", baseline, true, 5_000),
      );
      const workspace = workspacePullSchema.parse(
        await (await request("/api/workspace/pull")).json(),
      );
      const pushed = await request("/api/workspace/push", "POST", {
        state: workspace.state,
        files: {
          ...workspace.files,
          "probes/grace-b.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Grace B",
  source: "grace-b",
  evaluate(ctx) { return ctx.self.metric("probe.ok") === 1 ? ctx.up() : ctx.unknown(); },
} satisfies ProbeDefinition;`,
          "alerts/grace-shared.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "Grace shared",
  ttlSeconds: 120,
  evaluate(ctx) {
    const live = ctx.node("grace-a").metric("probe.ok");
    const backup = ctx.node("grace-b").metric("probe.ok");
    return live === 1 && backup === undefined ? ctx.critical() : ctx.ok();
  },
} satisfies AlertDefinition;`,
        },
      });
      assert.equal(pushed.status, 200, await pushed.clone().text());
      const probeEvaluations = async () =>
        probeEvaluationsResponseSchema.parse(
          await (await request("/api/probes/grace-b/evaluations")).json(),
        ).evaluations;
      world.clock.advance(30_000);
      assert.equal(
        (await offline()).filter(({ toState }) => toState === "critical")
          .length,
        1,
      );

      if (interruption === "restart") await world.restart(90_000);
      else world.clock.advance(90_000);
      const wokeAt = world.clock.now();
      assert.equal(
        (await offline()).filter(({ toState }) => toState === "critical")
          .length,
        1,
      );
      const alerts = activeAlertsResponseSchema.parse(
        await (await request("/api/alerts")).json(),
      ).alerts;
      assert.equal(
        alerts.filter(({ alertId }) => alertId === "builtin:node-offline")
          .length,
        1,
      );

      await client.ingest(
        tokenA,
        probeEnvelope("grace-a", "fresh-a", wokeAt, true, 120_000),
      );
      await client.ingest(
        tokenC,
        probeEnvelope("grace-c", "fresh-c", wokeAt, true, 120_000),
      );
      assert.equal(
        (await offline()).filter(({ toState }) => toState === "ok").length,
        1,
      );
      world.clock.advance(30_000);
      world.clock.advance(29_999);
      assert.equal(
        (await offline()).filter(({ toState }) => toState === "critical")
          .length,
        1,
      );
      const shared = timelineSurfaceSchema.parse(
        await (await request("/api/timeline?alert=grace-shared")).json(),
      );
      assert.deepEqual(shared.events, []);
      assert.equal((await probeEvaluations()).length, 1);
      world.clock.advance(1);
      const events = await offline();
      const openAfterWake = events.filter(
        ({ toState, observedAt }) =>
          toState === "critical" && observedAt >= wokeAt,
      );
      assert.equal(openAfterWake.length, 1);
      assert.equal(openAfterWake[0]?.observedAt, wokeAt + 60_000);
      const probe = (await probeEvaluations()).find(
        ({ observedAt }) => observedAt === wokeAt + 60_000,
      );
      assert.equal(probe?.outcome.status, "evaluated");
      assert.equal(probe.outcome.verdict.state, "unknown");
      const nodes = (await (await request("/api/nodes")).json()) as {
        nodes: Array<{ nodeId: string; title: string }>;
      };
      const b = nodes.nodes.find(({ title }) => title === "grace-b");
      assert.ok(b);
      assert.equal(openAfterWake[0]?.subjectNodeId, b.nodeId);
      for (
        let attempt = 0;
        attempt < 100 && webhook.deliveries.length < 3;
        attempt++
      ) {
        await delay(10);
      }
      assert.deepEqual(
        webhook.deliveries.map(
          ({ parsed }) => notificationWebhookPayloadSchema.parse(parsed).action,
        ),
        ["open", "recover", "open"],
      );
    });
  });
}

void it("defers stale live probe records during restart grace while retaining replay records", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken: tokenA } = await client.issueEdgeToken("grace-probe-a");
    const { edgeToken: tokenB } = await client.issueEdgeToken("grace-probe-b");
    world.clock.advance(30_000);
    const baseline = world.clock.advance(30_000);
    await client.ingest(
      tokenA,
      probeEnvelope("grace-probe-a", "base-a", baseline, true),
    );
    await client.ingest(
      tokenB,
      probeEnvelope("grace-probe-b", "base-b", baseline, true),
    );
    const workspace = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const pushed = await request("/api/workspace/push", "POST", {
      state: workspace.state,
      files: {
        ...workspace.files,
        "probes/grace-shared.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Grace shared",
  source: "grace-probe-a",
  ttlSeconds: 120,
  evaluate(ctx) {
    const left = ctx.self.metric("probe.ok");
    const right = ctx.node("grace-probe-b").metric("probe.ok");
    return left === 1 && right === 1 ? ctx.up() : ctx.unknown();
  },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    const evaluations = async () =>
      probeEvaluationsResponseSchema
        .parse(
          await (await request("/api/probes/grace-shared/evaluations")).json(),
        )
        .evaluations.map(({ observedAt, outcome }) => ({
          observedAt,
          state:
            outcome.status === "evaluated"
              ? outcome.verdict.state
              : outcome.status,
        }));
    const initial = [{ observedAt: baseline, state: "up" }];
    assert.deepEqual(await evaluations(), initial);

    await world.restart(90_000);
    const now = world.clock.advance(20);
    await client.ingest(
      tokenA,
      probeEnvelope("grace-probe-a", "fresh-a", now - 1, true, 120_000),
    );
    assert.deepEqual(await evaluations(), initial);

    await client.ingest(
      tokenB,
      probeEnvelope("grace-probe-b", "fresh-b", now, true, 120_000),
    );
    const recovered = [{ observedAt: now, state: "up" }, ...initial];
    assert.deepEqual(await evaluations(), recovered);

    const replayAt = baseline + 70_000;
    await client.ingest(
      tokenA,
      probeEnvelope("grace-probe-a", "historical-a", replayAt, true, 1_000),
    );
    await world.waitForCatchupIdle();
    assert.deepEqual(await evaluations(), [
      recovered[0],
      { observedAt: replayAt, state: "unknown" },
      ...initial,
    ]);
  });
});

for (const reconnects of [false, true]) {
  void it(`uses current L1 at the grace boundary while historical catchup remains queued (reconnects: ${reconnects})`, async () => {
    const slices = new Set<() => void>();
    await (
      await createTestWorld({
        scheduleCatchupSlice(slice) {
          slices.add(slice);
          return () => {
            slices.delete(slice);
          };
        },
      })
    ).run(async (world) => {
      const client = createScenarioClient(world);
      const request = centerRequest(world);
      const { edgeToken: tokenA } = await client.issueEdgeToken("live-grace");
      const { edgeToken: tokenB } = await client.issueEdgeToken("queued-grace");
      world.clock.advance(30_000);
      const baseline = world.clock.advance(30_000);
      await client.ingest(
        tokenA,
        probeEnvelope("live-grace", "base-a", baseline, true, 30_000),
      );
      await client.ingest(
        tokenB,
        probeEnvelope("queued-grace", "base-b", baseline, true, 30_000),
      );
      world.clock.advance(20_000);
      const old = probeEnvelope(
        "queued-grace",
        "old-b",
        baseline + 5_000,
        false,
        10_000,
      );
      await client.ingest(tokenB, old);
      assert.equal(slices.size, 1);
      const wake = world.clock.advance(90_000);
      await client.ingest(
        tokenA,
        probeEnvelope("live-grace", "fresh-a", wake, true, 120_000),
      );
      if (reconnects)
        await client.ingest(
          tokenB,
          probeEnvelope("queued-grace", "fresh-b", wake, true, 120_000),
        );

      const tail = await fetch(new URL("/api/ingest", world.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenB}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          envelopes: [],
          disconnectionRecord: {
            startedAt: baseline,
            recoveredAt: wake,
            frozenSnapshot: { networkEvent: "wan_flap", bufferedCount: 1 },
          },
        }),
      });
      assert.equal(tail.status, 202);

      const offline = async () => {
        const timeline = timelineSurfaceSchema.parse(
          await (
            await request("/api/timeline?alert=builtin:node-offline")
          ).json(),
        );
        return timeline.events.filter(
          (event) =>
            event.kind === "transitionEvent" && event.toState === "critical",
        );
      };
      world.clock.advance(30_000);
      world.clock.advance(29_999);
      assert.deepEqual(await offline(), []);
      world.clock.advance(1);
      assert.equal(slices.size, 1);
      const events = await offline();
      assert.equal(events.length, reconnects ? 0 : 1);
      if (!reconnects) assert.equal(events[0]?.observedAt, wake + 60_000);

      for (const slice of slices) {
        slices.delete(slice);
        slice();
      }
      await world.waitForCatchupIdle();
      assert.deepEqual(await offline(), events);
    });
  });
}

void it("does not deliver historical custom alerts when a recovery report converges on expired inputs during grace", async (t) => {
  const webhook = await startWebhookRecorder(t);
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    const client = createScenarioClient(world);
    const observerId = "grace-replay";
    const { edgeToken } = await client.issueEdgeToken(observerId);
    const baseline = world.clock.now();
    await client.ingest(
      edgeToken,
      probeEnvelope(observerId, "base", baseline, true),
    );
    assert.equal(
      (
        await request("/api/notification-sinks/ops-hook", "PUT", {
          kind: "webhook",
          url: webhook.url,
        })
      ).status,
      200,
    );
    const workspace = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const pushed = await request("/api/workspace/push", "POST", {
      state: workspace.state,
      files: {
        ...workspace.files,
        "alerts/stale-replay.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  title: "Replay alert",
  scope: "node",
  ttlSeconds: 120,
  evaluate(ctx) {
    const health = ctx.self.metric("probe.ok");
    if (health === undefined) return ctx.unknown();
    return health === 0 ? ctx.critical() : ctx.ok();
  },
} satisfies AlertDefinition;`,
      },
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    const wake = world.clock.advance(100_000);
    const old = probeEnvelope(
      observerId,
      "old",
      baseline + 20_000,
      false,
      1_000,
    );
    await client.ingest(edgeToken, old);
    await world.waitForCatchupIdle();
    const tail = await fetch(new URL("/api/ingest", world.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        envelopes: [],
        disconnectionRecord: {
          startedAt: baseline,
          recoveredAt: wake,
          frozenSnapshot: { networkEvent: "wan_flap", bufferedCount: 1 },
        },
      }),
    });
    assert.equal(tail.status, 202);
    await world.waitForCatchupIdle();
    // HTTP diagnostics exposes the outbox enqueue before network delivery starts.
    const diagnostics = diagnosticsSnapshotSchema.parse(
      await (await request("/api/diagnostics")).json(),
    );
    const outbox = diagnostics.entries.find(
      ({ category }) => category === "outbox",
    );
    assert.equal(outbox?.counters.enqueued ?? 0, 0);
    const timeline = timelineSurfaceSchema.parse(
      await (await request("/api/timeline?alert=stale-replay")).json(),
    );
    assert.equal(
      timeline.events.filter((event) => event.kind === "transitionEvent")
        .length,
      1,
    );
    const freshAt = world.clock.advance(1);
    await client.ingest(
      edgeToken,
      probeEnvelope(observerId, "fresh", freshAt, false),
    );
    const afterFresh = diagnosticsSnapshotSchema.parse(
      await (await request("/api/diagnostics")).json(),
    );
    assert.equal(
      afterFresh.entries.find(({ category }) => category === "outbox")?.counters
        .enqueued,
      1,
    );
  });
});

for (const order of ["historical-recovery", "live-overtakes", "open-thread"]) {
  void it(`keeps an expired queue tail in history (${order})`, async (t) => {
    const webhook = await startWebhookRecorder(t);
    const slices = new Set<() => void>();
    await (
      await createTestWorld({
        scheduleCatchupSlice(slice) {
          slices.add(slice);
          return () => {
            slices.delete(slice);
          };
        },
      })
    ).run(async (world) => {
      const request = centerRequest(world);
      const client = createScenarioClient(world);
      const observerId = "expired-tail";
      const alreadyOpen = order === "open-thread";
      const liveOvertakesCatchup = order === "live-overtakes";
      const { edgeToken } = await client.issueEdgeToken(observerId);
      const baseline = world.clock.now();
      await client.ingest(
        edgeToken,
        probeEnvelope(observerId, "base", baseline, true),
      );
      assert.equal(
        (
          await request("/api/notification-sinks/ops-hook", "PUT", {
            kind: "webhook",
            url: webhook.url,
          })
        ).status,
        200,
      );
      const workspace = workspacePullSchema.parse(
        await (await request("/api/workspace/pull")).json(),
      );
      const pushed = await request("/api/workspace/push", "POST", {
        state: workspace.state,
        files: {
          ...workspace.files,
          "probes/expired-tail.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  source: "expired-tail",
  name: "Tracked service",
  ttlSeconds: 120,
  evaluate(ctx) {
    const value = ctx.self.metric("probe.ok");
    return value === undefined ? ctx.unknown() : value === 0 ? ctx.down() : ctx.up();
  },
} satisfies ProbeDefinition;`,
          "alerts/expired-tail.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "Tracked service",
  ttlSeconds: 120,
  evaluate(ctx) {
    const node = ctx.node("expired-tail");
    if (${alreadyOpen} && !node.isFresh("probe.ok")) return ctx.ok();
    const value = node.metric("probe.ok");
    return value === undefined ? ctx.unknown() : value === 0 ? ctx.critical() : ctx.ok();
  },
} satisfies AlertDefinition;`,
          "notifications.ts": `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (ctx.event.alertId === "expired-tail") return { sinks: ["ops-hook"] };
    return ctx.suppress("Unrelated alert");
  },
} satisfies NotificationPolicyDefinition;`,
        },
      });
      assert.equal(pushed.status, 200, await pushed.clone().text());

      const firstFailureAt = baseline + 1_000;
      if (alreadyOpen) {
        world.clock.advance(1_000);
        await client.ingest(
          edgeToken,
          probeEnvelope(observerId, "open-thread", firstFailureAt, false),
        );
      }
      const historicalFirst = baseline + 5_000;
      const historicalTail = baseline + 20_000;
      world.clock.advance(historicalTail - world.clock.now());
      const accepted = await fetch(new URL("/api/ingest", world.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${edgeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          envelopes: [
            probeEnvelope(
              observerId,
              "old-first",
              historicalFirst,
              alreadyOpen,
              5_000,
            ),
            probeEnvelope(
              observerId,
              "old-tail",
              historicalTail,
              !liveOvertakesCatchup,
              5_000,
            ),
          ],
        }),
      });
      assert.equal(accepted.status, 202);
      world.clock.advance(100_000);
      world.clock.advance(30_000);
      const graceBoundary = world.clock.advance(30_000);
      const failureAt = alreadyOpen ? firstFailureAt : graceBoundary + 1;
      if (liveOvertakesCatchup) {
        world.clock.advance(1);
        await client.ingest(
          edgeToken,
          probeEnvelope(observerId, "live-failure", failureAt, false, 120_000),
        );
      }
      for (const slice of slices) {
        slices.delete(slice);
        slice();
      }
      await world.waitForCatchupIdle();

      const diagnostics = diagnosticsSnapshotSchema.parse(
        await (await request("/api/diagnostics")).json(),
      );
      assert.equal(
        diagnostics.entries.find(({ category }) => category === "outbox")
          ?.counters.enqueued ?? 0,
        alreadyOpen || liveOvertakesCatchup ? 1 : 0,
      );
      const timeline = timelineSurfaceSchema.parse(
        await (await request("/api/timeline?alert=expired-tail")).json(),
      );
      assert.deepEqual(
        timeline.events
          .filter((event) => event.kind === "transitionEvent")
          .map(({ observedAt, toState }) => [observedAt, toState]),
        alreadyOpen
          ? [
              [historicalFirst, "ok"],
              [firstFailureAt, "critical"],
            ]
          : [
              liveOvertakesCatchup
                ? [failureAt, "critical"]
                : [historicalTail, "ok"],
              [historicalFirst, "critical"],
            ],
      );
      const history = probeEvaluationsResponseSchema.parse(
        await (await request("/api/probes/expired-tail/evaluations")).json(),
      );
      assert.deepEqual(
        history.evaluations.map((entry) => [
          entry.observedAt,
          entry.outcome.status === "evaluated"
            ? entry.outcome.verdict.state
            : entry.outcome.status,
        ]),
        [
          ...(liveOvertakesCatchup ? [[failureAt, "down"]] : []),
          [graceBoundary, "unknown"],
          [historicalTail, liveOvertakesCatchup ? "down" : "up"],
          [historicalFirst, alreadyOpen ? "up" : "down"],
          ...(alreadyOpen ? [[firstFailureAt, "down"]] : []),
          [baseline, "up"],
        ],
      );

      if (order === "historical-recovery") {
        world.clock.advance(1);
        await client.ingest(
          edgeToken,
          probeEnvelope(observerId, "live-failure", failureAt, false, 120_000),
        );
      }
      const recoveryAt = world.clock.advance(1);
      await client.ingest(
        edgeToken,
        probeEnvelope(observerId, "live-recovery", recoveryAt, true, 120_000),
      );
      await t.waitFor(() => assert.equal(webhook.deliveries.length, 2));
      const deliveries = webhook.deliveries.map(({ parsed }) =>
        notificationWebhookPayloadSchema.parse(parsed),
      );
      assert.deepEqual(
        deliveries.map(({ action, observedAt, activeSince }) => [
          action,
          observedAt,
          activeSince,
        ]),
        [
          ["open", failureAt, failureAt],
          ["recover", recoveryAt, failureAt],
        ],
      );
      assert.ok(deliveries[0]?.threadId);
      assert.equal(deliveries[1]?.threadId, deliveries[0].threadId);
    });
  });
}

for (const order of ["drained", "reordered", "restart", "open-restart"]) {
  void it(`keeps live incident notifications independent of stalled replay (${order})`, async (t) => {
    const webhook = await startWebhookRecorder(t);
    const slices = new Set<() => void>();
    await (
      await createTestWorld({
        scheduleCatchupSlice(slice) {
          slices.add(slice);
          return () => {
            slices.delete(slice);
          };
        },
      })
    ).run(async (world) => {
      const client = createScenarioClient(world);
      const request = centerRequest(world);
      const observerId = "stalled-replay";
      const { edgeToken } = await client.issueEdgeToken(observerId);
      const baseline = world.clock.now();
      await client.ingest(
        edgeToken,
        probeEnvelope(observerId, "base", baseline, true),
      );
      assert.equal(
        (
          await request("/api/notification-sinks/ops-hook", "PUT", {
            kind: "webhook",
            url: webhook.url,
          })
        ).status,
        200,
      );
      const workspace = workspacePullSchema.parse(
        await (await request("/api/workspace/pull")).json(),
      );
      const pushed = await request("/api/workspace/push", "POST", {
        state: workspace.state,
        files: {
          ...workspace.files,
          "alerts/stalled.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "Tracked service",
  ttlSeconds: 120,
  evaluate(ctx) {
    const value = ctx.node("stalled-replay").metric("probe.ok");
    return value === undefined ? ctx.unknown() : value === 0 ? ctx.critical() : ctx.ok();
  },
} satisfies AlertDefinition;`,
          "notifications.ts": `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (ctx.event.alertId === "stalled") return { sinks: ["ops-hook"] };
    return ctx.suppress("Unrelated alert");
  },
} satisfies NotificationPolicyDefinition;`,
        },
      });
      assert.equal(pushed.status, 200, await pushed.clone().text());

      const alreadyOpen = order === "open-restart";
      let failureAt = baseline;
      if (alreadyOpen) {
        failureAt = world.clock.advance(1_000);
        await client.ingest(
          edgeToken,
          probeEnvelope(observerId, "live-failure", failureAt, false, 60_000),
        );
      }
      world.clock.advance(baseline + 20_000 - world.clock.now());
      const historicalAt = baseline + 5_000;
      await client.ingest(
        edgeToken,
        probeEnvelope(
          observerId,
          "old-sample",
          historicalAt,
          alreadyOpen,
          5_000,
        ),
      );
      if (order !== "reordered") {
        for (const slice of slices) {
          slices.delete(slice);
          slice();
        }
        await world.waitForCatchupIdle();
      }
      const events = async () =>
        timelineSurfaceSchema
          .parse(await (await request("/api/timeline?alert=stalled")).json())
          .events.filter((event) => event.kind === "transitionEvent");
      const history = [
        [historicalAt, alreadyOpen ? "ok" : "critical"],
        ...(alreadyOpen ? [[failureAt, "critical"]] : []),
      ];
      assert.deepEqual(
        (await events()).map(({ observedAt, toState }) => [
          observedAt,
          toState,
        ]),
        order === "reordered" ? [] : history,
      );
      const diagnostics = diagnosticsSnapshotSchema.parse(
        await (await request("/api/diagnostics")).json(),
      );
      const outbox = diagnostics.entries.find(
        ({ category }) => category === "outbox",
      );
      assert.equal(outbox?.counters.enqueued ?? 0, alreadyOpen ? 1 : 0);

      if (order === "restart" || alreadyOpen) await world.restart(100_000);
      else world.clock.advance(100_000);
      const wake = world.clock.now();
      if (order === "reordered")
        await client.ingest(
          edgeToken,
          probeEnvelope(observerId, "live-healthy", wake, true, 120_000),
        );
      const tail = await fetch(new URL("/api/ingest", world.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${edgeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          envelopes: [],
          disconnectionRecord: {
            startedAt: baseline + 2_000,
            recoveredAt: wake,
            frozenSnapshot: { bufferedCount: 1 },
          },
        }),
      });
      assert.equal(tail.status, 202);
      for (const slice of slices) {
        slices.delete(slice);
        slice();
      }
      await world.waitForCatchupIdle();

      if (!alreadyOpen) {
        failureAt = world.clock.advance(1);
        await client.ingest(
          edgeToken,
          probeEnvelope(observerId, "live-failure", failureAt, false, 120_000),
        );
      }
      const recoveryAt = world.clock.advance(1);
      await client.ingest(
        edgeToken,
        probeEnvelope(observerId, "live-recovery", recoveryAt, true, 120_000),
      );
      for (
        let attempt = 0;
        attempt < 100 && webhook.deliveries.length < 2;
        attempt++
      ) {
        await delay(10);
      }
      const deliveries = webhook.deliveries.map(({ parsed }) =>
        notificationWebhookPayloadSchema.parse(parsed),
      );
      assert.deepEqual(
        deliveries.map(({ action, observedAt, activeSince }) => [
          action,
          observedAt,
          activeSince,
        ]),
        [
          ["open", failureAt, failureAt],
          ["recover", recoveryAt, failureAt],
        ],
      );
      assert.ok(deliveries[0]?.threadId);
      assert.equal(deliveries[1]?.threadId, deliveries[0].threadId);
      assert.deepEqual(
        (await events()).map(({ observedAt, toState }) => [
          observedAt,
          toState,
        ]),
        [
          [recoveryAt, "ok"],
          ...(alreadyOpen ? history : [[failureAt, "critical"], ...history]),
        ],
      );
    });
  });
}

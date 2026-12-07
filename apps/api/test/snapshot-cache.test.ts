import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  diagnosticsSnapshotSchema,
  lensResultsCollectionSchema,
  type ObservationEnvelope,
} from "@enoki/core";
import { openDatabase } from "@enoki/db";
import { createScenarioClient } from "@enoki/test-scenarios";

import { tokenHash } from "../src/auth.ts";
import { createCheckService } from "../src/check-service.ts";
import {
  createObservability,
  type CenterLogEvent,
} from "../src/observability.ts";
import { createApp } from "../src/runtime.ts";
import { centerRequest } from "./center.ts";

function hostEnvelope(
  observerId: string,
  envelopeId: string,
  observedAt: number,
  hostname: string,
  includeNeighbor = false,
): ObservationEnvelope {
  return {
    observerId,
    collectorId: "builtin:system",
    collectorVersion: "1",
    envelopeId,
    observedAt,
    leaseMs: 60_000,
    output: {
      topology: {
        anchors: [`wg:${observerId}`],
        ...(includeNeighbor
          ? { neighbors: [{ anchors: ["hw:peer-guard"] }] }
          : {}),
      },
      attributes: { "sys.hostname": hostname },
      metrics: [{ key: "sys.load", kind: "gauge", unit: "count", value: 1 }],
    },
  };
}

void it("memoizes same-generation same-at snapshots across concurrent API requests and invalidates on writeGeneration increment", async () => {
  const logs: CenterLogEvent[] = [];
  await (
    await createTestWorld({
      log(event) {
        logs.push(event);
      },
    })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken } = await client.issueEdgeToken("memo-edge");

    const t0 = world.clock.now();
    await client.ingest(
      edgeToken,
      hostEnvelope("memo-edge", "m-1", t0, "host-v1"),
    );

    const pulled = await (await request("/api/workspace/pull")).json();
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "checks/memo-check.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Memo check",
  source: "host-v1",
  ttlSeconds: 120,
  evaluate(ctx) {
    return ctx.self.metric("sys.load") !== undefined ? ctx.up("ok") : ctx.down("missing");
  }
} satisfies CheckDefinition;`,
        "lenses/memo-global.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "stat",
  id: "memo-global",
  title: "Memo global",
  project(ctx) {
    return ctx.stat({ value: ctx.nodes().length });
  }
} satisfies LensDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    const nodesBody = await (await request(`/api/nodes?at=${t0}`)).json();
    const nodeId = nodesBody.nodes[0]?.nodeId as string;
    assert.ok(nodeId);

    const evalCountBefore = logs.filter(
      (event) =>
        event.event === "check_evaluation" &&
        event.ruleId === "checks/memo-check.ts",
    ).length;

    const [briefRes, topologyRes, lensRes, nodeRes] = await Promise.all([
      request(`/api/brief?at=${t0}`),
      request(`/api/topology?at=${t0}&include=status,checkLinks`),
      request(`/api/lens-results?at=${t0}&scope=global`),
      request(`/api/nodes/${nodeId}?at=${t0}`),
    ]);
    assert.equal(briefRes.status, 200);
    assert.equal(topologyRes.status, 200);
    assert.equal(lensRes.status, 200);
    assert.equal(nodeRes.status, 200);
    const lensCollection = lensResultsCollectionSchema.parse(
      await lensRes.json(),
    );
    assert.equal(lensCollection.items.length, 1);

    // Both /api/brief and /api/topology?include=status,checkLinks (plus node check eval)
    // must NOT re-evaluate /api/topology checks redundantly at the same (writeGeneration, at).
    const evalCountAfter = logs.filter(
      (event) =>
        event.event === "check_evaluation" &&
        event.ruleId === "checks/memo-check.ts",
    ).length;
    assert.ok(
      evalCountAfter - evalCountBefore <= 2,
      `Expected check directory reuse across concurrent reads, got ${evalCountAfter - evalCountBefore} evals`,
    );

    const diag1 = diagnosticsSnapshotSchema.parse(
      await (await request("/api/diagnostics")).json(),
    );
    const cache1 = diag1.entries.find(
      (entry) =>
        entry.category === "snapshot" && entry.key === "snapshot-cache",
    );
    assert.ok(cache1, "Expected snapshot-cache diagnostics entry");
    assert.ok((cache1.counters.hits ?? 0) >= 3);
    assert.ok((cache1.counters.misses ?? 0) >= 1);

    // A new write at t0 + 1s increments writeGeneration and invalidates cached snapshots immediately.
    world.clock.advance(1_000);
    await client.ingest(
      edgeToken,
      hostEnvelope("memo-edge", "m-2", t0 + 1_000, "host-v2", true),
    );
    const missesBefore = cache1.counters.misses ?? 0;
    const nodeAtUpdated = await (
      await request(`/api/nodes/${nodeId}?at=${t0 + 1_000}`)
    ).json();
    assert.equal(nodeAtUpdated.title, "host-v2");

    const diag2 = diagnosticsSnapshotSchema.parse(
      await (await request("/api/diagnostics")).json(),
    );
    const cache2 = diag2.entries.find(
      (entry) =>
        entry.category === "snapshot" && entry.key === "snapshot-cache",
    );
    assert.ok((cache2?.counters.misses ?? 0) > missesBefore);

    // Non-ingest direct DB write (PUT /api/nodes/:id/guardrail) must also increment
    // writeGeneration and invalidate cached topology/node snapshots immediately.
    const tGuard = t0 + 1_000;
    const warmTopo = await (
      await request(`/api/topology?at=${tGuard}&include=status`)
    ).json();
    const peerNode = warmTopo.nodes.find(
      (n: { title: string }) => n.title === "hw:peer-guard",
    );
    assert.ok(peerNode);
    const missesBeforeGuardrail =
      diagnosticsSnapshotSchema
        .parse(await (await request("/api/diagnostics")).json())
        .entries.find((e) => e.category === "snapshot")?.counters.misses ?? 0;

    const putGuard = await request(
      `/api/nodes/${peerNode.nodeId}/guardrail`,
      "PUT",
      {
        pointer: ["inspect uplink"],
        taboo: ["reboot during peak"],
        name: "Edge Guard Title",
      },
    );
    assert.equal(putGuard.status, 200);

    const topoAfterGuard = await (
      await request(`/api/topology?at=${tGuard}&include=status`)
    ).json();
    const updatedPeer = topoAfterGuard.nodes.find(
      (n: { nodeId: string }) => n.nodeId === peerNode.nodeId,
    );
    assert.equal(updatedPeer?.title, "Edge Guard Title");
    const nodeAfterGuard = await (
      await request(`/api/nodes/${peerNode.nodeId}?at=${tGuard}`)
    ).json();
    assert.equal(nodeAfterGuard.title, "Edge Guard Title");
    assert.deepEqual(nodeAfterGuard.guardrail, {
      pointer: ["inspect uplink"],
      taboo: ["reboot during peak"],
      name: "Edge Guard Title",
    });
    const missesAfterGuardrail =
      diagnosticsSnapshotSchema
        .parse(await (await request("/api/diagnostics")).json())
        .entries.find((e) => e.category === "snapshot")?.counters.misses ?? 0;
    assert.ok(missesAfterGuardrail > missesBeforeGuardrail);

    // Optional #1: Even when a node-scoped lens inspects peer `node.nodeIndicator`,
    // `GET /api/nodes/:nodeId` must reuse the cached `"status"` directory without re-evaluating checks or alerts.
    const pulled2 = await (await request("/api/workspace/pull")).json();
    const push2 = await request("/api/workspace/push", "POST", {
      state: pulled2.state,
      files: {
        ...pulled2.files,
        "lenses/memo-peer-node.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "memo-peer-node",
  title: "Memo peer node",
  project(ctx) {
    return ctx.stat({
      value: ctx.nodes().filter((n) => n.nodeIndicator === "healthy").length,
    });
  }
} satisfies LensDefinition;`,
      },
    });
    assert.equal(push2.status, 200, await push2.clone().text());

    const warmBrief = await request(`/api/brief?at=${tGuard}`);
    assert.equal(warmBrief.status, 200);
    const evalsBeforeNodeRead = logs.filter(
      (event) =>
        event.event === "check_evaluation" ||
        event.event === "alert_evaluation",
    ).length;
    const nodeWithAllChecks = await request(
      `/api/nodes/${peerNode.nodeId}?at=${tGuard}`,
    );
    assert.equal(nodeWithAllChecks.status, 200);
    const evalsAfterNodeRead = logs.filter(
      (event) =>
        event.event === "check_evaluation" ||
        event.event === "alert_evaluation",
    ).length;
    assert.equal(evalsAfterNodeRead, evalsBeforeNodeRead);
  });
});

void it("computes observationFrame topology convergence only once across concurrent same-at requests", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-snapshot-cache-proxy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.UTC(2025, 4, 1);
  const db = openDatabase(join(dir, "center.db"), () => now);
  t.after(() => db.close());

  let readObservationsCalls = 0;
  const spiedDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "readObservations") {
        return (at: number) => {
          readObservationsCalls++;
          return target.readObservations(at);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  spiedDb.appendObservation(
    hostEnvelope("spied-edge", "sp-1", now, "spied-v1"),
    now,
  );
  const adminToken = "test-admin-token-for-snapshot-cache";
  const telemetry = createObservability({ now: () => now }, () => {});
  const app = createApp(
    spiedDb,
    tokenHash(adminToken),
    telemetry,
    undefined,
    createCheckService(
      spiedDb,
      telemetry.checkEvaluationFinished,
      telemetry.snapshots,
    ),
  );
  const fetchApi = (path: string) =>
    app.request(path, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });

  readObservationsCalls = 0;
  const responses = await Promise.all([
    fetchApi(`/api/brief?at=${now}`),
    fetchApi(`/api/topology?at=${now}&include=status`),
    fetchApi(`/api/nodes?at=${now}&include=status`),
    fetchApi(`/api/lens-results?at=${now}&scope=global`),
  ]);
  for (const res of responses) assert.equal(res.status, 200);
  assert.equal(readObservationsCalls, 1);

  // Any write increments writeGeneration cleanly and invalidates cached snapshot.
  const genBefore = spiedDb.writeGeneration();
  spiedDb.appendObservation(
    hostEnvelope("spied-edge", "sp-2", now, "spied-v2"),
    now,
  );
  assert.equal(spiedDb.writeGeneration(), genBefore + 1);

  const afterWrite = await fetchApi(`/api/brief?at=${now}`);
  assert.equal(afterWrite.status, 200);
  assert.equal(readObservationsCalls, 2);

  // Reading >32 distinct historical timestamps evicts the oldest LRU entry without unbounded growth,
  // while the cached snapshot object remains frozen against caller mutation.
  const firstFrame = telemetry.snapshots.getOrBuildEntry(
    spiedDb,
    now,
    undefined,
    () => {
      throw new Error("should have hit cached frame");
    },
  );
  assert.equal(Object.isFrozen(firstFrame.frame), true);
  assert.equal(Object.isFrozen(firstFrame.frame.topology), true);
  assert.equal(Object.isFrozen(firstFrame.frame.topology.nodes), true);
  assert.throws(() => {
    (firstFrame.frame.topology.nodes as unknown[]).push({});
  }, TypeError);

  const beforeEvict = readObservationsCalls;
  for (let i = 1; i <= 33; i++) {
    const res = await fetchApi(`/api/brief?at=${now + i}`);
    assert.equal(res.status, 200);
  }
  assert.equal(readObservationsCalls, beforeEvict + 33);
  const evictedRes = await fetchApi(`/api/brief?at=${now}`);
  assert.equal(evictedRes.status, 200);
  assert.equal(readObservationsCalls, beforeEvict + 34);
});

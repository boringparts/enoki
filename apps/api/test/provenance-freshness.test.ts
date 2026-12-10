import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  lensResultsCollectionSchema,
  type ObservationEnvelope,
} from "@enoki/core";
import { openDatabase } from "@enoki/db";
import { createScenarioClient } from "@enoki/test-scenarios";

import {
  buildCollectorLeaseIndex,
  createQueryContext,
  isReadingFresh,
} from "../src/rule-data.ts";
import { centerRequest } from "./center.ts";

void it("determines lens freshness strictly by reading provenance lease across unmanaged neighbors, expired bystanders, and series lenses", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);

    const t0 = world.clock.now();
    const { edgeToken: routerToken } = await client.issueEdgeToken("router");
    const { edgeToken: bystanderToken } =
      await client.issueEdgeToken("bystander");
    const { edgeToken: monitorToken } = await client.issueEdgeToken("monitor");

    // router reports self + unmanaged neighbor core-sw under a 10m builtin:system lease,
    // plus a custom:long metric collector under a 10m lease, plus rx.bytes counter.
    const routerTopo: ObservationEnvelope = {
      observerId: "router",
      collectorId: "builtin:system",
      collectorVersion: "1",
      envelopeId: "router-topo-1",
      observedAt: t0,
      leaseMs: 600_000,
      output: {
        topology: {
          anchors: ["wg:router"],
          neighbors: [
            {
              anchors: ["hw:switch-core"],
              name: "core-sw",
            },
          ],
        },
        attributes: { "sys.hostname": "router-main" },
      },
    };
    const routerLongMetric: ObservationEnvelope = {
      observerId: "router",
      collectorId: "custom:long",
      collectorVersion: "1",
      envelopeId: "router-long-1",
      observedAt: t0,
      leaseMs: 600_000,
      output: {
        metrics: [
          { key: "cpu.temp", kind: "gauge", unit: "celsius", value: 47 },
        ],
      },
    };
    const bystanderTopo: ObservationEnvelope = {
      observerId: "bystander",
      collectorId: "builtin:probe",
      collectorVersion: "1",
      envelopeId: "bystander-1",
      observedAt: t0,
      leaseMs: 30_000,
      output: {
        topology: {
          anchors: ["wg:bystander"],
          neighbors: [
            {
              anchors: ["wg:router"],
              name: "a foreign name",
            },
          ],
        },
      },
    };

    const monitorTopo: ObservationEnvelope = {
      observerId: "monitor",
      collectorId: "builtin:system",
      collectorVersion: "1",
      envelopeId: "monitor-1",
      observedAt: t0,
      leaseMs: 900_000,
      output: {
        topology: {
          anchors: ["wg:monitor"],
          neighbors: [{ anchors: ["hw:switch-core"] }],
        },
      },
    };

    await client.ingest(routerToken, routerTopo);
    await client.ingest(routerToken, routerLongMetric);
    await client.ingest(bystanderToken, bystanderTopo);
    await client.ingest(routerToken, {
      ...routerTopo,
      collectorId: "custom:short",
      envelopeId: "router-attr-short",
      leaseMs: 30_000,
      output: { attributes: { "probe.note": "local result" } },
    });
    await client.ingest(monitorToken, monitorTopo);

    const nodesRes = await (
      await request(`/api/nodes?at=${t0}&include=status`)
    ).json();
    const routerNode = nodesRes.nodes.find(
      (n: { title: string }) => n.title === "router-main",
    );
    const switchNode = nodesRes.nodes.find(
      (n: { title: string }) => n.title === "core-sw",
    );
    assert.ok(routerNode && switchNode);
    assert.equal(routerNode.onlineState, "up");
    assert.equal(switchNode.onlineState, "unmanaged");

    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const push = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "lenses/neighbor-host.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "neighbor-host",
  title: "Host label",
  project(ctx) {
    if (ctx.self.id !== "${switchNode.nodeId}") return ctx.notApplicable();
    const host = ctx.self.attr("sys.hostname");
    if (typeof host !== "string") return ctx.insufficient();
    return ctx.stat({ value: host });
  }
} satisfies LensDefinition;`,
        "lenses/short-note.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "short-note",
  title: "Local note",
  project(ctx) {
    if (ctx.self.id !== "${routerNode.nodeId}") return ctx.notApplicable();
    const note = ctx.self.attr("probe.note");
    if (typeof note !== "string") return ctx.insufficient();
    return ctx.stat({ value: note });
  }
} satisfies LensDefinition;`,
        "lenses/self-host.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "self-host",
  title: "Self host",
  project(ctx) {
    if (ctx.self.id !== "${routerNode.nodeId}") return ctx.notApplicable();
    const host = ctx.self.attr("sys.hostname");
    if (typeof host !== "string") return ctx.insufficient();
    return ctx.stat({ value: host });
  }
} satisfies LensDefinition;`,
        "lenses/long-series-raw.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  id: "long-series-raw",
  title: "Temp raw",
  project(ctx) {
    return ctx.series({
      windowSeconds: 3600,
      lines: [{ node: "${routerNode.nodeId}", metricKey: "cpu.temp", label: "temp" }],
    });
  }
} satisfies LensDefinition;`,
        "lenses/long-series-bucketed.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "series",
  id: "long-series-bucketed",
  title: "Temp buckets",
  project(ctx) {
    return ctx.series({
      windowSeconds: 3600,
      bucketSeconds: 60,
      lines: [{ node: "${routerNode.nodeId}", metricKey: "cpu.temp", label: "temp" }],
    });
  }
} satisfies LensDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    async function readCard(
      scope: "node" | "global",
      nodeId: string | undefined,
      lensId: string,
      at: number,
      expected: "available" | "insufficient" = "available",
    ) {
      const url =
        scope === "node"
          ? `/api/lens-results?scope=node&node=${encodeURIComponent(nodeId!)}&at=${at}`
          : `/api/lens-results?scope=global&at=${at}`;
      const collection = lensResultsCollectionSchema.parse(
        await (await request(url)).json(),
      );
      const item = collection.items.find((entry) => entry.lensId === lensId);
      assert.ok(item, `Missing ${lensId} at ${at}`);
      assert.equal(item.status, expected);
      assert.ok(item.status === "available" || item.status === "insufficient");
      return item.status === "available"
        ? { status: item.status, stale: item.block.stale, inputs: item.inputs }
        : { status: item.status, stale: item.stale, inputs: item.inputs ?? [] };
    }

    // A discovery name is visible while the unmanaged node’s attribute lens remains insufficient.
    const t10s = t0 + 10_000;
    assert.equal(
      (
        await readCard(
          "node",
          switchNode.nodeId,
          "neighbor-host",
          t10s,
          "insufficient",
        )
      ).status,
      "insufficient",
    );
    assert.equal(
      (await readCard("node", routerNode.nodeId, "short-note", t10s)).stale,
      false,
    );
    assert.equal(
      (await readCard("node", routerNode.nodeId, "self-host", t10s)).stale,
      false,
    );

    // Only the short-lived self collector has expired.
    const t35s = t0 + 35_000;
    const noteAt35 = await readCard(
      "node",
      routerNode.nodeId,
      "short-note",
      t35s,
    );
    assert.equal(noteAt35.stale, true);
    assert.equal(noteAt35.inputs[0]?.stale, true);
    assert.equal(
      (await readCard("node", routerNode.nodeId, "self-host", t35s)).stale,
      false,
    );
    assert.equal(
      (
        await readCard(
          "node",
          switchNode.nodeId,
          "neighbor-host",
          t35s,
          "insufficient",
        )
      ).status,
      "insufficient",
    );

    // At t0 + 400s (> 300s legacy constant, inside 600s lease):
    // The raw and bucketed series remain fresh.
    const t400s = t0 + 400_000;
    assert.equal(
      (
        await readCard(
          "node",
          switchNode.nodeId,
          "neighbor-host",
          t400s,
          "insufficient",
        )
      ).status,
      "insufficient",
    );
    const raw400 = await readCard(
      "global",
      undefined,
      "long-series-raw",
      t400s,
    );
    const bucket400 = await readCard(
      "global",
      undefined,
      "long-series-bucketed",
      t400s,
    );
    assert.equal(raw400.stale, false);
    assert.equal(bucket400.stale, false);
    assert.equal(raw400.inputs[0]?.stale, false);
    assert.equal(bucket400.inputs[0]?.stale, false);

    // At t0 + 600s (exact half-open lease expiry): everything reported at t0 becomes STALE!
    const t600s = t0 + 600_000;
    assert.equal(
      (
        await readCard(
          "node",
          switchNode.nodeId,
          "neighbor-host",
          t600s,
          "insufficient",
        )
      ).status,
      "insufficient",
    );
    assert.equal(
      (await readCard("node", routerNode.nodeId, "self-host", t600s)).stale,
      true,
    );
    const raw600 = await readCard(
      "global",
      undefined,
      "long-series-raw",
      t600s,
    );
    const bucket600 = await readCard(
      "global",
      undefined,
      "long-series-bucketed",
      t600s,
    );
    assert.equal(raw600.stale, true);
    assert.equal(bucket600.stale, true);
    assert.equal(raw600.inputs[0]?.stale, true);
    assert.equal(bucket600.inputs[0]?.stale, true);
  });
});

void it("wires provenance-lease freshness and optional ttlSeconds tightening into rule-data query reads", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-rule-prov-fresh-"));
  const dbPath = join(dir, "center.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const db = openDatabase(dbPath);
  t.after(() => db.close());

  const t0 = Date.UTC(2025, 4, 1);
  db.appendObservations(
    [
      {
        observerId: "edge-x",
        collectorId: "builtin:system",
        collectorVersion: "1",
        envelopeId: "sys-1",
        observedAt: t0,
        leaseMs: 30_000,
        output: { topology: { anchors: ["wg:edge-x"] } },
      },
      {
        observerId: "edge-x",
        collectorId: "custom:disk",
        collectorVersion: "1",
        envelopeId: "disk-1",
        observedAt: t0,
        leaseMs: 300_000,
        output: {
          metrics: [
            { key: "disk.used_pct", kind: "gauge", unit: "pct", value: 64 },
          ],
        },
      },
      // Heartbeat on builtin:system advances without touching custom:disk lease.
      {
        observerId: "edge-x",
        collectorId: "builtin:system",
        collectorVersion: "1",
        envelopeId: "sys-2",
        observedAt: t0 + 120_000,
        leaseMs: 30_000,
        output: { topology: { anchors: ["wg:edge-x"] } },
      },
    ],
    t0 + 120_000,
  );

  const nodeId = db.nodeIdForObserver("edge-x");
  assert.ok(nodeId);

  // At t0 + 120s: custom:disk lease [t0, t0 + 300s) covers the sample.
  const ctx120 = createQueryContext(db, t0 + 120_000, t0 + 120_000);
  const point120 = ctx120.readMetricPoint(nodeId, "disk.used_pct");
  assert.equal(point120?.status, "available");
  assert.equal(
    ctx120.isProvenanceFresh(
      point120.sample.provenance,
      point120.sample.observedAt,
    ),
    true,
  );
  // Optional ttlSeconds: 60 tightens the 300s collector lease to 60s.
  assert.equal(
    ctx120.isProvenanceFresh(
      point120.sample.provenance,
      point120.sample.observedAt,
      60,
    ),
    false,
  );
  // Using standalone index yields identical decision.
  const index = buildCollectorLeaseIndex(
    db.readActiveCollectorLeases(t0 + 120_000),
  );
  assert.equal(
    isReadingFresh(
      point120.sample.provenance,
      point120.sample.observedAt,
      t0 + 120_000,
      index,
    ),
    true,
  );

  // At t0 + 300s: custom:disk lease expires even without ttlSeconds.
  const ctx300 = createQueryContext(db, t0 + 300_000, t0 + 300_000);
  assert.equal(
    ctx300.isProvenanceFresh(
      point120.sample.provenance,
      point120.sample.observedAt,
    ),
    false,
  );
});

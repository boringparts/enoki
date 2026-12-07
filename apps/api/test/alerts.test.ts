import assert from "node:assert/strict";
import { it } from "node:test";

import type { CenterLogEvent } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import {
  activeAlertsResponseSchema,
  alertDefinitionResponseSchema,
  alertRevisionResponseSchema,
  briefSurfaceSchema,
  lensResultResponseSchema,
  nodeDirectoryWithStatusSchema,
  nodeStatusFullSchema,
  nodeStatusIndicatorSchema,
  nodeSurfaceSchema,
  timelineSurfaceSchema,
  topologyWithStatusSchema,
  workspacePullSchema,
  workspacePushResultSchema,
  type ObservationEnvelope,
} from "@enoki/core";
import { createScenarioClient } from "@enoki/test-scenarios";

import { centerRequest } from "./center.ts";

function hostEnvelope(
  observerId: string,
  envelopeId: string,
  observedAt: number,
  metrics: Record<string, number>,
  options: {
    leaseMs?: number;
    anchors?: string[];
    globalAddresses?: Array<{ address: string; role: "owned" | "egress" }>;
    attributes?: Record<string, string | null>;
    neighbors?: NonNullable<
      NonNullable<ObservationEnvelope["output"]["topology"]>["neighbors"]
    >;
  } = {},
): ObservationEnvelope {
  return {
    observerId,
    collectorId: "builtin:system",
    collectorVersion: "1",
    envelopeId,
    observedAt,
    leaseMs: options.leaseMs ?? 60_000,
    output: {
      topology: {
        anchors: options.anchors ?? [`wg:${observerId}`],
        ...(options.globalAddresses === undefined
          ? {}
          : { globalAddresses: options.globalAddresses }),
        ...(options.neighbors === undefined
          ? {}
          : { neighbors: options.neighbors }),
      },
      attributes: {
        "sys.hostname": observerId,
        ...options.attributes,
      },
      metrics: Object.entries(metrics).map(([key, value]) => ({
        key,
        kind: "gauge" as const,
        unit: "count" as const,
        value,
      })),
    },
  };
}

void it("evaluates node & global alerts with probes, debounce, severity escalation preserving activeSince, causes, and workspace lifecycle", async () => {
  const start = Date.UTC(2025, 3, 1);
  await (
    await createTestWorld({ now: start })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken } = await client.issueEdgeToken("router");

    await client.ingest(
      edgeToken,
      hostEnvelope(
        "router",
        "r-0",
        start,
        { "sys.load": 10, "probe.latency": 12 },
        { leaseMs: 120_000 },
      ),
    );

    const { nodes } = nodeDirectoryWithStatusSchema.parse(
      await (await request("/api/nodes?include=status")).json(),
    );
    const router = nodes.find((n) => n.title === "router");
    assert.ok(router);

    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const tsconfig = JSON.parse(pulled.tsconfig);
    assert.ok(tsconfig.include.includes("alerts/*.ts"));

    // Invalid header check: scope: "node" cannot declare static subject.
    const invalidPush = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "alerts/bad-subject.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Invalid",
  subject: "${router.nodeId}",
  evaluate(ctx) { return ctx.ok(); }
} satisfies AlertDefinition;`,
      },
    });
    assert.equal(invalidPush.status, 422);

    const probeSource = `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Latency probe",
  source: "${router.nodeId}",
  ttlSeconds: 120,
  evaluate(ctx) {
    const rtt = ctx.self.metric("probe.latency");
    return rtt === undefined ? ctx.unknown() : ctx.up({ value: rtt, unit: ctx.units.duration });
  }
} satisfies ProbeDefinition;`;
    const nodeAlertV1 = `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "高负载",
  description: "Checks node load and latency probe.",
  debounce: 2,
  ttlSeconds: 120,
  evaluate(ctx) {
    const load = ctx.self.metric("sys.load");
    const lat = ctx.probe("latency")?.reading?.value;
    if (load >= 90) return ctx.critical({ value: load, unit: ctx.units.percent });
    if (load >= 60 || (typeof lat === "number" && lat >= 200)) {
      return ctx.warning({ value: load, unit: ctx.units.percent });
    }
    return ctx.ok();
  }
} satisfies AlertDefinition;`;
    const globalAlertSource = `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "探针全局观察",
  subject: "${router.nodeId}",
  evaluate(ctx) {
    return ctx.probes().length > 0 ? ctx.ok() : ctx.warning({ value: 0 });
  }
} satisfies AlertDefinition;`;

    // dryRun preview succeeds without mutating committed rules.
    const dryRun = workspacePushResultSchema.parse(
      await (
        await request("/api/workspace/push", "POST", {
          state: pulled.state,
          dryRun: true,
          files: {
            ...pulled.files,
            "probes/latency.ts": probeSource,
            "alerts/high-load.ts": nodeAlertV1,
            "alerts/global-probe.ts": globalAlertSource,
          },
        })
      ).json(),
    );
    const loadChange = dryRun.changes.find(
      (c) => c.path === "alerts/high-load.ts",
    );
    assert.ok(
      loadChange &&
        "after" in loadChange &&
        loadChange.after !== null &&
        "scope" in loadChange.after,
    );

    const push1 = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/latency.ts": probeSource,
        "alerts/high-load.ts": nodeAlertV1,
        "alerts/global-probe.ts": globalAlertSource,
      },
    });
    assert.equal(push1.status, 200, await push1.clone().text());

    // Sample 1 with load=70 -> pendingCount=1 (< debounce=2), not yet active!
    const t1 = world.clock.advance(10_000);
    await client.ingest(
      edgeToken,
      hostEnvelope(
        "router",
        "r-1",
        t1,
        { "sys.load": 70, "probe.latency": 15 },
        { leaseMs: 120_000 },
      ),
    );
    assert.equal(
      activeAlertsResponseSchema.parse(
        await (await request("/api/alerts")).json(),
      ).alerts.length,
      0,
    );

    // Sample 2 with load=75 -> confirms warning (`activeSince = t2`, cause = "realityChange").
    const t2 = world.clock.advance(10_000);
    await client.ingest(
      edgeToken,
      hostEnvelope(
        "router",
        "r-2",
        t2,
        { "sys.load": 75, "probe.latency": 20 },
        { leaseMs: 120_000 },
      ),
    );
    const warnActive = activeAlertsResponseSchema.parse(
      await (await request("/api/alerts")).json(),
    );
    assert.equal(warnActive.alerts.length, 1);
    assert.equal(warnActive.alerts[0]?.alertId, "high-load");
    assert.equal(warnActive.alerts[0]?.severity, "warning");
    assert.equal(warnActive.alerts[0]?.activeSince, t2);
    assert.deepEqual(warnActive.alerts[0]?.reading, {
      value: 75,
      unit: { kind: "percent" },
    });

    // Sample 3 & 4 escalate to critical (debounce 2): `activeSince` MUST remain `t2`!
    const t3 = world.clock.advance(10_000);
    await client.ingest(
      edgeToken,
      hostEnvelope(
        "router",
        "r-3",
        t3,
        { "sys.load": 95, "probe.latency": 20 },
        { leaseMs: 120_000 },
      ),
    );
    const mid = activeAlertsResponseSchema.parse(
      await (await request("/api/alerts")).json(),
    );
    assert.equal(mid.alerts[0]?.severity, "warning");

    const t4 = world.clock.advance(10_000);
    await client.ingest(
      edgeToken,
      hostEnvelope(
        "router",
        "r-4",
        t4,
        { "sys.load": 98, "probe.latency": 20 },
        { leaseMs: 120_000 },
      ),
    );
    const critActive = activeAlertsResponseSchema.parse(
      await (await request("/api/alerts")).json(),
    );
    assert.equal(critActive.alerts[0]?.severity, "critical");
    assert.equal(critActive.alerts[0]?.activeSince, t2);

    // Edit rule threshold to threshold=99 (standardChange recovery!).
    const t5 = world.clock.advance(10_000);
    const pull2 = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const nodeAlertV2 = nodeAlertV1
      .replace("if (load >= 90)", "if (load >= 99)")
      .replace("if (load >= 60", "if (load >= 99");
    const push2 = await request("/api/workspace/push", "POST", {
      state: pull2.state,
      files: { ...pull2.files, "alerts/high-load.ts": nodeAlertV2 },
    });
    assert.equal(push2.status, 200, await push2.clone().text());

    // Debounce=2 standard change: push evaluated once, sample 5 completes debounce recovery -> active alerts cleared!
    await client.ingest(
      edgeToken,
      hostEnvelope(
        "router",
        "r-5",
        t5,
        { "sys.load": 98, "probe.latency": 20 },
        { leaseMs: 120_000 },
      ),
    );
    assert.equal(
      activeAlertsResponseSchema.parse(
        await (await request("/api/alerts")).json(),
      ).alerts.length,
      0,
    );

    // Inspect /api/alerts/:id/definition, /revisions/:revisionId, /api/timeline?alert=high-load, and detail event.
    const def = alertDefinitionResponseSchema.parse(
      await (await request("/api/alerts/high-load/definition")).json(),
    );
    assert.equal(def.status, "active");
    if (def.status === "active") {
      assert.equal(def.revisions.length, 2);
      const rev2 = alertRevisionResponseSchema.parse(
        await (
          await request(`/api/alerts/high-load/revisions/${def.revisionId}`)
        ).json(),
      );
      assert.equal(rev2.previousRevisionId, def.revisions[1]?.revisionId);
      assert.ok(rev2.previousSource?.includes("load >= 90"));
    }

    const tl = timelineSurfaceSchema.parse(
      await (await request("/api/timeline?alert=high-load")).json(),
    );
    assert.equal(tl.events.length, 3);
    assert.deepEqual(
      tl.events.map((e) =>
        e.kind === "transitionEvent" && "alertKey" in e
          ? [e.fromState, e.toState, e.cause]
          : [],
      ),
      [
        ["critical", "ok", "standardChange"],
        ["warning", "critical", "realityChange"],
        ["ok", "warning", "realityChange"],
      ],
    );
    const closingRef = tl.events[0]!.eventRef;
    assert.match(closingRef, /^alert-transition-\d+$/u);
    const detailRes = await request(`/api/timeline/${closingRef}`);
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.event.activeSince, t2);

    // Delete alerts/high-load.ts via workspace push and verify inactive definition remains queryable.
    const pull3 = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const { ["alerts/high-load.ts"]: _removed, ...remainingFiles } =
      pull3.files;
    const t6 = world.clock.advance(5_000);
    const pushDel = await request("/api/workspace/push", "POST", {
      state: pull3.state,
      files: remainingFiles,
    });
    assert.equal(pushDel.status, 200);
    const inactiveDef = alertDefinitionResponseSchema.parse(
      await (await request(`/api/alerts/high-load/definition?at=${t6}`)).json(),
    );
    assert.equal(inactiveDef.status, "inactive");
  });
});

void it("triggers and clears all 4 platform builtin anomalies accurately without false alarms on ephemeral asleep or unknown missing inputs", async () => {
  const t0 = Date.UTC(2025, 4, 1);
  await (
    await createTestWorld({ now: t0 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken: primaryToken } = await client.issueEdgeToken("primary");
    const { edgeToken: laptopToken } = await client.issueEdgeToken("laptop");

    // 1) primary = alwaysOn (lease 30s) reporting a conflict peer + collector error later
    await client.ingest(
      primaryToken,
      hostEnvelope(
        "primary",
        "p-0",
        t0,
        { "sys.load": 10 },
        {
          leaseMs: 30_000,
          anchors: ["wg:primary"],
          globalAddresses: [{ address: "203.0.113.50", role: "owned" }],
        },
      ),
    );
    // laptop = ephemeral (lease 10s, enters asleep on expiry -> must NOT fire builtin:node-offline or builtin:rule-failed!)
    await client.ingest(
      laptopToken,
      hostEnvelope(
        "laptop",
        "l-0",
        t0,
        { "sys.load": 5 },
        {
          leaseMs: 10_000,
          anchors: ["wg:laptop"],
          attributes: { "sys.lifecycle": "ephemeral" },
        },
      ),
    );

    const pull = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const push = await request("/api/workspace/push", "POST", {
      state: pull.state,
      files: {
        ...pull.files,
        // Reads missing metric on asleep ephemeral node (returns unknown, never triggers rule-failed!),
        // and throws explicitly on primary when sys.load >= 90 -> triggers builtin:rule-failed when primary is up!
        "alerts/crash-on-hot.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Crash rule",
  ttlSeconds: 30,
  evaluate(ctx) {
    const load = ctx.self.metric("sys.load");
    if (load >= 90) throw new Error("threshold overflow");
    return ctx.ok();
  }
} satisfies AlertDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    // Advance 15s: laptop becomes asleep (10s lease expired), primary is still up (30s lease).
    // Verify laptop is "asleep" with ZERO alerts (`builtin:node-offline` & `builtin:rule-failed` silent!).
    const t1 = world.clock.advance(15_000);
    const dir1 = nodeDirectoryWithStatusSchema.parse(
      await (await request(`/api/nodes?include=status&at=${t1}`)).json(),
    );
    const laptop1 = dir1.nodes.find((n) => n.title === "laptop");
    assert.ok(laptop1);
    assert.equal(laptop1.onlineState, "asleep");
    assert.equal(laptop1.nodeIndicator, "asleep");
    assert.equal(laptop1.highestAlertSeverity, undefined);
    assert.deepEqual(
      activeAlertsResponseSchema.parse(
        await (
          await request(`/api/alerts?node=${laptop1.nodeId}&at=${t1}`)
        ).json(),
      ).alerts,
      [],
    );

    // Trigger builtin:collector-error + builtin:rule-failed + builtin:topology-conflict on primary.
    const { edgeToken: rivalToken } = await client.issueEdgeToken("rival");
    const t2 = world.clock.advance(5_000);
    await client.ingest(
      rivalToken,
      hostEnvelope(
        "rival",
        "rv-0",
        t2,
        { "sys.load": 10 },
        { leaseMs: 30_000, anchors: ["wg:primary"] },
      ),
    );
    await client.ingest(
      primaryToken,
      hostEnvelope(
        "primary",
        "p-1",
        t2,
        { "sys.load": 99 },
        {
          leaseMs: 30_000,
          anchors: ["wg:primary"],
          attributes: {
            "edge.collector.network.last_error": "bind permission denied",
          },
        },
      ),
    );

    const primaryAlerts = activeAlertsResponseSchema.parse(
      await (await request("/api/alerts?node=primary")).json(),
    );
    const ids = new Set(primaryAlerts.alerts.map((a) => a.alertId));
    assert.ok(ids.has("builtin:topology-conflict"));
    assert.ok(ids.has("builtin:collector-error"));
    assert.ok(ids.has("builtin:rule-failed"));
    assert.equal(ids.has("builtin:node-offline"), false);

    // Builtin definition endpoint returns static metadata for all 4 builtins.
    for (const id of [
      "builtin:node-offline",
      "builtin:topology-conflict",
      "builtin:collector-error",
      "builtin:rule-failed",
    ]) {
      const def = alertDefinitionResponseSchema.parse(
        await (await request(`/api/alerts/${id}/definition`)).json(),
      );
      assert.equal(def.status, "builtin");
    }

    // Advance 40s so primary expires its 30s lease -> builtin:node-offline fires.
    world.clock.advance(40_000);
    const offlineAlerts = activeAlertsResponseSchema.parse(
      await (
        await request("/api/alerts?node=primary&severity=critical")
      ).json(),
    );
    assert.ok(
      offlineAlerts.alerts.some((a) => a.alertId === "builtin:node-offline"),
    );

    // Send clean heartbeats for primary & rival with distinct anchors and clear collector error -> all builtins recover!
    const t4 = world.clock.advance(1_000);
    await client.ingest(
      rivalToken,
      hostEnvelope(
        "rival",
        "rv-1",
        t4,
        { "sys.load": 10 },
        { leaseMs: 30_000, anchors: ["wg:rival"] },
      ),
    );
    await client.ingest(
      primaryToken,
      hostEnvelope(
        "primary",
        "p-2",
        t4,
        { "sys.load": 20 },
        {
          leaseMs: 30_000,
          anchors: ["wg:primary"],
          attributes: { "edge.collector.network.last_error": null },
        },
      ),
    );
    const settled = activeAlertsResponseSchema.parse(
      await (await request("/api/alerts?node=primary")).json(),
    );
    assert.deepEqual(settled.alerts, []);
  });
});

void it("derives 5-state nodeIndicator consistently across all surfaces, probes, lenses, and SnapshotCache", async () => {
  const logs: CenterLogEvent[] = [];
  const t0 = Date.UTC(2025, 5, 1);
  await (
    await createTestWorld({ now: t0, log: (e) => logs.push(e) })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken } = await client.issueEdgeToken("gateway");

    // gateway is online ("up"), plus reports two neighbors: one checked by an up probe (-> "healthy") and one untouched (-> "unmanaged").
    await client.ingest(
      edgeToken,
      hostEnvelope(
        "gateway",
        "g-0",
        t0,
        { "sys.load": 5, "probe.nas_ok": 1 },
        {
          leaseMs: 120_000,
          neighbors: [
            {
              anchors: ["wg:nas-peer"],
              attributes: { "overlay.dns_name": "nas-peer.home.enoki.test" },
            },
            {
              anchors: ["wg:tv-peer"],
              attributes: { "overlay.dns_name": "tv-peer.home.enoki.test" },
            },
          ],
        },
      ),
    );

    const initialDir = nodeDirectoryWithStatusSchema.parse(
      await (await request("/api/nodes?include=status")).json(),
    );
    const nasPeer = initialDir.nodes.find((n) => n.title === "nas-peer");
    assert.ok(nasPeer);

    const pull = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const push = await request("/api/workspace/push", "POST", {
      state: pull.state,
      files: {
        ...pull.files,
        // Probe is owned by `nas-peer` (evaluating to "up" on unmanaged peer -> indicator must be "healthy"!).
        "probes/nas-up.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "NAS reachability",
  source: "${nasPeer.nodeId}",
  ttlSeconds: 120,
  evaluate(ctx) {
    return ctx.node("gateway").metric("probe.nas_ok") === 1 ? ctx.up({ value: "reachable" }) : ctx.down({ value: "unreachable" });
  }
} satisfies ProbeDefinition;`,
        "alerts/gateway-warn.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "轻微告警",
  evaluate(ctx) {
    return ctx.self.title === "gateway" && ctx.self.metric("sys.load") >= 50
      ? ctx.warning({ value: ctx.self.metric("sys.load") })
      : ctx.ok();
  }
} satisfies AlertDefinition;`,
        "lenses/indicator-summary.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  kind: "stat",
  id: "indicator-summary",
  title: "Indicators",
  project(ctx) {
    const counts = { healthy: 0, unmanaged: 0, warning: 0 };
    for (const node of ctx.nodes()) {
      if (node.nodeIndicator === "healthy") counts.healthy++;
      else if (node.nodeIndicator === "unmanaged") counts.unmanaged++;
      else if (node.nodeIndicator === "warning") counts.warning++;
    }
    return ctx.stat({ value: JSON.stringify(counts) });
  }
} satisfies LensDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    const t1 = world.clock.advance(5_000);
    await client.ingest(
      edgeToken,
      hostEnvelope(
        "gateway",
        "g-1",
        t1,
        { "sys.load": 70, "probe.nas_ok": 1 },
        {
          leaseMs: 120_000,
          neighbors: [
            {
              anchors: ["wg:nas-peer"],
              attributes: { "overlay.dns_name": "nas-peer.home.enoki.test" },
            },
            {
              anchors: ["wg:tv-peer"],
              attributes: { "overlay.dns_name": "tv-peer.home.enoki.test" },
            },
          ],
        },
      ),
    );

    const [topo, dir, brief] = await Promise.all([
      request(`/api/topology?include=status&at=${t1}`).then((r) => r.json()),
      request(`/api/nodes?include=status&at=${t1}`).then((r) => r.json()),
      request(`/api/brief?at=${t1}`).then((r) => r.json()),
    ]);
    const topoParsed = topologyWithStatusSchema.parse(topo);
    const dirParsed = nodeDirectoryWithStatusSchema.parse(dir);
    const briefParsed = briefSurfaceSchema.parse(brief);

    const expectedByTitle = new Map([
      ["gateway", "warning"],
      ["nas-peer", "healthy"],
      ["tv-peer", "unmanaged"],
    ]);

    for (const [title, indicator] of expectedByTitle) {
      const tNode = topoParsed.nodes.find((n) => n.title === title)!;
      const dNode = dirParsed.nodes.find((n) => n.title === title)!;
      const bNode = briefParsed.nodes.find((n) => n.title === title)!;
      const fullStatus = nodeStatusFullSchema.parse(
        await (
          await request(`/api/nodes/${tNode.nodeId}/status?at=${t1}`)
        ).json(),
      );
      const partInd = nodeStatusIndicatorSchema.parse(
        await (
          await request(
            `/api/nodes/${tNode.nodeId}/status?part=indicator&at=${t1}`,
          )
        ).json(),
      );
      const detail = nodeSurfaceSchema.parse(
        await (await request(`/api/nodes/${tNode.nodeId}?at=${t1}`)).json(),
      );

      for (const view of [tNode, dNode, bNode, fullStatus, partInd, detail]) {
        assert.equal(view.nodeIndicator, indicator, title);
      }
      if (title === "gateway") {
        assert.equal(tNode.highestAlertSeverity, "warning");
        assert.equal(detail.activeAlerts[0]?.alertId, "gateway-warn");
      }
    }

    const lens = lensResultResponseSchema.parse(
      await (
        await request(`/api/lenses/indicator-summary/result?at=${t1}`)
      ).json(),
    );
    assert.equal(lens.item.status, "available");
    if (lens.item.status === "available" && lens.item.block.kind === "stat") {
      assert.equal(
        lens.item.block.value,
        JSON.stringify({ healthy: 1, unmanaged: 1, warning: 1 }),
      );
    }

    // Re-querying same `at` & writeGeneration must reuse SnapshotCache without new alert evaluations.
    const alertEvalsBefore = logs.filter(
      (e) => e.event === "alert_evaluation",
    ).length;
    await request(`/api/topology?include=status&at=${t1}`);
    await request(`/api/alerts?at=${t1}`);
    const alertEvalsAfter = logs.filter(
      (e) => e.event === "alert_evaluation",
    ).length;
    assert.equal(alertEvalsAfter, alertEvalsBefore);
  });
});

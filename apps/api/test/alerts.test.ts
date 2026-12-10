import assert from "node:assert/strict";
import { it } from "node:test";

import {
  createAlertService,
  createProbeService,
  type CenterLogEvent,
} from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import {
  activeAlertsResponseSchema,
  alertDefinitionResponseSchema,
  alertRevisionResponseSchema,
  briefSurfaceSchema,
  diagnosticsSnapshotSchema,
  lensResultResponseSchema,
  nodeDirectoryWithStatusSchema,
  nodeStatusFullSchema,
  nodeStatusIndicatorSchema,
  nodeSurfaceSchema,
  timelineSurfaceSchema,
  topologyWithStatusSchema,
  workspacePullSchema,
  workspacePushResultSchema,
  type AlertTransitionEvent,
  type ObservationEnvelope,
} from "@enoki/core";
import { openDatabase } from "@enoki/db";
import { compileRuleWorkspace, createRuleSdk } from "@enoki/engine";
import { createScenarioClient } from "@enoki/test-scenarios";

import { createObservability } from "../src/observability.ts";
import { createSnapshotCache } from "../src/snapshot-cache.ts";
import { pushWorkspace } from "../src/workspace.ts";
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

    await client.ingest(
      edgeToken,
      hostEnvelope(
        "router",
        "r-1-duplicate-time",
        t1,
        { "sys.load": 70, "probe.latency": 15 },
        { leaseMs: 120_000 },
      ),
    );
    for (const advance of [30_000, 30_000]) {
      world.clock.advance(advance);
    }
    await client.ingest(edgeToken, {
      ...hostEnvelope(
        "router",
        "unrelated",
        world.clock.now(),
        { "sys.unrelated": 1 },
        { leaseMs: 120_000 },
      ),
      collectorId: "auxiliary",
      output: {
        metrics: [
          { key: "sys.unrelated", kind: "gauge", unit: "count", value: 1 },
        ],
      },
    });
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

    // Two new samples confirm recovery after the threshold changes.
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
      1,
    );
    const tRecovery = world.clock.advance(10_000);
    await client.ingest(
      edgeToken,
      hostEnvelope(
        "router",
        "r-recovery",
        tRecovery,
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
    await createTestWorld({ leaseExpiryGraceMs: 0, now: t0 })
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
              name: "nas-peer",
            },
            {
              anchors: ["wg:tv-peer"],
              name: "tv-peer",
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
              name: "nas-peer",
            },
            {
              anchors: ["wg:tv-peer"],
              name: "tv-peer",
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

void it("reconciles builtin:rule-failed across external failures, partial activations, and immediate rule fixes/deletions", () => {
  let now = Date.UTC(2025, 6, 1);
  const telemetry = createObservability({ now: () => now }, () => {});
  const database = openDatabase(":memory:", () => now);
  try {
    const notifications: AlertTransitionEvent[][] = [];
    const alerts = createAlertService({
      database,
      reportEvaluation: telemetry.alertEvaluationFinished,
      snapshots: telemetry.snapshots,
      onConfirmedLiveTransitions: (events) => notifications.push([...events]),
    });

    const ingestAt = (observerId: string, envId: string, load: number) => {
      const env = hostEnvelope(
        observerId,
        envId,
        now,
        { "sys.load": load },
        { leaseMs: 120_000 },
      );
      database.appendObservations([env], now, undefined, (obs) => {
        alerts.accept(obs, now, false, true);
      });
    };

    ingestAt("primary", "p-0", 10);
    ingestAt("router", "r-0", 10);
    ingestAt("nas", "n-0", 10);

    const pull1 = () => {
      const entries = [...database.readRules(), ...database.readLenses()];
      const hashes: Record<string, string> = {};
      const files: Record<string, string> = {};
      for (const e of entries) {
        hashes[e.path] = e.hash;
        files[e.path] = e.source;
      }
      return { version: 1 as const, hashes, files };
    };

    // Push a custom rule that evaluates cleanly at load=10 and throws at load >= 90 on primary/router.
    const crashOnLoad = (
      title: string,
    ) => `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: ${JSON.stringify(title)},
  evaluate(ctx) {
    if (ctx.self.metric("sys.load") >= 90) {
      throw new Error("sensor exploded");
    }
    return ctx.ok();
  }
} satisfies AlertDefinition;`;

    const state1 = pull1();
    const push1 = pushWorkspace(
      database,
      {
        state: { version: 1, hashes: state1.hashes },
        files: {
          ...state1.files,
          "alerts/crash-a.ts": crashOnLoad("崩坏规则 A"),
        },
        ignoreWarnings: true,
      },
      now,
      telemetry,
      (path, rev) =>
        alerts.activate(
          path,
          rev as Parameters<typeof alerts.activate>[1],
          now,
        ),
    );
    assert.ok("result" in push1);

    // Trigger runtime crash on `primary` and `router`.
    now += 1_000;
    ingestAt("primary", "p-1", 95);
    ingestAt("router", "r-1", 95);
    const active1 = alerts.readActiveAlertsAt(now, now);
    const ruleFailedSubjects1 = active1
      .filter((a) => a.alertId === "builtin:rule-failed")
      .map((a) => [a.subjectTitle, a.reading?.value]);
    assert.deepEqual(
      ruleFailedSubjects1.sort((a, b) =>
        String(a[0]).localeCompare(String(b[0])),
      ),
      [
        ["primary", "crash-a"],
        ["router", "crash-a"],
      ],
    );

    // 1a. Clearing an external failure on global scope must NOT wipe custom node rule failures on `primary` or `router`.
    alerts.recordExternalRuleFailure(
      "notifications.ts",
      undefined,
      "smtp unreachable",
      now,
    );
    assert.ok(
      alerts
        .readActiveAlertsAt(now, now)
        .some(
          (a) =>
            a.alertId === "builtin:rule-failed" &&
            a.subjectNodeId === undefined &&
            a.reading?.value === "notifications.ts",
        ),
    );
    alerts.recordExternalRuleFailure("notifications.ts", undefined, null, now);
    const afterExternalClear = alerts
      .readActiveAlertsAt(now, now)
      .filter((a) => a.alertId === "builtin:rule-failed");
    assert.equal(afterExternalClear.length, 2);
    assert.deepEqual(
      afterExternalClear
        .map((a) => a.subjectTitle ?? "")
        .sort((a, b) => a.localeCompare(b)),
      ["primary", "router"],
    );

    // 1b. Partially activating a second crashing rule `crash-b` on `nas` preserves `primary` and `router`'s `builtin:rule-failed`.
    now += 1_000;
    ingestAt("nas", "n-1", 95);
    const crashBSource = `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "崩坏规则 B",
  evaluate(ctx) {
    if (ctx.self.title === "nas" && ctx.self.metric("sys.load") >= 90) {
      throw new Error("nas exploded");
    }
    return ctx.ok();
  }
} satisfies AlertDefinition;`;
    const compiledB = compileRuleWorkspace(
      createRuleSdk({
        nodeRefs: ["nas", "primary", "router"],
        attributes: new Map(),
        metricKeys: ["sys.load"],
      }),
      new Map([["alerts/crash-b.ts", crashBSource]]),
    );
    assert.ok(compiledB.ok);
    const revB = database.activateRule("alerts/crash-b.ts", now, {
      path: "alerts/crash-b.ts",
      source: crashBSource,
      hash: "crash-b-hash",
      javascript: compiledB.javascript.get("alerts/crash-b.ts")!,
      binding: {
        kind: "alert",
        header: { scope: "node", title: "崩坏规则 B" },
      },
    });
    alerts.activate(
      "alerts/crash-b.ts",
      revB as Parameters<typeof alerts.activate>[1],
      now,
    );

    const active2 = alerts
      .readActiveAlertsAt(now, now)
      .filter((a) => a.alertId === "builtin:rule-failed");
    assert.deepEqual(
      active2
        .map((a) => `${a.subjectTitle}:${a.reading?.value}`)
        .sort((a, b) => a.localeCompare(b)),
      ["nas:crash-a, crash-b", "primary:crash-a", "router:crash-a"],
    );

    // 1c. Partially deleting `crash-b.ts` immediately shrinks `nas` to `crash-a` while fixing `crash-a.ts` via workspace resolves all!
    now += 1_000;
    database.activateRule("alerts/crash-b.ts", now, undefined);
    alerts.activate("alerts/crash-b.ts", undefined, now);
    assert.deepEqual(
      alerts
        .readActiveAlertsAt(now, now)
        .filter((a) => a.alertId === "builtin:rule-failed")
        .map((a) => `${a.subjectTitle}:${a.reading?.value}`)
        .sort((a, b) => a.localeCompare(b)),
      ["nas:crash-a", "primary:crash-a", "router:crash-a"],
    );

    now += 1_000;
    notifications.length = 0;
    const state3 = pull1();
    const push3 = pushWorkspace(
      database,
      {
        state: { version: 1, hashes: state3.hashes },
        files: {
          ...state3.files,
          "alerts/crash-a.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "修复规则 A",
  evaluate(ctx) {
    return ctx.self.metric("sys.load") >= 99 ? ctx.warning() : ctx.ok();
  }
} satisfies AlertDefinition;`,
        },
        ignoreWarnings: true,
      },
      now,
      telemetry,
      (path, rev) =>
        alerts.activate(
          path,
          rev as Parameters<typeof alerts.activate>[1],
          now,
        ),
    );
    assert.ok("result" in push3);
    assert.deepEqual(
      alerts
        .readActiveAlertsAt(now, now)
        .filter((a) => a.alertId === "builtin:rule-failed"),
      [],
    );
    const resolvedNotifs = notifications
      .flat()
      .filter((e) => e.alertId === "builtin:rule-failed" && e.toState === "ok");
    assert.equal(resolvedNotifs.length, 3);
  } finally {
    database.close();
  }
});

void it("processes intermediate !reachesLiveFrontier catchup chunks, advances debounce >= 2 across backfill, notifies converged transitions only, and never poisons lastObservationAt on sweep", () => {
  let now = 1_000;
  const telemetry = createObservability({ now: () => now }, () => {});
  const database = openDatabase(":memory:", () => now);
  try {
    const notifications: AlertTransitionEvent[][] = [];
    const alerts = createAlertService({
      database,
      reportEvaluation: telemetry.alertEvaluationFinished,
      snapshots: telemetry.snapshots,
      onConfirmedLiveTransitions: (events) => notifications.push([...events]),
    });

    const activateRule = (path: string, source: string) => {
      const files: Record<string, string> = { [path]: source };
      const hashes: Record<string, string> = {};
      for (const existing of database.readRules()) {
        if (existing.path === path) {
          hashes[path] = existing.hash;
        } else {
          hashes[existing.path] = existing.hash;
          files[existing.path] = existing.source;
        }
      }
      const res = pushWorkspace(
        database,
        { state: { version: 1, hashes }, files, ignoreWarnings: true },
        now,
        telemetry,
        (p, rev) =>
          alerts.activate(p, rev as Parameters<typeof alerts.activate>[1], now),
      );
      assert.ok("result" in res);
    };

    const baseline = hostEnvelope(
      "edge",
      "e-0",
      1_000,
      { "sys.load": 10 },
      { leaseMs: 100_000 },
    );
    database.appendObservations([baseline], now, undefined, (obs) => {
      alerts.accept(obs, now, false, true);
    });

    activateRule(
      "alerts/high-load.ts",
      `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "负载过高",
  debounce: 2,
  evaluate(ctx) {
    const load = ctx.self.metric("sys.load");
    if (load === undefined) return ctx.unknown();
    return load >= 90 ? ctx.warning({ value: load }) : ctx.ok();
  }
} satisfies AlertDefinition;`,
    );
    notifications.length = 0;

    // 2c. Sweep while disconnected at now = 15_000 must NOT poison lastObservationAt.
    now = 15_000;
    alerts.sweep(now);

    // 2a. Intermediate chunk (`!reachesLiveFrontier`) at acceptedAt = 25_000 with [t=10_000 (95), t=12_000 (96)] followed by recovery chunk [t=20_000 (20)].
    now = 25_000;
    const chunk1 = [
      hostEnvelope(
        "edge",
        "c1-a",
        10_000,
        { "sys.load": 95 },
        { leaseMs: 5_000 },
      ),
      hostEnvelope(
        "edge",
        "c1-b",
        12_000,
        { "sys.load": 96 },
        { leaseMs: 5_000 },
      ),
    ];
    database.appendObservations(chunk1, now, undefined, (obs) => {
      const session = alerts.prepareCatchup(obs, now, false);
      assert.equal(session.totalItems, 2);
      assert.equal(session.reachesLiveFrontier, false);
      while (!session.isDone()) session.runNextSlice(1);
    });
    // Intermediate chunk must NOT notify liveListener yet.
    assert.equal(notifications.length, 0);
    // Intermediate chunk DID record the debounced historical warning at t=12_000!
    const historyAfterChunk1 = database.readTransitionTimelineEntries(
      0,
      now,
      50,
    );
    assert.ok(
      historyAfterChunk1.some(
        (e) =>
          "alertKey" in e &&
          e.alertKey === "alerts/high-load.ts" &&
          e.observedAt === 12_000 &&
          e.toState === "warning",
      ),
    );

    const chunk2Recovery = [
      hostEnvelope(
        "edge",
        "c2-ok-1",
        20_000,
        { "sys.load": 20 },
        { leaseMs: 20_000 },
      ),
      hostEnvelope(
        "edge",
        "c2-ok-2",
        22_000,
        { "sys.load": 20 },
        { leaseMs: 20_000 },
      ),
    ];
    database.appendObservations(chunk2Recovery, now, undefined, (obs) => {
      const session = alerts.prepareCatchup(obs, now, true);
      while (!session.isDone()) session.runNextSlice(10);
    });
    // Already-recovered historical incident must emit 0 live notifications on convergence.
    assert.equal(notifications.length, 0);

    // 2b. Multi-envelope backfill [t=30_000 (95), t=40_000 (96)] arriving at acceptedAt=40_050 confirms debounce: 2 AND fires 1 live notification!
    now = 40_050;
    const batch2b = [
      hostEnvelope(
        "edge",
        "b2-1",
        30_000,
        { "sys.load": 95 },
        { leaseMs: 20_000 },
      ),
      hostEnvelope(
        "edge",
        "b2-2",
        40_000,
        { "sys.load": 96 },
        { leaseMs: 20_000 },
      ),
    ];
    database.appendObservations(batch2b, now, undefined, (obs) => {
      const session = alerts.prepareCatchup(obs, now, true);
      while (!session.isDone()) session.runNextSlice(2);
    });
    const loadNotifs = notifications
      .flat()
      .filter((e) => e.alertKey === "alerts/high-load.ts");
    assert.equal(loadNotifs.length, 1);
    assert.equal(loadNotifs[0]?.fromState, "ok");
    assert.equal(loadNotifs[0]?.toState, "warning");
    assert.ok(
      alerts
        .readActiveAlertsAt(now, now)
        .some(
          (a) =>
            a.alertKey === "alerts/high-load.ts" && a.severity === "warning",
        ),
    );

    // 2c verify backfill at t=45_000 still works after a sweep at now=80_000!
    now = 80_000;
    alerts.sweep(now);
    notifications.length = 0;
    now = 90_000;
    const backfillRecoveryAfterSweep = [
      hostEnvelope(
        "edge",
        "r-after-sweep-1",
        45_000,
        { "sys.load": 15 },
        { leaseMs: 100_000 },
      ),
      hostEnvelope(
        "edge",
        "r-after-sweep-2",
        50_000,
        { "sys.load": 15 },
        { leaseMs: 100_000 },
      ),
    ];
    database.appendObservations(
      backfillRecoveryAfterSweep,
      now,
      undefined,
      (obs) => {
        const session = alerts.prepareCatchup(obs, now, true);
        while (!session.isDone()) session.runNextSlice(2);
      },
    );
    const recoveredNotifs = notifications
      .flat()
      .filter((e) => e.alertKey === "alerts/high-load.ts");
    assert.equal(recoveredNotifs.length, 1);
    assert.equal(recoveredNotifs[0]?.toState, "ok");

    // Same-batch blip (`debounce: 1`): warning then ok in one batch emits 0 live notifications while preserving historical timeline.
    activateRule(
      "alerts/blip-immediate.ts",
      `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "瞬时抖动",
  debounce: 1,
  evaluate(ctx) {
    const load = ctx.self.metric("sys.load");
    if (load === undefined) return ctx.unknown();
    return load >= 90 ? ctx.critical({ value: load }) : ctx.ok();
  }
} satisfies AlertDefinition;`,
    );
    notifications.length = 0;
    now = 120_000;
    const blipBatch = [
      hostEnvelope(
        "edge",
        "blip-1",
        100_000,
        { "sys.load": 98 },
        { leaseMs: 10_000 },
      ),
      hostEnvelope(
        "edge",
        "blip-2",
        110_000,
        { "sys.load": 25 },
        { leaseMs: 20_000 },
      ),
    ];
    database.appendObservations(blipBatch, now, undefined, (obs) => {
      const session = alerts.prepareCatchup(obs, now, true);
      while (!session.isDone()) session.runNextSlice(2);
    });
    assert.equal(notifications.length, 0);
    const blipTimeline = database.readTransitionTimelineEntries(0, now, 50);
    assert.ok(
      blipTimeline.some(
        (e) =>
          "alertKey" in e &&
          e.alertKey === "alerts/blip-immediate.ts" &&
          e.observedAt === 100_000 &&
          e.toState === "critical",
      ),
    );
    assert.ok(
      blipTimeline.some(
        (e) =>
          "alertKey" in e &&
          e.alertKey === "alerts/blip-immediate.ts" &&
          e.observedAt === 110_000 &&
          e.toState === "ok",
      ),
    );
  } finally {
    database.close();
  }
});

void it("activates probes before alerts on HTTP push, propagates probe updates/deletions to dependent alerts, and bypasses SnapshotCache while inside transact()", async () => {
  // 3b. Direct unit proof: SnapshotCache bypasses stale pre-transaction entry when database.isWriting() === true.
  {
    const now = Date.UTC(2025, 7, 1);
    const telemetry = createObservability({ now: () => now }, () => {});
    const database = openDatabase(":memory:", () => now);
    const cache = createSnapshotCache();
    try {
      const probes = createProbeService(
        database,
        telemetry.probeEvaluationFinished,
        cache,
      );
      const alerts = createAlertService({
        database,
        probes,
        reportEvaluation: telemetry.alertEvaluationFinished,
        snapshots: cache,
      });
      const env = hostEnvelope(
        "n1",
        "e1",
        now,
        { "probe.ok": 0 },
        { leaseMs: 60_000 },
      );
      database.appendObservations([env], now, undefined, (obs) => {
        probes.accept(obs, now, false, true);
        alerts.accept(obs, now, false, true);
      });
      // Warm cache at committed generation.
      assert.deepEqual(alerts.readActiveAlertsAt(now, now), []);
      assert.equal(database.isWriting(), false);

      database.transact(() => {
        assert.equal(database.isWriting(), true);
        const pushRes = pushWorkspace(
          database,
          {
            state: { version: 1, hashes: {} },
            files: {
              "alerts/p-alert.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "探针告警",
  evaluate(ctx) {
    const p = ctx.probes().find((item) => item.id === "link-check");
    return p?.state === "down" ? ctx.critical({ value: "down" }) : ctx.ok();
  }
} satisfies AlertDefinition;`,
              "probes/link-check.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Link Check",
  source: "n1",
  ttlSeconds: 60,
  evaluate(ctx) {
    return ctx.self.metric("probe.ok") === 1 ? ctx.up() : ctx.down();
  }
} satisfies ProbeDefinition;`,
            },
            ignoreWarnings: true,
          },
          now,
          telemetry,
          (path, rev) => {
            if (path.startsWith("probes/")) {
              probes.activate(
                path,
                rev as Parameters<typeof probes.activate>[1],
                now,
              );
            } else if (path.startsWith("alerts/")) {
              alerts.activate(
                path,
                rev as Parameters<typeof alerts.activate>[1],
                now,
              );
            }
          },
          undefined,
          (changed) => {
            if ([...changed].some((p) => p.startsWith("probes/"))) {
              alerts.reconcileProbeDependents(now, changed);
            }
          },
        );
        assert.ok("result" in pushRes);
        // Inside uncommitted transaction, readActiveAlertsAt MUST see the new probe + alert rather than cached empty [].
        const midTxAlerts = alerts.readActiveAlertsAt(now, now);
        assert.equal(midTxAlerts.length, 1);
        assert.equal(midTxAlerts[0]?.alertId, "p-alert");
      });
    } finally {
      database.close();
    }
  }

  // 3a. HTTP /api/workspace/push: alert key before probe key activates probe first, and later probe update/delete reconciles alert immediately.
  const t0 = Date.UTC(2025, 7, 2);
  await (
    await createTestWorld({ now: t0 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken } = await client.issueEdgeToken("gateway");
    await client.ingest(
      edgeToken,
      hostEnvelope(
        "gateway",
        "g0",
        t0,
        { "probe.latency": 120 },
        { leaseMs: 120_000 },
      ),
    );
    const pull1 = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const push1 = await request("/api/workspace/push", "POST", {
      state: pull1.state,
      // Explicitly place `alerts/*` before `probes/*` in object key order!
      files: {
        ...pull1.files,
        "alerts/z-latency.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "延迟告警",
  evaluate(ctx) {
    const p = ctx.probes().find((item) => item.id === "lat");
    return p === undefined ? ctx.unknown() : p.state === "down" ? ctx.critical({ value: "down" }) : ctx.ok();
  }
} satisfies AlertDefinition;`,
        "probes/lat.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Latency",
  source: "gateway",
  ttlSeconds: 60,
  evaluate(ctx) {
    return (ctx.self.metric("probe.latency") ?? 0) > 100 ? ctx.down() : ctx.up();
  }
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(push1.status, 200, await push1.clone().text());
    const active1 = activeAlertsResponseSchema.parse(
      await (await request("/api/alerts")).json(),
    );
    assert.equal(active1.alerts.length, 1);
    assert.equal(active1.alerts[0]?.alertId, "z-latency");

    // Update ONLY `probes/lat.ts` (relax threshold to > 200 -> probe flips to `up`) -> alert resolves immediately!
    world.clock.advance(1_000);
    const pull2 = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const push2 = await request("/api/workspace/push", "POST", {
      state: pull2.state,
      files: {
        ...pull2.files,
        "probes/lat.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Latency",
  source: "gateway",
  ttlSeconds: 60,
  evaluate(ctx) {
    return (ctx.self.metric("probe.latency") ?? 0) > 200 ? ctx.down() : ctx.up();
  }
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(push2.status, 200);
    assert.deepEqual(
      activeAlertsResponseSchema.parse(
        await (await request("/api/alerts")).json(),
      ).alerts,
      [],
    );

    // Flip probe back to `down`, then delete ONLY `probes/lat.ts` -> dependent alert resolves to `unknown` (cleared)!
    world.clock.advance(1_000);
    const pull3 = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    await request("/api/workspace/push", "POST", {
      state: pull3.state,
      files: {
        ...pull3.files,
        "probes/lat.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Latency",
  source: "gateway",
  ttlSeconds: 60,
  evaluate(ctx) {
    return (ctx.self.metric("probe.latency") ?? 0) > 50 ? ctx.down() : ctx.up();
  }
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(
      activeAlertsResponseSchema.parse(
        await (await request("/api/alerts")).json(),
      ).alerts.length,
      1,
    );

    world.clock.advance(1_000);
    const pull4 = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const { "probes/lat.ts": _deletedProbe, ...filesWithoutProbe } =
      pull4.files;
    const push4 = await request("/api/workspace/push", "POST", {
      state: pull4.state,
      files: filesWithoutProbe,
    });
    assert.equal(push4.status, 200);
    assert.deepEqual(
      activeAlertsResponseSchema.parse(
        await (await request("/api/alerts")).json(),
      ).alerts,
      [],
    );
  });
});

void it("honors sub-30s lease/TTL expiries on sweep, reflects fresh readings & expired custom rules before sweep, fixes historical activeSince, and suppresses non-active timeline noise", async () => {
  // 4a. Sub-30s lease & alert ttlSeconds trigger sweep immediately on expiry.
  {
    let now = 10_000;
    const telemetry = createObservability({ now: () => now }, () => {});
    const database = openDatabase(":memory:", () => now);
    try {
      const notifs: AlertTransitionEvent[][] = [];
      const alerts = createAlertService({
        database,
        reportEvaluation: telemetry.alertEvaluationFinished,
        snapshots: telemetry.snapshots,
        onConfirmedLiveTransitions: (events) => notifs.push([...events]),
      });
      const env = hostEnvelope(
        "short",
        "s-0",
        now,
        { "sys.load": 90 },
        { leaseMs: 10_000 },
      );
      database.appendObservations([env], now, undefined, (obs) => {
        alerts.accept(obs, now, false, true);
      });
      const push = pushWorkspace(
        database,
        {
          state: { version: 1, hashes: {} },
          files: {
            "alerts/short-ttl.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "短 TTL 告警",
  ttlSeconds: 4,
  evaluate(ctx) {
    const v = ctx.self.metric("sys.load");
    return v === undefined ? ctx.unknown() : v >= 80 ? ctx.warning({ value: v }) : ctx.ok();
  }
} satisfies AlertDefinition;`,
          },
          ignoreWarnings: true,
        },
        now,
        telemetry,
        (path, rev) =>
          alerts.activate(
            path,
            rev as Parameters<typeof alerts.activate>[1],
            now,
          ),
      );
      assert.ok("result" in push);
      alerts.sweep(now);
      notifs.length = 0;

      // Advance only +4_001ms (< 30s): TTL=4s alert must transition to unknown on sweep!
      now = 14_001;
      alerts.sweep(now);
      assert.ok(
        !notifs
          .flat()
          .some((e) => e.alertId === "short-ttl" && e.toState === "unknown"),
      );

      // Advance to +10_000ms (still only 10s total, < 30s since initial sweep!): 10s node lease expires -> builtin:node-offline fires!
      notifs.length = 0;
      now = 20_000;
      alerts.sweep(now);
      assert.ok(
        notifs
          .flat()
          .some(
            (e) =>
              e.alertId === "builtin:node-offline" && e.toState === "critical",
          ),
      );
    } finally {
      database.close();
    }
  }

  // 4b + 4c + 5a + 5b via full HTTP world & timeline.
  const t0 = 1_000_000;
  await (
    await createTestWorld({ leaseExpiryGraceMs: 0, now: t0 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken: srvToken } = await client.issueEdgeToken("srv");
    const { edgeToken: laptopToken } = await client.issueEdgeToken("laptop");

    await client.ingest(
      srvToken,
      hostEnvelope(
        "srv",
        "srv-0",
        t0,
        { "sys.load": 65, "sys.temp": 30 },
        { leaseMs: 5_000 },
      ),
    );
    await client.ingest(
      laptopToken,
      hostEnvelope(
        "laptop",
        "lap-0",
        t0,
        { "sys.load": 20, "sys.temp": 30 },
        { leaseMs: 5_000, attributes: { "sys.lifecycle": "ephemeral" } },
      ),
    );

    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const pushed = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "alerts/load-ttl.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "CPU 负载",
  ttlSeconds: 3,
  evaluate(ctx) {
    const v = ctx.self.metric("sys.load");
    if (v === undefined) return ctx.unknown();
    return v >= 50 ? ctx.warning({ value: v }) : ctx.ok();
  }
} satisfies AlertDefinition;`,
        "alerts/debounce-blip.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "防抖瞬断",
  debounce: 2,
  evaluate(ctx) {
    const v = ctx.self.metric("sys.temp");
    if (v === undefined) return ctx.unknown();
    return v >= 80 ? ctx.critical({ value: v }) : ctx.ok();
  }
} satisfies AlertDefinition;`,
      },
      ignoreWarnings: true,
    });
    assert.equal(pushed.status, 200);

    // 4b: At t0+1_000 (1_001_000), ingest load=88 (same severity `warning`, reading updates 65 -> 88), then clock advances to +1_005!
    const tReading2 = world.clock.advance(1_000);
    await client.ingest(
      srvToken,
      hostEnvelope(
        "srv",
        "srv-1",
        tReading2,
        { "sys.load": 88 },
        { leaseMs: 5_000 },
      ),
    );
    world.clock.advance(5);
    const liveAlerts = activeAlertsResponseSchema.parse(
      await (await request("/api/alerts")).json(),
    );
    const histLagAlerts = activeAlertsResponseSchema.parse(
      await (await request(`/api/alerts?at=${tReading2}`)).json(),
    );
    assert.equal(
      liveAlerts.alerts.find((a) => a.alertId === "load-ttl")?.reading?.value,
      88,
    );
    assert.equal(
      histLagAlerts.alerts.find((a) => a.alertId === "load-ttl")?.reading
        ?.value,
      88,
    );

    // Advance past ttlSeconds=3 (+3_100ms, total < 30s sweep!) -> expired `load-ttl` must vanish immediately on live & cached requests!
    world.clock.advance(3_100);
    assert.equal(
      activeAlertsResponseSchema
        .parse(await (await request("/api/alerts")).json())
        .alerts.some((a) => a.alertId === "load-ttl"),
      false,
    );

    // 4c & 5a: Lease for `srv` (alwaysOn) and `laptop` (ephemeral) expired at t0+6_000!
    // Trigger outage #1 on `srv` cleanly via clock advance (>= 6_000).
    const outage1At = world.clock.advance(2_000);
    assert.ok(
      activeAlertsResponseSchema
        .parse(await (await request("/api/alerts")).json())
        .alerts.some(
          (a) =>
            a.alertId === "builtin:node-offline" && a.subjectTitle === "srv",
        ),
    );
    // Advance past sweep interval (35s) so outage #1 is swept and recorded, then recover `srv` and `laptop` briefly, then outage #2!
    world.clock.advance(35_000);
    const recAt = world.clock.advance(1_000);
    await client.ingest(
      srvToken,
      hostEnvelope(
        "srv",
        "srv-rec",
        recAt,
        { "sys.load": 10 },
        { leaseMs: 4_000 },
      ),
    );
    await client.ingest(
      laptopToken,
      hostEnvelope(
        "laptop",
        "lap-rec",
        recAt,
        { "sys.load": 10 },
        { leaseMs: 4_000, attributes: { "sys.lifecycle": "ephemeral" } },
      ),
    );
    const outage2QueryAt = world.clock.advance(5_000);
    world.clock.advance(2_000);

    const histOutage2 = activeAlertsResponseSchema.parse(
      await (await request(`/api/alerts?at=${outage2QueryAt}`)).json(),
    );
    const srvOffline2 = histOutage2.alerts.find(
      (a) => a.alertId === "builtin:node-offline" && a.subjectTitle === "srv",
    );
    assert.ok(srvOffline2);
    assert.equal(srvOffline2.activeSince, outage2QueryAt);
    assert.notEqual(srvOffline2.activeSince, outage1At);

    // 5a + 5b: `laptop` (ephemeral asleep <-> up) and `debounce-blip` single high sample then ok must emit 0 alert transitions!
    const tBlip1 = world.clock.advance(1_000);
    await client.ingest(
      srvToken,
      hostEnvelope(
        "srv",
        "srv-blip-1",
        tBlip1,
        { "sys.load": 10, "sys.temp": 95 },
        { leaseMs: 20_000 },
      ),
    );
    const tBlip2 = world.clock.advance(1_000);
    await client.ingest(
      srvToken,
      hostEnvelope(
        "srv",
        "srv-blip-2",
        tBlip2,
        { "sys.load": 10, "sys.temp": 40 },
        { leaseMs: 20_000 },
      ),
    );

    const timeline = timelineSurfaceSchema.parse(
      await (
        await request(`/api/timeline?from=${t0}&at=${tBlip2}&limit=100`)
      ).json(),
    );
    assert.equal(
      timeline.events.some(
        (e) =>
          e.kind === "transitionEvent" &&
          "alertId" in e &&
          e.alertId === "debounce-blip",
      ),
      false,
    );
    // Also explicitly assert zero transitions of ANY kind for the ephemeral laptop's offline/asleep transitions.
    const laptopNode = nodeDirectoryWithStatusSchema
      .parse(await (await request("/api/nodes?include=status")).json())
      .nodes.find((n) => n.title === "laptop")!;
    assert.equal(
      timeline.events.filter(
        (e) =>
          e.kind === "transitionEvent" &&
          "alertId" in e &&
          e.subjectNodeId === laptopNode.nodeId,
      ).length,
      0,
    );
  });
});

void it("skips reading/evaluating probes during evaluatePass when no evaluated alert depends on probes (Optional #3)", () => {
  let now = Date.UTC(2025, 8, 1);
  const logs: CenterLogEvent[] = [];
  const telemetry = createObservability({ now: () => now }, (e) =>
    logs.push(e),
  );
  const database = openDatabase(":memory:", () => now);
  try {
    const probes = createProbeService(
      database,
      telemetry.probeEvaluationFinished,
      telemetry.snapshots,
    );
    const alerts = createAlertService({
      database,
      probes,
      reportEvaluation: telemetry.alertEvaluationFinished,
      snapshots: telemetry.snapshots,
    });
    const env = hostEnvelope(
      "n1",
      "e1",
      now,
      { "sys.load": 10, "probe.ok": 1 },
      { leaseMs: 60_000 },
    );
    database.appendObservations([env], now, undefined, (obs) => {
      probes.accept(obs, now, false, true);
      alerts.accept(obs, now, false, true);
    });
    const push = pushWorkspace(
      database,
      {
        state: { version: 1, hashes: {} },
        files: {
          "probes/p.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "P",
  source: "n1",
  ttlSeconds: 60,
  evaluate(ctx) {
    return ctx.self.metric("probe.ok") === 1 ? ctx.up() : ctx.down();
  }
} satisfies ProbeDefinition;`,
          "alerts/no-probe.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "No Probe",
  evaluate(ctx) {
    return (ctx.self.metric("sys.load") ?? 0) > 80 ? ctx.warning() : ctx.ok();
  }
} satisfies AlertDefinition;`,
        },
        ignoreWarnings: true,
      },
      now,
      telemetry,
      (path, rev) => {
        if (path.startsWith("probes/"))
          probes.activate(
            path,
            rev as Parameters<typeof probes.activate>[1],
            now,
          );
        else
          alerts.activate(
            path,
            rev as Parameters<typeof alerts.activate>[1],
            now,
          );
      },
    );
    assert.ok("result" in push);

    // Advance past probe cache validity / sweep and run alert sweep without probe sweep: zero extra probe_evaluation logs from alert evaluatePass!
    now += 120_000;
    const probeEvalsBefore = logs.filter(
      (e) => e.event === "probe_evaluation",
    ).length;
    alerts.sweep(now);
    const probeEvalsAfter = logs.filter(
      (e) => e.event === "probe_evaluation",
    ).length;
    assert.equal(probeEvalsAfter, probeEvalsBefore);
  } finally {
    database.close();
  }
});

void it("reevaluates probe-based alerts only when their probe has an input or expiry event", async () => {
  await (
    await createTestWorld({ leaseExpiryGraceMs: 0 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken } = await client.issueEdgeToken("n1");
    const start = world.clock.now();
    await client.ingest(
      edgeToken,
      hostEnvelope(
        "n1",
        "base",
        start,
        { "audit.short": 1, "audit.long": 1 },
        { leaseMs: 600_000 },
      ),
    );
    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const files = { ...pulled.files };
    for (const [id, ttl] of [
      ["short", 100],
      ["long", 600],
    ] as const) {
      files[`probes/${id}.ts`] =
        `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "${id}", source: "n1", ttlSeconds: ${ttl},
  evaluate(ctx) {
    return ctx.self.metric("audit.${id}") === 1 ? ctx.up() : ctx.down();
  }
} satisfies ProbeDefinition;`;
      files[`alerts/${id}.ts`] =
        `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global", title: "${id}",
  evaluate(ctx) {
    return ctx.probe("${id}").state === "up" ? ctx.ok() : ctx.unknown();
  }
} satisfies AlertDefinition;`;
    }
    const pushed = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());

    const calls = async () => {
      const { entries } = diagnosticsSnapshotSchema.parse(
        await (await request("/api/diagnostics")).json(),
      );
      return new Map(
        entries
          .filter((entry) => entry.category === "rule")
          .map(({ key, stats }) => [key, stats.calls]),
      );
    };
    const before = await calls();
    assert.equal(before.size, 4);
    for (let sweep = 0; sweep < 3; sweep++) {
      world.clock.advance(30_000);
      assert.deepEqual(await calls(), before);
    }
    await client.ingest(
      edgeToken,
      hostEnvelope(
        "n1",
        "unrelated",
        world.clock.now(),
        { "audit.unrelated": 1 },
        { leaseMs: 600_000 },
      ),
    );
    assert.deepEqual(await calls(), before);

    world.clock.advance(10_001);
    const expired = await calls();
    assert.ok(
      (expired.get("probe:probes/short.ts") ?? 0) >
        (before.get("probe:probes/short.ts") ?? 0),
    );
    assert.equal(
      expired.get("alert:alerts/short.ts"),
      (before.get("alert:alerts/short.ts") ?? 0) + 1,
    );
    assert.equal(
      expired.get("probe:probes/long.ts"),
      before.get("probe:probes/long.ts"),
    );
    assert.equal(
      expired.get("alert:alerts/long.ts"),
      before.get("alert:alerts/long.ts"),
    );
    world.clock.advance(30_000);
    assert.deepEqual(await calls(), expired);
  });
});

void it("surfaces subjectless global critical alerts and global builtin:rule-failed in GET /api/brief", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const t0 = world.clock.now();
    const { edgeToken } = await client.issueEdgeToken("gateway");
    await client.ingest(
      edgeToken,
      hostEnvelope("gateway", "g-global", t0, { "sys.load": 15 }),
    );

    const pull = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const pushed = await request("/api/workspace/push", "POST", {
      state: pull.state,
      files: {
        ...pull.files,
        "alerts/global-outage.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "Global WAN Outage",
  evaluate(ctx) {
    return ctx.critical({ value: "wan-down" });
  }
} satisfies AlertDefinition;`,
        "alerts/load-spike.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Load Spike",
  evaluate(ctx) {
    return ctx.self.metric("sys.load") >= 50
      ? ctx.critical({ value: ctx.self.metric("sys.load") })
      : ctx.ok();
  }
} satisfies AlertDefinition;`,
        "notifications.ts": `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (ctx.event.alertId === "load-spike" && ctx.event.toState === "critical") {
      throw new Error("global brief policy crash");
    }
    return { sinks: [] };
  }
} satisfies NotificationPolicyDefinition;`,
      },
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());

    const t1 = world.clock.advance(5_000);
    await client.ingest(
      edgeToken,
      hostEnvelope("gateway", "g-global-crit", t1, { "sys.load": 95 }),
    );

    for (const query of ["", `?at=${t1}`]) {
      const brief = briefSurfaceSchema.parse(
        await (await request(`/api/brief${query}`)).json(),
      );
      const outage = brief.activeAlerts.find(
        (alert) => alert.alertId === "global-outage",
      );
      assert.ok(outage, `Missing global-outage in /api/brief${query}`);
      assert.equal(outage.scope, "global");
      assert.equal(outage.severity, "critical");
      assert.equal(outage.subjectNodeId, undefined);
      assert.deepEqual(outage.reading, { value: "wan-down" });

      const ruleFailed = brief.activeAlerts.find(
        (alert) => alert.alertId === "builtin:rule-failed",
      );
      assert.ok(
        ruleFailed,
        `Missing global builtin:rule-failed in /api/brief${query}`,
      );
      assert.equal(ruleFailed.scope, "global");
      assert.equal(ruleFailed.severity, "warning");
      assert.equal(ruleFailed.subjectNodeId, undefined);
      assert.match(String(ruleFailed.reading?.value), /notifications\.ts/u);
    }
  });
});

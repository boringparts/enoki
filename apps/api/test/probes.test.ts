import assert from "node:assert/strict";
import { it } from "node:test";

import { createProbeService, type ProbeService } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import {
  diagnosticsSnapshotSchema,
  lensUnits,
  probeAvailabilityDetailSchema,
  probeCatalogResponseSchema,
  probeDefinitionResponseSchema,
  probeEvaluationsResponseSchema,
  probeHistoryResponseSchema,
  probeResultResponseSchema,
  probeResultsCollectionSchema,
  probeRevisionResponseSchema,
  timelineSurfaceSchema,
  topologyGraphSchema,
  topologyLinksResponseSchema,
  topologyWithProbeLinksSchema,
  topologyWithStatusAndProbeLinksSchema,
  workspacePullSchema,
  workspacePushResultSchema,
  type ObservationEnvelope,
} from "@enoki/core";
import { createScenarioClient } from "@enoki/test-scenarios";

import { centerRequest } from "./center.ts";

function probeEnvelope(
  observerId: string,
  envelopeId: string,
  observedAt: number,
  options: {
    leaseMs?: number;
    collectorId?: string;
    ip?: string;
    rttMs?: number;
    serviceUp?: boolean;
  } = {},
): ObservationEnvelope {
  return {
    observerId,
    collectorId: options.collectorId ?? "builtin:system",
    collectorVersion: "1",
    envelopeId,
    observedAt,
    leaseMs: options.leaseMs ?? 120_000,
    output: {
      topology: { anchors: [`wg:${observerId}`] },
      attributes: {
        "sys.hostname": observerId,
        ...(options.ip === undefined ? {} : { "egress.ai.ip": options.ip }),
        ...(options.serviceUp === undefined
          ? {}
          : { "service.up": options.serviceUp }),
      },
      ...(options.rttMs === undefined
        ? {}
        : {
            metrics: [
              {
                key: "egress.ai.rtt_ms",
                kind: "gauge",
                unit: "ms",
                value: options.rttMs,
              },
            ],
          }),
    },
  };
}

void it("supports local probes without topology links, cross-end node/address probes with probeLinks and blackbox materialization, and probe telemetry", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const t0 = world.clock.now();

    const { edgeToken: forestToken } = await client.issueEdgeToken("forest");
    const { edgeToken: bandToken } = await client.issueEdgeToken("band-1");

    await client.ingest(
      forestToken,
      probeEnvelope("forest", "f-0", t0, {
        ip: "174.137.58.162",
        rttMs: 42,
        serviceUp: true,
      }),
    );
    await client.ingest(
      bandToken,
      probeEnvelope("band-1", "b-0", t0, { serviceUp: true }),
    );

    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    assert.match(pulled.tsconfig, /"probes\/\*\.ts"/u);

    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/local-svc.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Local Service",
  source: "forest",
  evaluate(ctx) {
    return ctx.self.attr("service.up")
      ? ctx.up()
      : ctx.down({ value: "down" });
  },
} satisfies ProbeDefinition;`,
        "probes/ai-egress.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "AI Egress",
  source: "forest",
  target: { node: "band-1" },
  ttlSeconds: 60,
  evaluate(ctx) {
    const ip = ctx.source.attr("egress.ai.ip");
    const rtt = ctx.self.metric("egress.ai.rtt_ms");
    if (ip !== "174.137.58.162") return ctx.down(typeof ip === "string" ? { value: ip } : undefined);
    return ctx.up({ value: rtt, unit: ctx.units.duration });
  },
} satisfies ProbeDefinition;`,
        "probes/blackbox-vip.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "External VIP",
  source: "forest",
  target: { address: "203.0.113.99" },
  evaluate(ctx) {
    return ctx.self.attr("service.up") ? { state: "up" } : { state: "down" };
  },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());
    const pushBody = workspacePushResultSchema.parse(await push.json());
    assert.equal(pushBody.changes.length, 3);
    for (const change of pushBody.changes) {
      assert.ok(change.measurement.steps > 0);
      assert.ok(change.measurement.durationMs >= 0);
    }

    // Base /api/topology omits probeLinks while still materializing blackbox address-* target node.
    const baseTopo = topologyGraphSchema.parse(
      await (await request(`/api/topology?at=${t0}`)).json(),
    );
    assert.equal("probeLinks" in baseTopo, false);
    const blackbox = baseTopo.nodes.find((n) =>
      n.nodeId.startsWith("address-"),
    );
    assert.ok(blackbox, "expected unmanaged blackbox address node");

    // include=probeLinks returns only cross-end probes (ai-egress, blackbox-vip), NOT local-svc.
    const withLinks = topologyWithProbeLinksSchema.parse(
      await (await request(`/api/topology?at=${t0}&include=probeLinks`)).json(),
    );
    assert.deepEqual(withLinks.probeLinks.map((l) => l.linkId).sort(), [
      "probe:ai-egress",
      "probe:blackbox-vip",
    ]);

    const withStatusAndLinks = topologyWithStatusAndProbeLinksSchema.parse(
      await (
        await request(`/api/topology?at=${t0}&include=status,probeLinks`)
      ).json(),
    );
    assert.equal(withStatusAndLinks.probeLinks.length, 2);

    // /api/topology/links?kind=probe returns probe links; local probe linkId returns 404.
    const probeLinksRes = topologyLinksResponseSchema.parse(
      await (await request(`/api/topology/links?at=${t0}&kind=probe`)).json(),
    );
    assert.equal(probeLinksRes.links.length, 2);
    assert.equal(
      (
        await request(
          `/api/topology/links/${encodeURIComponent("probe:local-svc")}?at=${t0}`,
        )
      ).status,
      404,
    );

    const diag = diagnosticsSnapshotSchema.parse(
      await (await request("/api/diagnostics")).json(),
    );
    const probeDiag = diag.entries.find(
      (entry) =>
        entry.category === "rule" &&
        entry.ruleKind === "probe" &&
        entry.ruleId === "probes/ai-egress.ts",
    );
    assert.ok(probeDiag);
    assert.ok(probeDiag.stats.calls > 0);
    assert.ok(probeDiag.stats.steps.total > 0);
  });
});

void it("evaluates up/down/unknown with ProgrammaticReading, respects provenance-lease and tighter ttlSeconds, and replays revisions at historical at", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const t0 = world.clock.now();

    const { edgeToken } = await client.issueEdgeToken("forest");
    await client.ingest(
      edgeToken,
      probeEnvelope("forest", "e-0", t0, {
        leaseMs: 120_000,
        ip: "174.137.58.162",
        rttMs: 25,
      }),
    );

    const pulled1 = await (await request("/api/workspace/pull")).json();
    const push1 = await request("/api/workspace/push", "POST", {
      state: pulled1.state,
      files: {
        ...pulled1.files,
        "probes/egress.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "AI Egress",
  source: "forest",
  ttlSeconds: 60,
  evaluate(ctx) {
    const ip = ctx.self.attr("egress.ai.ip");
    const rtt = ctx.self.metric("egress.ai.rtt_ms");
    if (ip !== "174.137.58.162") return ctx.down({ value: String(ip) });
    return ctx.up({ value: rtt, unit: ctx.units.duration });
  },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(push1.status, 200);

    // At t0: UP with duration reading.
    const resAt0 = probeResultResponseSchema.parse(
      await (await request(`/api/probes/egress/result?at=${t0}`)).json(),
    );
    assert.equal(resAt0.status, "evaluated");
    if (resAt0.status === "evaluated") {
      assert.deepEqual(resAt0.verdict, {
        state: "up",
        reading: { value: 25, unit: lensUnits.duration },
      });
    }

    // At t0 + 40s: DOWN when new envelope fails contract.
    const t40 = t0 + 40_000;
    world.clock.advance(40_000);
    await client.ingest(
      edgeToken,
      probeEnvelope("forest", "e-40", t40, {
        leaseMs: 120_000,
        ip: "1.2.3.4",
        rttMs: 90,
      }),
    );
    const resAt40 = probeResultResponseSchema.parse(
      await (await request(`/api/probes/egress/result?at=${t40}`)).json(),
    );
    assert.equal(resAt40.status, "evaluated");
    if (resAt40.status === "evaluated") {
      assert.deepEqual(resAt40.verdict, {
        state: "down",
        reading: { value: "1.2.3.4" },
      });
    }

    // At t40 + 70s (> tighter ttlSeconds: 60, though < 120s lease): short-circuits to UNKNOWN!
    const t110 = t40 + 70_000;
    world.clock.advance(70_000);
    const resAt110 = probeResultResponseSchema.parse(
      await (await request(`/api/probes/egress/result?at=${t110}`)).json(),
    );
    assert.equal(resAt110.status, "evaluated");
    if (resAt110.status === "evaluated") {
      assert.deepEqual(resAt110.verdict, { state: "unknown" });
    }

    // Revision 2 at t110 changes accepted IP to "1.2.3.4" and drops ttlSeconds (so 120s lease applies).
    const pulled2 = await (await request("/api/workspace/pull")).json();
    const push2 = await request("/api/workspace/push", "POST", {
      state: pulled2.state,
      files: {
        ...pulled2.files,
        "probes/egress.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "AI Egress v2",
  source: "forest",
  evaluate(ctx) {
    const ip = ctx.self.attr("egress.ai.ip");
    const rtt = ctx.self.metric("egress.ai.rtt_ms");
    if (ip !== "1.2.3.4") return ctx.down({ value: String(ip) });
    return ctx.up({ value: rtt, unit: ctx.units.percent });
  },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(push2.status, 200);

    // At t110: revision 2 is active and 120s lease covers t40 (70s old) -> UP!
    const resRev2 = probeResultResponseSchema.parse(
      await (await request(`/api/probes/egress/result?at=${t110}`)).json(),
    );
    assert.equal(resRev2.status, "evaluated");
    if (resRev2.status === "evaluated") {
      assert.equal(resRev2.name, "AI Egress v2");
      assert.deepEqual(resRev2.verdict, {
        state: "up",
        reading: { value: 90, unit: lensUnits.percent },
      });
    }

    // At t40 (historical point-in-time replay!): revision 1 was active, so it STILL replays DOWN!
    const replayAt40 = probeResultResponseSchema.parse(
      await (await request(`/api/probes/egress/result?at=${t40}`)).json(),
    );
    assert.equal(replayAt40.status, "evaluated");
    if (replayAt40.status === "evaluated") {
      assert.equal(replayAt40.name, "AI Egress");
      assert.deepEqual(replayAt40.verdict, {
        state: "down",
        reading: { value: "1.2.3.4" },
      });
    }

    // At t40 + 130s (> 120s collector lease even without ttlSeconds): UNKNOWN!
    const t170 = t40 + 130_000;
    const expiredLease = probeResultResponseSchema.parse(
      await (await request(`/api/probes/egress/result?at=${t170}`)).json(),
    );
    assert.equal(expiredLease.status, "evaluated");
    if (expiredLease.status === "evaluated") {
      assert.deepEqual(expiredLease.verdict, { state: "unknown" });
    }

    // Catalog, history, definition, and immutable revision diff/source endpoints.
    const catalog = probeCatalogResponseSchema.parse(
      await (await request(`/api/probes?at=${t110}`)).json(),
    );
    assert.equal(catalog.probes.length, 1);
    assert.equal(catalog.probes[0]?.name, "AI Egress v2");

    const history = probeHistoryResponseSchema.parse(
      await (await request(`/api/probes/egress?at=${t110}`)).json(),
    );
    assert.equal(history.status, "active");
    assert.equal(history.revisions.length, 2);

    const def = probeDefinitionResponseSchema.parse(
      await (await request(`/api/probes/egress/definition?at=${t110}`)).json(),
    );
    assert.equal(def.status, "active");
    if (def.status === "active") {
      assert.equal(def.revisions.length, 2);
      const rev2Detail = probeRevisionResponseSchema.parse(
        await (
          await request(`/api/probes/egress/revisions/${def.revisionId}`)
        ).json(),
      );
      assert.equal(rev2Detail.header.name, "AI Egress v2");
      assert.match(rev2Detail.previousSource ?? "", /AI Egress"/u);
    }
  });
});

void it("backfills probe_evaluations & probe_hours asynchronously via catchup, enforces 90-day up/(up+down) availability and recent-180 limit", async () => {
  await (
    await createTestWorld({ leaseExpiryGraceMs: 0 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const t0 = world.clock.now();
    const { edgeToken } = await client.issueEdgeToken("edge-probe");

    // Baseline live sample + probe setup.
    await client.ingest(
      edgeToken,
      probeEnvelope("edge-probe", "p-0", t0, {
        leaseMs: 60_000,
        ip: "ok",
        rttMs: 10,
      }),
    );

    const pulled = await (await request("/api/workspace/pull")).json();
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/backfill-probe.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Backfill probe",
  source: "edge-probe",
  ttlSeconds: 30,
  evaluate(ctx) {
    const ip = ctx.self.attr("egress.ai.ip");
    const rtt = ctx.self.metric("egress.ai.rtt_ms");
    return ip === "ok"
      ? ctx.up({ value: rtt, unit: ctx.units.duration })
      : ctx.down({ value: String(ip) });
  },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(push.status, 200);

    // Build 200 historical samples across disconnect interval:
    // Indexes 1..150 are "ok" (up), 151..190 are "bad" (down), and 191..200 omit
    // rttMs after a 40s gap (> ttlSeconds: 30) so stale rttMs short-circuits to unknown.
    const backfill: ObservationEnvelope[] = [];
    for (let i = 1; i <= 200; i++) {
      const observedAt = t0 + (i <= 190 ? i : i + 3) * 10_000;
      const ip = i <= 150 ? "ok" : i <= 190 ? "bad" : "ok";
      backfill.push(
        probeEnvelope("edge-probe", `p-${i}`, observedAt, {
          leaseMs: 60_000,
          ip,
          ...(i <= 190 ? { rttMs: i } : {}),
        }),
      );
    }
    const recoveredAt = t0 + 203 * 10_000;
    world.clock.advance(203 * 10_000);

    const ingestRes = await fetch(new URL("/api/ingest", world.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        envelopes: backfill,
        disconnectionRecord: {
          startedAt: t0 + 10_000,
          recoveredAt,
          frozenSnapshot: { buffered: backfill.length },
        },
      }),
    });
    assert.equal(ingestRes.status, 202);
    await world.waitForCatchupIdle();

    // Check recent-180 cap and ascending order via batch endpoint.
    const batch = probeResultsCollectionSchema.parse(
      await (
        await request(
          `/api/probe-results?at=${recoveredAt}&include=recent,availability`,
        )
      ).json(),
    );
    assert.equal(batch.items.length, 1);
    const item = batch.items[0]!;
    assert.equal(item.status, "evaluated");
    if (item.status === "evaluated") {
      assert.deepEqual(item.verdict, { state: "unknown" });
    }
    assert.equal(item.recent?.evaluations.length, 180);

    // 1 initial up (revision:1) + 1 sweep unknown (when clock advanced before backfill)
    // + 150 backfill up + 40 down + 10 unknown (stale rttMs) = 151 up, 40 down, 11 unknown.
    const avail = probeAvailabilityDetailSchema.parse(
      await (
        await request(
          `/api/probes/backfill-probe/availability?at=${recoveredAt}`,
        )
      ).json(),
    );
    assert.equal(avail.counts.up, 151);
    assert.equal(avail.counts.down, 40);
    assert.equal(avail.counts.unknown, 11);
    assert.equal(avail.availability, 151 / 191);

    const evals = probeEvaluationsResponseSchema.parse(
      await (
        await request(
          `/api/probes/backfill-probe/evaluations?from=${t0}&at=${recoveredAt}&limit=100`,
        )
      ).json(),
    );
    assert.equal(evals.evaluations.length, 100);
    assert.ok(evals.nextCursor);
  });
});

void it("supports dry-run preview and pull/push lifecycle for probes/*.ts", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const t0 = world.clock.now();
    const { edgeToken } = await client.issueEdgeToken("router");
    await client.ingest(
      edgeToken,
      probeEnvelope("router", "r-0", t0, { serviceUp: true }),
    );

    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const dryRun = workspacePushResultSchema.parse(
      await (
        await request("/api/workspace/push", "POST", {
          state: pulled.state,
          dryRun: true,
          files: {
            ...pulled.files,
            "probes/svc.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Svc",
  source: "router",
  evaluate(ctx) {
    return ctx.self.attr("service.up") ? ctx.up({ value: true }) : ctx.down();
  },
} satisfies ProbeDefinition;`,
          },
        })
      ).json(),
    );
    assert.equal(dryRun.changes.length, 1);
    assert.equal(dryRun.changes[0]?.path, "probes/svc.ts");
    assert.ok(dryRun.changes[0].measurement.steps > 0);
    // Dry run must NOT persist the probe.
    assert.equal((await request("/api/probes/svc")).status, 404);

    // Push for real and pull again.
    const pushed = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/svc.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Svc",
  source: "router",
  evaluate(ctx) {
    return ctx.self.attr("service.up") ? ctx.up({ value: true }) : ctx.down();
  },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(pushed.status, 200);

    const pulled2 = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    assert.ok("probes/svc.ts" in pulled2.files);
    assert.match(pulled2.sdk, /"svc"/u);

    // Deleting a probe previews before -> null and marks the probe inactive at new timestamps while keeping history.
    const { "probes/svc.ts": _removed, ...withoutSvc } = pulled2.files;
    const tDelete = t0 + 35_000;
    world.clock.advance(35_000);
    const deleteRes = workspacePushResultSchema.parse(
      await (
        await request("/api/workspace/push", "POST", {
          state: pulled2.state,
          files: withoutSvc,
        })
      ).json(),
    );
    assert.equal(deleteRes.changes.length, 1);
    assert.equal(deleteRes.changes[0]?.path, "probes/svc.ts");
    assert.deepEqual(deleteRes.changes[0]?.before, {
      state: "up",
      reading: { value: true },
    });
    assert.equal(deleteRes.changes[0]?.after, null);

    const inactive = probeResultResponseSchema.parse(
      await (await request(`/api/probes/svc/result?at=${tDelete}`)).json(),
    );
    assert.equal(inactive.status, "inactive");
    const pastAvail = probeAvailabilityDetailSchema.parse(
      await (
        await request(`/api/probes/svc/availability?at=${tDelete}`)
      ).json(),
    );
    assert.equal(pastAvail.counts.up, 1);
  });
});

void it("records one evaluation at lease expiry and records failed probe outcomes without corrupting availability", async () => {
  await (
    await createTestWorld({ leaseExpiryGraceMs: 0 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const t0 = world.clock.now();
    const { edgeToken } = await client.issueEdgeToken("swept-node");
    await client.ingest(
      edgeToken,
      probeEnvelope("swept-node", "s-0", t0, {
        leaseMs: 40_000,
        ip: "ok",
        serviceUp: true,
      }),
    );

    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/heartbeat.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Heartbeat",
  source: "swept-node",
  evaluate(ctx) {
    return ctx.self.attr("service.up") ? ctx.up() : ctx.down();
  },
} satisfies ProbeDefinition;`,
        "probes/throws-later.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Throws Later",
  source: "swept-node",
  evaluate(ctx) {
    const fail = ctx.self.attr("egress.ai.ip");
    if (fail === "boom") throw new Error("boom");
    return ctx.up();
  },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(push.status, 200);

    // Advance 60s (past 40s lease and crossing 30s sweep boundary): sweep records unknown for expired heartbeat!
    const t60 = t0 + 60_000;
    world.clock.advance(30_000);
    world.clock.advance(30_000);
    world.clock.advance(30_000);

    const heartbeat = probeEvaluationsResponseSchema.parse(
      await (
        await request(
          `/api/probes/heartbeat/evaluations?from=${t0}&at=${t0 + 90_000}`,
        )
      ).json(),
    );
    assert.deepEqual(
      heartbeat.evaluations
        .map((entry) => entry.observedAt)
        .sort((a, b) => a - b),
      [t0, t0 + 40_000],
    );

    const hbAvail = probeAvailabilityDetailSchema.parse(
      await (
        await request(`/api/probes/heartbeat/availability?at=${t60}`)
      ).json(),
    );
    assert.equal(hbAvail.counts.up, 1);
    assert.equal(hbAvail.counts.unknown, 1);

    // Send an envelope that causes throws-later to throw -> failed evaluation recorded, denominator unchanged.
    await client.ingest(
      edgeToken,
      probeEnvelope("swept-node", "s-60", t60, {
        leaseMs: 40_000,
        ip: "boom",
        serviceUp: true,
      }),
    );
    const failedRes = probeResultResponseSchema.parse(
      await (await request(`/api/probes/throws-later/result?at=${t60}`)).json(),
    );
    assert.equal(failedRes.status, "failed");
    if (failedRes.status === "failed") {
      assert.equal(failedRes.errorCode, "probe_evaluation_failed");
      assert.match(failedRes.error, /boom/u);
    }
    const evals = probeEvaluationsResponseSchema.parse(
      await (
        await request(
          `/api/probes/throws-later/evaluations?from=${t0}&at=${t60}`,
        )
      ).json(),
    );
    const failedEntry = evals.evaluations.find(
      (entry) => entry.outcome.status === "failed",
    );
    assert.ok(failedEntry);

    // A slow collector keeps its sample fresh across ten center sweeps.
    const slowStart = world.clock.now();
    for (let sample = 0; sample < 3; sample++) {
      const at = world.clock.now();
      await client.ingest(
        edgeToken,
        probeEnvelope("swept-node", `slow-${sample}`, at, {
          leaseMs: 310_000,
          serviceUp: sample !== 1,
        }),
      );
      for (let tick = 0; tick < 10; tick++) world.clock.advance(30_000);
      const ambient = probeEnvelope(
        "swept-node",
        `aux-${sample}`,
        world.clock.now(),
        {
          collectorId: "auxiliary",
          rttMs: 11,
        },
      );
      await client.ingest(edgeToken, ambient);
    }
    const slow = probeEvaluationsResponseSchema.parse(
      await (
        await request(
          `/api/probes/heartbeat/evaluations?from=${slowStart}&at=${world.clock.now()}`,
        )
      ).json(),
    );
    assert.deepEqual(
      slow.evaluations.map((entry) => entry.observedAt).sort((a, b) => a - b),
      [slowStart, slowStart + 300_000, slowStart + 600_000],
    );
  });
});

void it("exposes readProbesAt host helper with consecutive failures, readings, and availability", async () => {
  const { openDatabase } = await import("@enoki/db");
  const { createObservability } = await import("../src/observability.ts");
  const { pushWorkspace } = await import("../src/workspace.ts");
  let now = Date.UTC(2025, 0, 1);
  const telemetry = createObservability(
    { now: () => now, subscribe: () => () => {} },
    () => {},
  );
  const database = openDatabase(":memory:");
  try {
    const probes: ProbeService = createProbeService(
      database,
      telemetry.probeEvaluationFinished,
      telemetry.snapshots,
    );
    const ingest = (
      id: string,
      at: number,
      serviceUp: boolean,
      rttMs: number,
    ) => {
      database.appendObservations(
        [probeEnvelope("host-a", id, at, { serviceUp, rttMs })],
        at,
        undefined,
        (observations) => probes.accept(observations, at, false, true),
      );
    };
    ingest("h-0", now, true, 12);
    const push = pushWorkspace(
      database,
      {
        state: { version: 1, hashes: {} },
        files: {
          "probes/svc-rtt.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Svc RTT",
  source: "host-a",
  evaluate(ctx) {
    const rtt = ctx.self.metric("egress.ai.rtt_ms");
    return ctx.self.attr("service.up")
      ? ctx.up({ value: rtt, unit: ctx.units.duration })
      : ctx.down({ value: rtt, unit: ctx.units.duration });
  },
} satisfies ProbeDefinition;`,
        },
      },
      now,
      telemetry,
      (path, rev) => probes.activate(path, rev as never, now),
    );
    assert.ok("result" in push);

    now += 10_000;
    ingest("h-1", now, false, 80);
    now += 10_000;
    ingest("h-2", now, false, 95);

    const snapshots = probes.readProbesAt(now, now);
    assert.equal(snapshots.length, 1);
    const snap = snapshots[0]!;
    assert.equal(snap.probeId, "svc-rtt");
    assert.equal(snap.status, "evaluated");
    assert.deepEqual(snap.reading, { value: 95, unit: lensUnits.duration });
    assert.equal(snap.consecutiveFailures, 2);
    assert.equal(snap.availability.counts.up, 1);
    assert.equal(snap.availability.counts.down, 2);

    // (a) Lease expiry without a DB write turns verdict to unknown and MUST reset consecutiveFailures to 0.
    const tExpired = now + 150_000;
    const expiredSnaps = probes.readProbesAt(tExpired, tExpired);
    assert.equal(expiredSnaps[0]?.status, "evaluated");
    assert.deepEqual(expiredSnaps[0]?.verdict, { state: "unknown" });
    assert.equal(expiredSnaps[0]?.consecutiveFailures, 0);

    // (b) Un-drained L1 catchup (observations committed in DB without running probes.accept yet):
    // When live observation just turned down while latest DB evaluation is older (< at),
    // consecutiveFailures includes the current live failure (previous tail 2 + 1 = 3).
    const tUndrainedDown = now + 10_000;
    database.appendObservations(
      [
        probeEnvelope("host-a", "h-3-undrained", tUndrainedDown, {
          serviceUp: false,
          rttMs: 99,
        }),
      ],
      tUndrainedDown,
      undefined,
      () => {},
    );
    const pendingDown = probes.readProbesAt(tUndrainedDown, tUndrainedDown);
    assert.equal(pendingDown[0]?.verdict?.state, "down");
    assert.equal(pendingDown[0]?.consecutiveFailures, 3);

    // When live observation recovered to up before catchup drains (DB tail still has 2 downs),
    // readProbesAt reconciles verdict "up" -> consecutiveFailures MUST be 0.
    const tUndrainedUp = tUndrainedDown + 10_000;
    database.appendObservations(
      [
        probeEnvelope("host-a", "h-4-undrained", tUndrainedUp, {
          serviceUp: true,
          rttMs: 12,
        }),
      ],
      tUndrainedUp,
      undefined,
      () => {},
    );
    const pendingUp = probes.readProbesAt(tUndrainedUp, tUndrainedUp);
    assert.equal(pendingUp[0]?.verdict?.state, "up");
    assert.equal(pendingUp[0]?.consecutiveFailures, 0);
  } finally {
    database.close();
  }
});

void it("records live evaluations when observedAt < now on post-activation/blackbox-claim", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const t0 = world.clock.now();

    const { edgeToken: srcToken } = await client.issueEdgeToken("src-node");
    const { edgeToken: watcherToken } = await client.issueEdgeToken("watcher");

    // 1. Live packet with observedAt < now after probe activated in (observedAt, now]:
    // Watcher claims nothing yet; src-node ingests at t0.
    await client.ingest(
      srcToken,
      probeEnvelope("src-node", "src-0", t0, {
        leaseMs: 120_000,
        serviceUp: true,
      }),
    );
    world.clock.advance(20_000);
    const t20 = world.clock.now();

    const pulled1 = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const push1 = await request("/api/workspace/push", "POST", {
      state: pulled1.state,
      files: {
        ...pulled1.files,
        "probes/post-act.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Post Activated",
  source: "src-node",
  evaluate(ctx) {
    return ctx.self.attr("service.up") ? ctx.up() : ctx.down();
  },
} satisfies ProbeDefinition;`,
        "probes/blackbox-claim.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Blackbox Claim",
  source: "src-node",
  target: { address: "203.0.113.55", scope: "global" },
  evaluate(ctx) {
    return ctx.target?.onlineState === "up" ? ctx.up() : ctx.down();
  },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(push1.status, 200, await push1.clone().text());

    // Now at t20 (= now): ingest a delayed live batch whose observedAt = t0 + 5s (< activation time t20)
    // and whose attributes flip post-act to down (not seen at historical t0+5s because probe activated at t20).
    await client.ingest(
      srcToken,
      probeEnvelope("src-node", "src-delayed", t0 + 5_000, {
        leaseMs: 120_000,
        serviceUp: false,
      }),
    );
    await world.waitForCatchupIdle();

    const postActAvail = probeAvailabilityDetailSchema.parse(
      await (
        await request(`/api/probes/post-act/availability?at=${t20}`)
      ).json(),
    );
    assert.equal(postActAvail.counts.up, 1);
    assert.equal(postActAvail.counts.down, 1);

    // Also ingest a topology envelope with observedAt < now claiming blackbox address 203.0.113.55
    // (note: this probe only reads target?.onlineState, not watcher's attributes):
    await client.ingest(watcherToken, {
      observerId: "watcher",
      collectorId: "builtin:system",
      collectorVersion: "1",
      envelopeId: "w-claim",
      observedAt: t20 - 5_000,
      leaseMs: 120_000,
      output: {
        topology: {
          anchors: ["wg:watcher"],
          globalAddresses: [{ address: "203.0.113.55", role: "owned" }],
        },
        attributes: { "sys.hostname": "watcher" },
      },
    });
    await world.waitForCatchupIdle();

    const bbAvail = probeAvailabilityDetailSchema.parse(
      await (
        await request(`/api/probes/blackbox-claim/availability?at=${t20}`)
      ).json(),
    );
    // 1 down at activation + 1 up recorded by updateLive when topology claimed 203.0.113.55 at observedAt < now.
    assert.equal(bbAvail.counts.down, 1);
    assert.equal(bbAvail.counts.up, 1);
  });
});

void it("memoizes probe evaluations, probeLinks, and HostProbeSnapshots in SnapshotCache by (writeGeneration, at)", async () => {
  const { tokenHash } = await import("../src/auth.ts");
  const { createObservability } = await import("../src/observability.ts");
  const { createApp } = await import("../src/runtime.ts");
  const { pushWorkspace } = await import("../src/workspace.ts");
  const { openDatabase } = await import("@enoki/db");

  let now = Date.UTC(2025, 0, 1);
  const telemetry = createObservability(
    { now: () => now, subscribe: () => () => {} },
    () => {},
  );
  const database = openDatabase(":memory:");
  try {
    const adminToken = "test-admin-secret";
    const probes = createProbeService(
      database,
      telemetry.probeEvaluationFinished,
      telemetry.snapshots,
    );
    const app = createApp(
      database,
      tokenHash(adminToken),
      telemetry,
      undefined,
      undefined,
      undefined,
      probes,
    );
    const api = async (path: string) =>
      app.request(path, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });

    database.appendObservations(
      [
        probeEnvelope("forest", "f-1", now, {
          ip: "174.137.58.162",
          rttMs: 22,
          serviceUp: true,
        }),
        probeEnvelope("band-1", "b-1", now, { serviceUp: true }),
      ],
      now,
      undefined,
      (obs) => {
        probes.accept(obs, now, false, true);
      },
    );

    const push = pushWorkspace(
      database,
      {
        state: { version: 1, hashes: {} },
        files: {
          "probes/local-svc.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Local Svc",
  source: "forest",
  evaluate(ctx) {
    return ctx.self.attr("service.up") ? ctx.up() : ctx.down();
  },
} satisfies ProbeDefinition;`,
          "probes/cross-egress.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Cross Egress",
  source: "forest",
  target: { node: "band-1" },
  evaluate(ctx) {
    const rtt = ctx.self.metric("egress.ai.rtt_ms");
    return ctx.up({ value: rtt, unit: ctx.units.duration });
  },
} satisfies ProbeDefinition;`,
        },
      },
      now,
      telemetry,
      (path, rev) => probes.activate(path, rev as never, now),
    );
    assert.ok("result" in push);

    const diagBefore = diagnosticsSnapshotSchema.parse(
      await (await api("/api/diagnostics")).json(),
    );
    const callsBefore = new Map(
      diagBefore.entries
        .filter((e) => e.category === "rule" && e.ruleKind === "probe")
        .map((e) => [e.ruleId, e.stats.calls]),
    );
    const cacheBefore = diagBefore.entries.find(
      (e) => e.category === "snapshot" && e.key === "snapshot-cache",
    );
    const hitsBefore = cacheBefore?.counters.hits ?? 0;

    // Issue all four reads at the exact same (writeGeneration, at=now):
    const topoRes = await api(`/api/topology?at=${now}&include=probeLinks`);
    assert.equal(topoRes.status, 200);
    const topoBody = topologyWithProbeLinksSchema.parse(await topoRes.json());
    assert.equal(topoBody.probeLinks.length, 1);

    const batchRes = await api(`/api/probe-results?at=${now}`);
    assert.equal(batchRes.status, 200);
    assert.equal(
      probeResultsCollectionSchema.parse(await batchRes.json()).items.length,
      2,
    );

    const singleRes = await api(`/api/probes/local-svc/result?at=${now}`);
    assert.equal(singleRes.status, 200);

    const hostSnapshots = probes.readProbesAt(now, now);
    assert.equal(hostSnapshots.length, 2);

    // Each probe's sandbox MUST have executed ONLY ONCE across all 4 queries!
    const diagAfter = diagnosticsSnapshotSchema.parse(
      await (await api("/api/diagnostics")).json(),
    );
    for (const ruleId of ["probes/local-svc.ts", "probes/cross-egress.ts"]) {
      const entry = diagAfter.entries.find(
        (e) =>
          e.category === "rule" &&
          e.ruleKind === "probe" &&
          e.ruleId === ruleId,
      );
      assert.ok(entry);
      assert.equal(
        entry.stats.calls - (callsBefore.get(ruleId) ?? 0),
        1,
        `Expected 1 cached sandbox call for ${ruleId}, got ${entry.stats.calls - (callsBefore.get(ruleId) ?? 0)}`,
      );
    }
    const cacheAfter = diagAfter.entries.find(
      (e) => e.category === "snapshot" && e.key === "snapshot-cache",
    );
    assert.ok((cacheAfter?.counters.hits ?? 0) >= hitsBefore + 3);

    // Subsequent write increments writeGeneration and invalidates cached probe results.
    now += 1_000;
    database.appendObservations(
      [
        probeEnvelope("forest", "f-2", now, {
          ip: "174.137.58.162",
          rttMs: 77,
          serviceUp: false,
        }),
      ],
      now,
      undefined,
      (obs) => probes.accept(obs, now, false, true),
    );
    const updatedHost = probes.readProbesAt(now, now);
    const localAfter = updatedHost.find((p) => p.probeId === "local-svc");
    const crossAfter = updatedHost.find((p) => p.probeId === "cross-egress");
    assert.deepEqual(localAfter?.verdict, { state: "down" });
    assert.deepEqual(crossAfter?.reading, {
      value: 77,
      unit: lensUnits.duration,
    });
  } finally {
    database.close();
  }
});

void it("does not inflate consecutiveFailures when querying at > latest.observedAt without newer failing observations", async () => {
  const { openDatabase } = await import("@enoki/db");
  const { createObservability } = await import("../src/observability.ts");
  const { pushWorkspace } = await import("../src/workspace.ts");
  const t10 = Date.UTC(2025, 0, 1) + 10_000;
  let clockNow = t10;
  const telemetry = createObservability(
    { now: () => clockNow, subscribe: () => () => {} },
    () => {},
  );
  const database = openDatabase(":memory:");
  try {
    const probes = createProbeService(
      database,
      telemetry.probeEvaluationFinished,
      telemetry.snapshots,
    );
    database.appendObservations(
      [probeEnvelope("host-r", "r-0", t10, { serviceUp: false, rttMs: 50 })],
      t10,
      undefined,
      (obs) => probes.accept(obs, t10, false, true),
    );
    const push = pushWorkspace(
      database,
      {
        state: { version: 1, hashes: {} },
        files: {
          "probes/single-fail.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Single Fail",
  source: "host-r",
  evaluate(ctx) {
    const rtt = ctx.self.metric("egress.ai.rtt_ms");
    return ctx.self.attr("service.up")
      ? ctx.up({ value: rtt })
      : ctx.down({ value: rtt });
  },
} satisfies ProbeDefinition;`,
        },
      },
      t10,
      telemetry,
      (path, rev) => probes.activate(path, rev as never, t10),
    );
    assert.ok("result" in push);

    // Single recorded failure at t = 10_000 -> queries at +5ms and +1_000ms must keep consecutiveFailures === 1.
    clockNow = t10 + 5;
    assert.equal(
      probes.readProbesAt(clockNow, clockNow)[0]?.consecutiveFailures,
      1,
    );
    clockNow = t10 + 1_000;
    assert.equal(
      probes.readProbesAt(clockNow, clockNow)[0]?.consecutiveFailures,
      1,
    );

    // Un-drained newer failing L1 observation at t = 15_000 -> consecutiveFailures advances to 2.
    clockNow = t10 + 5_000;
    database.appendObservations(
      [
        probeEnvelope("host-r", "r-1-undrained", clockNow, {
          serviceUp: false,
          rttMs: 65,
        }),
      ],
      clockNow,
      undefined,
      () => {},
    );
    assert.equal(
      probes.readProbesAt(clockNow, clockNow)[0]?.consecutiveFailures,
      2,
    );
  } finally {
    database.close();
  }
});

void it("does not re-evaluate adsorbed address-target probes on unrelated node topology heartbeats", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const t0 = world.clock.now();

    const { edgeToken: srcToken } = await client.issueEdgeToken("vip-src");
    const { edgeToken: watcher1Token } =
      await client.issueEdgeToken("watcher-1");
    const { edgeToken: watcher2Token } =
      await client.issueEdgeToken("watcher-2");
    const { edgeToken: laptopToken } =
      await client.issueEdgeToken("laptop-noise");

    await client.ingest(srcToken, {
      observerId: "vip-src",
      collectorId: "builtin:system",
      collectorVersion: "1",
      envelopeId: "src-0",
      observedAt: t0,
      leaseMs: 120_000,
      output: {
        topology: { anchors: ["wg:vip-src"] },
        attributes: { "sys.hostname": "vip-src", "vip.ok": true },
      },
    });
    await client.ingest(watcher1Token, {
      observerId: "watcher-1",
      collectorId: "builtin:system",
      collectorVersion: "1",
      envelopeId: "w1-0",
      observedAt: t0,
      leaseMs: 120_000,
      output: {
        topology: {
          anchors: ["wg:watcher-1"],
          globalAddresses: [{ address: "203.0.113.77", role: "owned" }],
        },
        attributes: { "sys.hostname": "watcher-1" },
      },
    });
    await client.ingest(laptopToken, {
      observerId: "laptop-noise",
      collectorId: "builtin:system",
      collectorVersion: "1",
      envelopeId: "lap-0",
      observedAt: t0,
      leaseMs: 120_000,
      output: {
        topology: { anchors: ["wg:laptop-noise"] },
        attributes: { "sys.hostname": "laptop-noise" },
      },
    });

    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/vip-owned.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "VIP Owned",
  source: "vip-src",
  target: { address: "203.0.113.77", scope: "global" },
  evaluate(ctx) {
    return ctx.source.attr("vip.ok") ? ctx.up() : ctx.down();
  },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    // 3 routine topology heartbeats from unrelated node laptop-noise with observedAt = now - 5ms
    // (staying under 30s sweep boundary): MUST produce zero spurious probe evaluations!
    for (let i = 1; i <= 3; i++) {
      world.clock.advance(2_000);
      const now = world.clock.now();
      await client.ingest(laptopToken, {
        observerId: "laptop-noise",
        collectorId: "builtin:system",
        collectorVersion: "1",
        envelopeId: `lap-${i}`,
        observedAt: now - 5,
        leaseMs: 120_000,
        output: {
          topology: { anchors: ["wg:laptop-noise"] },
          attributes: { "sys.hostname": "laptop-noise" },
        },
      });
    }
    await world.waitForCatchupIdle();

    const tNoise = world.clock.now();
    const availAfterNoise = probeAvailabilityDetailSchema.parse(
      await (
        await request(`/api/probes/vip-owned/availability?at=${tNoise}`)
      ).json(),
    );
    assert.equal(availAfterNoise.counts.up, 1);

    // Transferring 203.0.113.77 to watcher-2 genuinely changes resolved target -> DOES trigger recording!
    world.clock.advance(2_000);
    const tHandover = world.clock.now();
    await client.ingest(watcher2Token, {
      observerId: "watcher-2",
      collectorId: "builtin:system",
      collectorVersion: "1",
      envelopeId: "w2-claim",
      observedAt: tHandover - 5,
      leaseMs: 120_000,
      output: {
        topology: {
          anchors: ["wg:watcher-2"],
          globalAddresses: [{ address: "203.0.113.77", role: "owned" }],
        },
        attributes: { "sys.hostname": "watcher-2" },
      },
    });
    await world.waitForCatchupIdle();

    const availAfterTransfer = probeAvailabilityDetailSchema.parse(
      await (
        await request(`/api/probes/vip-owned/availability?at=${tHandover}`)
      ).json(),
    );
    assert.equal(availAfterTransfer.counts.up, 2);
  });
});

for (const replay of [false, true]) {
  void it(`records the probe inputs selected at each observation time during ${replay ? "catchup" : "delayed live ingestion"}`, async () => {
    await (
      await createTestWorld({ leaseExpiryGraceMs: 0 })
    ).run(async (world) => {
      const client = createScenarioClient(world);
      const request = centerRequest(world);
      const t0 = world.clock.now();
      const { edgeToken } = await client.issueEdgeToken("branch-node");
      await client.ingest(
        edgeToken,
        probeEnvelope("branch-node", "base", t0, {
          serviceUp: true,
          ip: "before",
          rttMs: 1,
        }),
      );
      const pulled = workspacePullSchema.parse(
        await (await request("/api/workspace/pull")).json(),
      );
      const push = await request("/api/workspace/push", "POST", {
        state: pulled.state,
        files: {
          ...pulled.files,
          "probes/branch.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Branch",
  source: "branch-node",
  evaluate(ctx) {
    if (ctx.self.attr("service.up")) {
      return ctx.up({ value: ctx.self.metric("egress.ai.rtt_ms") });
    }
    return ctx.up({ value: ctx.self.attr("egress.ai.ip") });
  },
} satisfies ProbeDefinition;`,
        },
      });
      assert.equal(push.status, 200, await push.clone().text());
      const switchAt = world.clock.advance(10_000);
      await client.ingest(
        edgeToken,
        probeEnvelope("branch-node", "switch", switchAt, {
          collectorId: "switch",
          serviceUp: false,
        }),
      );
      world.clock.advance(20_000);
      const early = probeEnvelope("branch-node", "early", t0 + 2_000, {
        collectorId: "delayed",
        rttMs: 11,
      });
      if (replay) {
        const late = probeEnvelope("branch-node", "late", t0 + 20_000, {
          collectorId: "delayed",
          ip: "after",
        });
        const response = await fetch(new URL("/api/ingest", world.url), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${edgeToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ envelopes: [early, late] }),
        });
        assert.equal(response.status, 202, await response.clone().text());
        await response.body?.cancel();
      } else {
        await client.ingest(edgeToken, early);
      }
      await world.waitForCatchupIdle();

      const { evaluations } = probeEvaluationsResponseSchema.parse(
        await (await request("/api/probes/branch/evaluations")).json(),
      );
      assert.deepEqual(
        evaluations
          .toSorted((a, b) => a.observedAt - b.observedAt)
          .map((entry) => [
            entry.observedAt,
            entry.outcome.status === "evaluated" &&
            entry.outcome.verdict.state === "up"
              ? entry.outcome.verdict.reading?.value
              : entry.outcome.status,
          ]),
        [
          [t0, 1],
          [t0 + 2_000, 11],
          [switchAt, "before"],
          ...(replay ? [[t0 + 20_000, "after"]] : []),
        ],
      );
    });
  });
}

void it("records a lease expiry during downtime before the first post-restart probe input", async () => {
  await (
    await createTestWorld({ leaseExpiryGraceMs: 0 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const t0 = world.clock.now();
    const { edgeToken } = await client.issueEdgeToken("restarted-node");
    await client.ingest(
      edgeToken,
      probeEnvelope("restarted-node", "before", t0, {
        leaseMs: 15_000,
        serviceUp: true,
      }),
    );
    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/restart.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Restart",
  source: "restarted-node",
  evaluate(ctx) { return ctx.self.attr("service.up") ? ctx.up() : ctx.down(); },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    await world.restart(45_000);
    const reconnectedAt = world.clock.now();
    await client.ingest(
      edgeToken,
      probeEnvelope("restarted-node", "after", reconnectedAt, {
        serviceUp: false,
      }),
    );
    const { evaluations } = probeEvaluationsResponseSchema.parse(
      await (await request("/api/probes/restart/evaluations")).json(),
    );
    assert.deepEqual(
      evaluations
        .toSorted((a, b) => a.observedAt - b.observedAt)
        .map((entry) => [
          entry.observedAt,
          entry.outcome.status === "evaluated"
            ? entry.outcome.verdict.state
            : entry.outcome.status,
        ]),
      [
        [t0, "up"],
        [t0 + 15_000, "unknown"],
        [reconnectedAt, "down"],
      ],
    );
  });
});

void it("records known probe results during startup grace with an expired auxiliary freshness check", async () => {
  await (
    await createTestWorld({ leaseExpiryGraceMs: 60_000 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const t0 = world.clock.now();
    const { edgeToken } = await client.issueEdgeToken("grace-node");
    await client.ingest(
      edgeToken,
      probeEnvelope("grace-node", "base", t0, { rttMs: 1 }),
    );
    await client.ingest(
      edgeToken,
      probeEnvelope("grace-node", "aux", t0, {
        collectorId: "auxiliary",
        leaseMs: 5_000,
        ip: "auxiliary",
      }),
    );
    const activatedAt = world.clock.advance(10_000);
    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/optional.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Optional detail",
  source: "grace-node",
  evaluate(ctx) {
    const auxiliaryFresh = ctx.self.isFresh("egress.ai.ip");
    const rtt = ctx.self.metric("egress.ai.rtt_ms");
    if (rtt === 0) return ctx.down({ value: auxiliaryFresh });
    return ctx.up({ value: rtt });
  },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());
    const nextAt = world.clock.advance(1_000);
    await client.ingest(
      edgeToken,
      probeEnvelope("grace-node", "next", nextAt, { rttMs: 2 }),
    );
    const { evaluations } = probeEvaluationsResponseSchema.parse(
      await (await request("/api/probes/optional/evaluations")).json(),
    );
    assert.deepEqual(
      evaluations
        .toSorted((a, b) => a.observedAt - b.observedAt)
        .map((entry) => [
          entry.observedAt,
          entry.outcome.status === "evaluated" &&
          entry.outcome.verdict.state === "up"
            ? entry.outcome.verdict.reading?.value
            : entry.outcome.status,
        ]),
      [
        [activatedAt, 1],
        [nextAt, 2],
      ],
    );
  });
});

void it("distinguishes explicit unknown from lease-driven unknown on fresh input during startup grace", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const t0 = world.clock.now();
    const node = "grace-node";
    const { edgeToken } = await client.issueEdgeToken(node);
    await client.ingest(
      edgeToken,
      probeEnvelope(node, "base", t0, { rttMs: 0 }),
    );
    await client.ingest(
      edgeToken,
      probeEnvelope(node, "aux", t0, {
        collectorId: "auxiliary",
        leaseMs: 5_000,
        ip: "auxiliary",
      }),
    );
    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const files = { ...pulled.files };
    for (const [id, condition] of [
      ["explicit", "rtt === 7"],
      ["guarded", "!auxiliaryFresh"],
    ]) {
      files[`probes/${id}.ts`] =
        `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "${id}",
  source: "${node}",
  evaluate(ctx) {
    const auxiliaryFresh = ctx.self.isFresh("egress.ai.ip");
    const auxiliary = auxiliaryFresh ? ctx.self.attr("egress.ai.ip") : null;
    const rtt = ctx.self.metric("egress.ai.rtt_ms");
    if (${condition}) return ctx.unknown();
    return ctx.up({ value: auxiliary ? rtt : 0 });
  },
} satisfies ProbeDefinition;`;
      files[`alerts/${id}.ts`] =
        `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "${id}",
  debounce: 2,
  evaluate(ctx) {
    const node = ctx.node("${node}");
    const auxiliaryFresh = node.isFresh("egress.ai.ip");
    const auxiliary = auxiliaryFresh ? node.attr("egress.ai.ip") : null;
    const rtt = node.metric("egress.ai.rtt_ms");
    if (${condition}) return ctx.unknown();
    return rtt > 0 ? ctx.critical({ value: auxiliary ? rtt : 0 }) : ctx.ok();
  },
} satisfies AlertDefinition;`;
      files[`alerts/via-${id}.ts`] =
        `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "Via ${id}",
  debounce: 2,
  evaluate(ctx) {
    const probe = ctx.probe("${id}");
    if (probe.state === "unknown") return ctx.unknown();
    return Number(probe.reading?.value) > 0 ? ctx.critical() : ctx.ok();
  },
} satisfies AlertDefinition;`;
    }
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files,
    });
    assert.equal(push.status, 200, await push.clone().text());
    for (const [index, delta, rttMs] of [
      [1, 1_000, 1],
      [2, 1_000, 2],
      [3, 9_000, 7],
      [4, 1_000, 7],
    ] as const) {
      await client.ingest(
        edgeToken,
        probeEnvelope(node, `sample-${index}`, world.clock.advance(delta), {
          rttMs,
        }),
      );
    }
    world.clock.advance(18_000);
    world.clock.advance(30_000);
    for (const id of ["after-grace-1", "after-grace-2"]) {
      await client.ingest(
        edgeToken,
        probeEnvelope(node, id, world.clock.advance(1_000), { rttMs: 7 }),
      );
    }
    for (const id of ["explicit", "guarded"]) {
      const { evaluations } = probeEvaluationsResponseSchema.parse(
        await (await request(`/api/probes/${id}/evaluations`)).json(),
      );
      const expectedProbes = [
        [t0, "up"],
        [t0 + 1_000, "up"],
        [t0 + 2_000, "up"],
      ];
      const expectedAlerts = [[t0 + 2_000, "ok", "critical"]];
      if (id === "explicit") {
        expectedProbes.push([t0 + 11_000, "unknown"], [t0 + 12_000, "unknown"]);
        expectedAlerts.unshift([t0 + 12_000, "critical", "unknown"]);
      } else {
        expectedProbes.push([t0 + 60_000, "unknown"]);
      }
      expectedProbes.push([t0 + 61_000, "unknown"], [t0 + 62_000, "unknown"]);
      assert.deepEqual(
        evaluations
          .toSorted((a, b) => a.observedAt - b.observedAt)
          .map(({ observedAt, outcome }) => [
            observedAt,
            outcome.status === "evaluated"
              ? outcome.verdict.state
              : outcome.status,
          ]),
        expectedProbes,
        id,
      );
      for (const alert of [id, `via-${id}`]) {
        const { events } = timelineSurfaceSchema.parse(
          await (await request(`/api/timeline?alert=${alert}`)).json(),
        );
        assert.deepEqual(
          events.flatMap((event) =>
            event.kind === "transitionEvent"
              ? [[event.observedAt, event.fromState, event.toState]]
              : [],
          ),
          expectedAlerts,
          alert,
        );
      }
    }
  });
});

void it("records a probe revision that returns explicit unknown during startup grace", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const t0 = world.clock.now();
    const node = "grace-node";
    const { edgeToken } = await client.issueEdgeToken(node);
    await client.ingest(
      edgeToken,
      probeEnvelope(node, "base", t0, { rttMs: 7 }),
    );
    await client.ingest(
      edgeToken,
      probeEnvelope(node, "aux", t0, {
        collectorId: "auxiliary",
        leaseMs: 5_000,
        ip: "auxiliary",
      }),
    );
    const activatedAt = world.clock.advance(10_000);
    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const files = { ...pulled.files };
    for (const [id, condition] of [
      ["explicit", "rtt === 7"],
      ["guarded", "!auxiliaryFresh"],
    ]) {
      files[`probes/${id}.ts`] =
        `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "${id}",
  source: "${node}",
  evaluate(ctx) {
    const auxiliaryFresh = ctx.self.isFresh("egress.ai.ip");
    const rtt = ctx.self.metric("egress.ai.rtt_ms");
    if (${condition}) return ctx.unknown();
    return ctx.up({ value: auxiliaryFresh ? rtt : 0 });
  },
} satisfies ProbeDefinition;`;
    }
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files,
    });
    assert.equal(push.status, 200, await push.clone().text());
    for (const id of ["guarded", "explicit"]) {
      const { evaluations } = probeEvaluationsResponseSchema.parse(
        await (await request(`/api/probes/${id}/evaluations`)).json(),
      );
      assert.deepEqual(
        evaluations.map(({ observedAt, outcome }) => [observedAt, outcome]),
        id === "guarded"
          ? []
          : [
              [
                activatedAt,
                { status: "evaluated", verdict: { state: "unknown" } },
              ],
            ],
        id,
      );
    }
  });
});

void it("only evaluates probe snapshots an alert reads during sweeps and ingestion", async () => {
  await (
    await createTestWorld({ leaseExpiryGraceMs: 0 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const t0 = world.clock.now();
    const { edgeToken } = await client.issueEdgeToken("read-node");
    await client.ingest(
      edgeToken,
      probeEnvelope("read-node", "base", t0, {
        leaseMs: 600_000,
        rttMs: 10,
        serviceUp: true,
      }),
    );
    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const rules = {
      ...pulled.files,
      "probes/first.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default { name: "First", source: "read-node",
  evaluate(ctx) { return ctx.up({ value: ctx.self.metric("egress.ai.rtt_ms") }); },
} satisfies ProbeDefinition;`,
      "probes/second.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default { name: "Second", source: "read-node",
  evaluate(ctx) { return ctx.self.attr("service.up") ? ctx.up() : ctx.down(); },
} satisfies ProbeDefinition;`,
    };
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...rules,
        "alerts/consumer.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default { scope: "global", title: "Consumer",
  evaluate(ctx) {
    const id = ctx.node("read-node").attr("service.up") ? "first" : "second";
    return ctx.probe(id).state === "up" ? ctx.ok() : ctx.critical();
  },
} satisfies AlertDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    const secondEvaluations = async () => {
      const diagnostics = diagnosticsSnapshotSchema.parse(
        await (await request("/api/diagnostics")).json(),
      );
      const entry = diagnostics.entries.find(
        (candidate) => candidate.key === "probe:probes/second.ts",
      );
      assert.ok(entry);
      return entry.stats.calls;
    };
    const baseline = await secondEvaluations();
    for (let tick = 0; tick < 3; tick++) world.clock.advance(30_000);
    const unrelated = probeEnvelope("read-node", "noise", world.clock.now(), {
      collectorId: "auxiliary",
    });
    await client.ingest(edgeToken, {
      ...unrelated,
      output: {
        ...unrelated.output,
        metrics: [
          { key: "audit.noise", value: 1, unit: "count", kind: "gauge" },
        ],
      },
    });
    assert.equal(await secondEvaluations(), baseline);

    const switchedAt = world.clock.advance(1_000);
    await client.ingest(
      edgeToken,
      probeEnvelope("read-node", "switched", switchedAt, { serviceUp: false }),
    );
    assert.ok((await secondEvaluations()) > baseline);
    const atSwitch = timelineSurfaceSchema.parse(
      await (await request("/api/timeline?alert=consumer")).json(),
    );
    assert.deepEqual(
      atSwitch.events
        .filter((event) => event.kind === "transitionEvent")
        .map((event) => [event.observedAt, event.toState]),
      [[switchedAt, "critical"]],
    );

    const current = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const wildcard = await request("/api/workspace/push", "POST", {
      state: current.state,
      files: {
        ...current.files,
        "alerts/consumer.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default { scope: "global", title: "Consumer",
  evaluate(ctx) {
    const first = ctx.probe("first");
    const all = ctx.probes();
    return all.length === 2 && all.includes(first) ? ctx.ok() : ctx.critical();
  },
} satisfies AlertDefinition;`,
      },
    });
    assert.equal(wildcard.status, 200, await wildcard.clone().text());
    const afterAliasCheck = timelineSurfaceSchema.parse(
      await (await request("/api/timeline?alert=consumer")).json(),
    );
    assert.ok(
      afterAliasCheck.events.some(
        (event) => event.kind === "transitionEvent" && event.toState === "ok",
      ),
    );
    const afterPush = await secondEvaluations();
    world.clock.advance(30_000);
    assert.equal(await secondEvaluations(), afterPush);

    const changedAt = world.clock.advance(1_000);
    await client.ingest(
      edgeToken,
      probeEnvelope("read-node", "new-rtt", changedAt, { rttMs: 11 }),
    );
    assert.ok((await secondEvaluations()) > afterPush);
  });
});

void it("buckets 90-day probe availability by optional IANA tz across availability endpoints and rejects invalid tz", async () => {
  const startAt = Date.UTC(2025, 2, 8, 15, 30, 0);
  await (
    await createTestWorld({ now: startAt, leaseExpiryGraceMs: 0 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken } = await client.issueEdgeToken("tz-node");

    await client.ingest(
      edgeToken,
      probeEnvelope("tz-node", "tz-0", startAt, {
        leaseMs: 7_200_000,
        serviceUp: true,
      }),
    );

    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/tz-probe.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Timezone Probe",
  source: "tz-node",
  evaluate(ctx) {
    return ctx.self.attr("service.up") ? ctx.up() : ctx.down();
  },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    // 2025-03-08 16:30 UTC is still Mar 8 in UTC, but 2025-03-09 00:30 in Asia/Shanghai.
    const nextHourAt = world.clock.advance(3_600_000);
    await client.ingest(
      edgeToken,
      probeEnvelope("tz-node", "tz-1", nextHourAt, {
        leaseMs: 7_200_000,
        serviceUp: false,
      }),
    );

    // Advance past 18:00 UTC so both 15:xx and 16:xx are complete probe_hours buckets,
    // and add a trailing partial-hour evaluation at 18:15 UTC.
    const trailingAt = Date.UTC(2025, 2, 8, 18, 15, 0);
    world.clock.advance(trailingAt - nextHourAt);
    await client.ingest(
      edgeToken,
      probeEnvelope("tz-node", "tz-2", trailingAt, {
        leaseMs: 7_200_000,
        serviceUp: true,
      }),
    );

    // Default (omitted tz) stays UTC across all three availability endpoints.
    const utcAvail = probeAvailabilityDetailSchema.parse(
      await (
        await request(`/api/probes/tz-probe/availability?at=${trailingAt}`)
      ).json(),
    );
    assert.equal(utcAvail.days.length, 90);
    assert.equal(utcAvail.from, Date.UTC(2024, 11, 9, 0, 0, 0));
    assert.equal(utcAvail.days[89]!.from, Date.UTC(2025, 2, 8, 0, 0, 0));
    assert.deepEqual(utcAvail.days[89]!.counts, { up: 2, down: 1, unknown: 0 });
    assert.deepEqual(utcAvail.counts, { up: 2, down: 1, unknown: 0 });

    const utcResult = probeResultResponseSchema.parse(
      await (
        await request(
          `/api/probes/tz-probe/result?at=${trailingAt}&include=availability`,
        )
      ).json(),
    );
    assert.deepEqual(utcResult.availability?.days[89], utcAvail.days[89]);

    const utcCollection = probeResultsCollectionSchema.parse(
      await (
        await request(
          `/api/probe-results?at=${trailingAt}&include=availability`,
        )
      ).json(),
    );
    assert.deepEqual(
      utcCollection.items[0]?.availability?.days[89],
      utcAvail.days[89],
    );

    // Asia/Shanghai (+08:00): 15:30Z is 2025-03-08 23:30 (day 88); 16:30Z and 18:15Z are 2025-03-09 (day 89).
    const shanghaiAvail = probeAvailabilityDetailSchema.parse(
      await (
        await request(
          `/api/probes/tz-probe/availability?at=${trailingAt}&tz=${encodeURIComponent("Asia/Shanghai")}`,
        )
      ).json(),
    );
    assert.equal(shanghaiAvail.days.length, 90);
    assert.equal(shanghaiAvail.from, Date.UTC(2024, 11, 9, 16, 0, 0));
    assert.equal(shanghaiAvail.days[88]!.from, Date.UTC(2025, 2, 7, 16, 0, 0));
    assert.deepEqual(shanghaiAvail.days[88]!.counts, {
      up: 1,
      down: 0,
      unknown: 0,
    });
    assert.equal(shanghaiAvail.days[89]!.from, Date.UTC(2025, 2, 8, 16, 0, 0));
    assert.deepEqual(shanghaiAvail.days[89]!.counts, {
      up: 1,
      down: 1,
      unknown: 0,
    });
    assert.deepEqual(shanghaiAvail.counts, { up: 2, down: 1, unknown: 0 });

    const shanghaiResult = probeResultResponseSchema.parse(
      await (
        await request(
          `/api/probes/tz-probe/result?at=${trailingAt}&include=availability&tz=${encodeURIComponent("Asia/Shanghai")}`,
        )
      ).json(),
    );
    assert.deepEqual(shanghaiResult.availability?.days.slice(88), [
      shanghaiAvail.days[88],
      shanghaiAvail.days[89],
    ]);

    const shanghaiCollection = probeResultsCollectionSchema.parse(
      await (
        await request(
          `/api/probe-results?at=${trailingAt}&include=availability&tz=${encodeURIComponent("Asia/Shanghai")}`,
        )
      ).json(),
    );
    assert.deepEqual(
      shanghaiCollection.items[0]?.availability?.days.slice(88),
      [shanghaiAvail.days[88], shanghaiAvail.days[89]],
    );

    // Invalid tz returns 400 on all three endpoints.
    for (const invalidTz of ["Invalid/Zone", "", "+08:00", "UTC+8"]) {
      const encoded = encodeURIComponent(invalidTz);
      assert.equal(
        (
          await request(
            `/api/probes/tz-probe/availability?at=${trailingAt}&tz=${encoded}`,
          )
        ).status,
        400,
        `availability should reject tz=${invalidTz}`,
      );
      assert.equal(
        (
          await request(
            `/api/probes/tz-probe/result?at=${trailingAt}&include=availability&tz=${encoded}`,
          )
        ).status,
        400,
        `result should reject tz=${invalidTz}`,
      );
      assert.equal(
        (
          await request(
            `/api/probe-results?at=${trailingAt}&include=availability&tz=${encoded}`,
          )
        ).status,
        400,
        `probe-results should reject tz=${invalidTz}`,
      );
    }
  });
});

void it("handles DST 23h/25h transitions, half-hour straddling boundaries without double-counting, upper Date bounds, and UTC background rules", async () => {
  // 2025-03-09 in America/New_York is a 23-hour spring-forward day (05:00Z -> next day 04:00Z).
  // Same instants also exercise Asia/Kolkata (+05:30) whose local midnight sits at 18:30Z.
  const t0 = Date.UTC(2025, 2, 8, 18, 10, 0); // 2025-03-08 23:40 IST, 2025-03-08 13:10 EST
  await (
    await createTestWorld({ now: t0, leaseExpiryGraceMs: 0 })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const request = centerRequest(world);
    const { edgeToken } = await client.issueEdgeToken("dst-node");

    await client.ingest(
      edgeToken,
      probeEnvelope("dst-node", "d-0", t0, {
        leaseMs: 86_400_000,
        serviceUp: true,
      }),
    );

    const pulled = workspacePullSchema.parse(
      await (await request("/api/workspace/pull")).json(),
    );
    const push = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/dst-probe.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "DST Probe",
  source: "dst-node",
  evaluate(ctx) {
    return ctx.self.attr("service.up") ? ctx.up() : ctx.down();
  },
} satisfies ProbeDefinition;`,
        // Background alert exposes ctx.probe().availability so we can verify it stays on 90 UTC days.
        "alerts/utc-availability-guard.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "global",
  title: "UTC Availability Guard",
  evaluate(ctx) {
    const ratio = ctx.probe("dst-probe").availability;
    return ratio !== null && ratio < 1
      ? ctx.warning({ value: ratio })
      : ctx.ok();
  },
} satisfies AlertDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    const schedule: Array<[string, number, boolean]> = [
      // Same UTC hour 18:xx as t0, but AFTER 18:30Z -> 2025-03-09 00:15 IST!
      ["d-1", Date.UTC(2025, 2, 8, 18, 45, 0), false],
      // Complete interior hour for both Kolkata (01:40 IST Mar 9) & New York (15:10 EST Mar 8).
      ["d-2", Date.UTC(2025, 2, 8, 20, 10, 0), true],
      // Just before NY Mar 9 midnight (05:00Z): 04:45Z -> NY Mar 8, Kolkata Mar 9 10:15.
      ["d-3", Date.UTC(2025, 2, 9, 4, 45, 0), false],
      // Inside NY 23h day Mar 9 (05:00Z..Mar 10 04:00Z): 05:15Z -> NY Mar 9, Kolkata Mar 9 10:45.
      ["d-4", Date.UTC(2025, 2, 9, 5, 15, 0), true],
      // Late inside NY 23h day Mar 9: Mar 10 03:30Z (23:30 EDT Mar 9!).
      ["d-5", Date.UTC(2025, 2, 10, 3, 30, 0), false],
      // After NY Mar 10 midnight (04:00Z EDT): Mar 10 04:15Z (00:15 EDT Mar 10!).
      ["d-6", Date.UTC(2025, 2, 10, 4, 15, 0), true],
    ];

    for (const [id, at, serviceUp] of schedule) {
      world.clock.advance(at - world.clock.now());
      await client.ingest(
        edgeToken,
        probeEnvelope("dst-node", id, at, {
          leaseMs: 86_400_000,
          serviceUp,
        }),
      );
    }

    const springQueryAt = Date.UTC(2025, 2, 10, 6, 30, 0);
    world.clock.advance(springQueryAt - world.clock.now());

    // 1. America/New_York across 23-hour spring-forward day (2025-03-09).
    const nySpring = probeAvailabilityDetailSchema.parse(
      await (
        await request(
          `/api/probes/dst-probe/availability?at=${springQueryAt}&tz=${encodeURIComponent("America/New_York")}`,
        )
      ).json(),
    );
    const nyMar8 = nySpring.days[87]!;
    const nyMar9 = nySpring.days[88]!;
    const nyMar10 = nySpring.days[89]!;
    assert.equal(nyMar8.from, Date.UTC(2025, 2, 8, 5, 0, 0));
    assert.equal(nyMar9.from, Date.UTC(2025, 2, 9, 5, 0, 0));
    assert.equal(nyMar10.from, Date.UTC(2025, 2, 10, 4, 0, 0));
    assert.equal(nyMar10.from - nyMar9.from, 23 * 3_600_000);
    // Mar 8 NY: d-0 (up), d-1 (down), d-2 (up), d-3 (down) -> 2 up, 2 down
    assert.deepEqual(nyMar8.counts, { up: 2, down: 2, unknown: 0 });
    // Mar 9 NY (23h): d-4 (up), d-5 (down) -> 1 up, 1 down
    assert.deepEqual(nyMar9.counts, { up: 1, down: 1, unknown: 0 });
    // Mar 10 NY: d-6 (up) -> 1 up
    assert.deepEqual(nyMar10.counts, { up: 1, down: 0, unknown: 0 });
    assert.deepEqual(nySpring.counts, { up: 4, down: 3, unknown: 0 });
    assert.equal(nySpring.availability, 4 / 7);

    // 2. Asia/Kolkata (+05:30) straddling 18:30Z midnight with zero duplication/omission.
    const kolkata = probeAvailabilityDetailSchema.parse(
      await (
        await request(
          `/api/probes/dst-probe/availability?at=${springQueryAt}&tz=${encodeURIComponent("Asia/Kolkata")}`,
        )
      ).json(),
    );
    const istMar8 = kolkata.days[87]!;
    const istMar9 = kolkata.days[88]!;
    const istMar10 = kolkata.days[89]!;
    assert.equal(istMar8.from, Date.UTC(2025, 2, 7, 18, 30, 0));
    assert.equal(istMar9.from, Date.UTC(2025, 2, 8, 18, 30, 0));
    assert.equal(istMar10.from, Date.UTC(2025, 2, 9, 18, 30, 0));
    // IST Mar 8: only d-0 (18:10Z = 23:40 IST) -> 1 up
    assert.deepEqual(istMar8.counts, { up: 1, down: 0, unknown: 0 });
    // IST Mar 9: d-1 (18:45Z = 00:15 IST), d-2 (20:10Z), d-3 (04:45Z), d-4 (05:15Z) -> 2 up, 2 down
    assert.deepEqual(istMar9.counts, { up: 2, down: 2, unknown: 0 });
    // IST Mar 10: d-5 (03:30Z = 09:00 IST), d-6 (04:15Z = 09:45 IST) -> 1 up, 1 down
    assert.deepEqual(istMar10.counts, { up: 1, down: 1, unknown: 0 });
    assert.deepEqual(kolkata.counts, { up: 4, down: 3, unknown: 0 });
    assert.equal(kolkata.availability, 4 / 7);

    // 3. Verify background alert ctx.probe().availability stays on 90 UTC days:
    //    at 2025-06-07 16:30Z, the UTC window starts 2025-03-10 00:00Z (includes d-5 down & d-6 up -> 2/3),
    //    whereas Asia/Shanghai (2025-06-08 00:30) starts 2025-03-10 16:00Z (only b-0 up -> 1.0).
    const boundaryAt = Date.UTC(2025, 5, 7, 16, 30, 0);
    world.clock.advance(boundaryAt - world.clock.now());
    await client.ingest(
      edgeToken,
      probeEnvelope("dst-node", "b-0", boundaryAt, {
        leaseMs: 86_400_000,
        serviceUp: true,
      }),
    );
    const shanghaiBoundary = probeAvailabilityDetailSchema.parse(
      await (
        await request(
          `/api/probes/dst-probe/availability?at=${boundaryAt}&tz=${encodeURIComponent("Asia/Shanghai")}`,
        )
      ).json(),
    );
    const utcBoundary = probeAvailabilityDetailSchema.parse(
      await (
        await request(`/api/probes/dst-probe/availability?at=${boundaryAt}`)
      ).json(),
    );
    assert.equal(shanghaiBoundary.availability, 1);
    assert.equal(utcBoundary.availability, 2 / 3);
    // Background alert sees UTC availability (2/3 < 1) rather than Asia/Shanghai (1), so it stays in warning!
    const activeAlerts = (await (
      await request(`/api/alerts?at=${boundaryAt}`)
    ).json()) as {
      alerts: Array<{
        alertId: string;
        status?: string;
        severity?: string;
        reading?: { value: number };
      }>;
    };
    const guardAlert = activeAlerts.alerts.find(
      (entry) => entry.alertId === "utc-availability-guard",
    );
    assert.ok(guardAlert);
    assert.equal(guardAlert.reading?.value, 2 / 3);

    // 4. America/New_York 25-hour fall-back day (2025-11-02: 04:00Z -> Nov 3 05:00Z).
    const fallStart = Date.UTC(2025, 10, 2, 4, 15, 0); // 00:15 EDT Nov 2
    const fallLate = Date.UTC(2025, 10, 3, 4, 30, 0); // 23:30 EST Nov 2 (25th hour!)
    const fallNext = Date.UTC(2025, 10, 3, 5, 15, 0); // 00:15 EST Nov 3
    for (const [id, at, serviceUp] of [
      ["f-0", fallStart, true],
      ["f-1", fallLate, false],
      ["f-2", fallNext, true],
    ] as const) {
      world.clock.advance(at - world.clock.now());
      await client.ingest(
        edgeToken,
        probeEnvelope("dst-node", id, at, {
          // Exceeds the 25-hour fall-back day so no expiry fires between f-0 and f-1.
          leaseMs: 100_000_000,
          serviceUp,
        }),
      );
    }
    const fallQueryAt = Date.UTC(2025, 10, 3, 7, 15, 0);
    world.clock.advance(fallQueryAt - world.clock.now());
    const nyFall = probeAvailabilityDetailSchema.parse(
      await (
        await request(
          `/api/probes/dst-probe/availability?at=${fallQueryAt}&tz=${encodeURIComponent("America/New_York")}`,
        )
      ).json(),
    );
    const nyNov2 = nyFall.days[88]!;
    const nyNov3 = nyFall.days[89]!;
    assert.equal(nyNov2.from, Date.UTC(2025, 10, 2, 4, 0, 0));
    assert.equal(nyNov3.from, Date.UTC(2025, 10, 3, 5, 0, 0));
    assert.equal(nyNov3.from - nyNov2.from, 25 * 3_600_000);
    assert.deepEqual(nyNov2.counts, { up: 1, down: 1, unknown: 0 });
    assert.deepEqual(nyNov3.counts, { up: 1, down: 0, unknown: 0 });

    // 5. Extreme upper JS Date bound (+8_640_000_000_000_000) succeeds cleanly in positive-offset zones.
    for (const tz of ["Asia/Shanghai", "Pacific/Kiritimati"]) {
      const upper = await request(
        `/api/probes/dst-probe/availability?at=8640000000000000&tz=${encodeURIComponent(tz)}`,
      );
      assert.equal(upper.status, 200, `upper bound failed for ${tz}`);
      const parsed = probeAvailabilityDetailSchema.parse(await upper.json());
      assert.equal(parsed.days.length, 90);
      assert.ok(parsed.days[89]!.from <= 8_640_000_000_000_000);
    }
  });
});

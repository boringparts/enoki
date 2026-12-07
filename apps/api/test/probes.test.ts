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
    assert.match(pulled.tsconfig, /"probes\/\*\*\/\*\.ts"/u);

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
    await createTestWorld()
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
    assert.ok(dryRun.changes[0]!.measurement.steps > 0);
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
    // 1 evaluation on activation at t0 + 1 sweep evaluation when clock crossed 30s at tDelete.
    assert.equal(pastAvail.counts.up, 2);
  });
});

void it("records periodic sweep evaluations on lease expiry and records failed probe outcomes without corrupting availability", async () => {
  await (
    await createTestWorld()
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
    world.clock.advance(60_000);

    const hbAvail = probeAvailabilityDetailSchema.parse(
      await (
        await request(`/api/probes/heartbeat/availability?at=${t60}`)
      ).json(),
    );
    assert.equal(hbAvail.counts.up, 1);
    assert.ok(hbAvail.counts.unknown >= 1);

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
        (observations, corrections) =>
          probes.accept(observations, at, false, corrections, true),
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
  } finally {
    database.close();
  }
});

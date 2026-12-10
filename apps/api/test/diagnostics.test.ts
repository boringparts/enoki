import assert from "node:assert/strict";
import { it } from "node:test";

import type { CenterLogEvent } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import {
  diagnosticsSnapshotSchema,
  lensResultsCollectionSchema,
  workspacePushResultSchema,
} from "@enoki/core";
import { readScenarioSamples } from "@enoki/test-scenarios";

import { archivedObserver, centerRequest } from "./center.ts";

void it("returns the admin diagnostics snapshot and records measured rule, ingest, and read work", async () => {
  const logs: CenterLogEvent[] = [];
  await (
    await createTestWorld({ log: (event) => logs.push(event) })
  ).run(async (world) => {
    const anonymous = await fetch(new URL("/api/diagnostics", world.url));
    assert.equal(anonymous.status, 401);
    assert.deepEqual(await anonymous.json(), { code: "unauthorized" });

    const request = centerRequest(world);
    assert.equal((await request("/api/diagnostics")).status, 200);
    const empty = diagnosticsSnapshotSchema.parse(
      await (await request("/api/diagnostics")).json(),
    );
    assert.deepEqual(empty.entries, []);
    assert.deepEqual(empty.edgeAgents, []);

    const [sample] = readScenarioSamples("bypass-gateway", {
      observerId: "split",
      collectorId: "builtin:system",
    });
    assert.ok(sample);
    const sampleObservedAt = sample.observedAt;
    const sendObs = archivedObserver(world);
    await sendObs({
      ...sample,
      // Exclude recorded edge.* self-observation metrics so baseline setup does not pollute the explicit diagnostics fixture below.
      output: {
        ...sample.output,
        ...(sample.output.metrics === undefined
          ? {}
          : {
              metrics: sample.output.metrics.filter(
                (metric) => !metric.key.startsWith("edge."),
              ),
            }),
      },
      leaseMs: 120_000,
    });
    world.clock.advance(sampleObservedAt + 10_000 - world.clock.now());

    const { nodes } = await (await request("/api/nodes")).json();
    const node = nodes.find(
      ({ title }: { title: string }) => title === "Bypass client",
    );
    assert.ok(node);

    const pulled = await (await request("/api/workspace/pull")).json();
    const probePath = "probes/diag-probe.ts";
    const lensPath = "lenses/diag-lens.ts";
    const seriesPath = "lenses/diag-series.ts";
    const files = {
      ...pulled.files,
      [probePath]: `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Diag probe", source: "Bypass client", ttlSeconds: 90,
  evaluate(ctx) {
    const uptime = ctx.self.metric("sys.uptime_seconds");
    return uptime !== undefined && uptime >= 0
      ? ctx.up({ value: uptime, unit: ctx.units.duration })
      : ctx.down({ value: "missing" });
  }
} satisfies ProbeDefinition;`,
      [lensPath]: `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node", kind: "stat", id: "diag-lens", title: "Diag lens",
  project(ctx) {
    const uptime = ctx.self.metric("sys.uptime_seconds");
    return uptime === undefined ? ctx.insufficient() : ctx.stat({ value: uptime });
  }
} satisfies LensDefinition;`,
      [seriesPath]: `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node", kind: "series", id: "diag-series", title: "Diag series",
  project(ctx) {
    return ctx.series({
      bucketSeconds: 3600,
      lines: [{ label: "Uptime", node: ctx.self.id, metricKey: "sys.uptime_seconds" }],
    });
  }
} satisfies LensDefinition;`,
    };
    const preview = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files,
      dryRun: true,
    });
    assert.equal(preview.status, 200, await preview.clone().text());
    const previewChanges = workspacePushResultSchema.parse(
      await preview.json(),
    ).changes;
    for (const change of previewChanges) {
      assert.ok(change.measurement.steps > 0, change.path);
      assert.ok(change.measurement.durationMs >= 0, change.path);
    }

    const pushed = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());

    const lensResults = lensResultsCollectionSchema.parse(
      await (
        await request(`/api/lens-results?scope=node&node=${node.nodeId}`)
      ).json(),
    );
    assert.ok(lensResults.items.some(({ lensId }) => lensId === "diag-lens"));

    const snapshot = diagnosticsSnapshotSchema.parse(
      await (await request("/api/diagnostics")).json(),
    );
    const probe = snapshot.entries.find(
      (entry) => entry.category === "rule" && entry.ruleId === probePath,
    );
    assert.ok(probe);
    assert.equal(probe.ruleKind, "probe");
    assert.ok(probe.stats.calls > 0);
    assert.ok(probe.stats.steps.total > 0);
    assert.ok(probe.stats.dbReads > 0);
    assert.ok(probe.stats.durationMs.max >= probe.stats.durationMs.p95);
    assert.ok(probe.stats.durationMs.max >= probe.stats.durationMs.last);

    const lens = snapshot.entries.find(
      (entry) => entry.category === "rule" && entry.ruleId === lensPath,
    );
    assert.ok(lens);
    assert.equal(lens.ruleKind, "lens");
    assert.ok(lens.stats.calls > 0);
    assert.ok(lens.stats.steps.total > 0);
    assert.ok(lens.stats.dbReads > 0);

    const seriesLens = snapshot.entries.find(
      (entry) => entry.category === "rule" && entry.ruleId === seriesPath,
    );
    assert.ok(seriesLens);
    assert.equal(seriesLens.stats.dbReads, seriesLens.stats.calls * 2);

    const ingest = snapshot.entries.find(
      (entry) => entry.category === "ingest",
    );
    assert.ok(ingest);
    assert.ok(ingest.stats.calls > 0);
    assert.ok((ingest.counters.accepted ?? 0) > 0);

    for (let index = 1; index < snapshot.entries.length; index++) {
      assert.ok(
        snapshot.entries[index - 1]!.stats.durationMs.max >=
          snapshot.entries[index]!.stats.durationMs.max,
        "entries are sorted by maximum cost",
      );
    }

    const probeLog = logs.find(
      (event) =>
        event.event === "probe_evaluation" && event.ruleId === probePath,
    );
    assert.ok(probeLog && probeLog.event === "probe_evaluation");
    assert.equal(probeLog.ruleKind, "probe");
    assert.ok(probeLog.nodeId !== null);
    assert.ok(probeLog.steps > 0);
    assert.ok(probeLog.dbReads > 0);

    const lensLog = logs.find(
      (event) => event.event === "lens_evaluation" && event.ruleId === lensPath,
    );
    assert.ok(lensLog && lensLog.event === "lens_evaluation");
    assert.equal(lensLog.ruleKind, "lens");
    assert.ok(lensLog.nodeId !== null);
    assert.ok(lensLog.steps > 0);

    // Emit edge self-observation metrics for two online collectors on `split`
    // and one fast collector on `router-2`, then let a third edge expire.
    const tDiag = world.clock.now();
    await sendObs({
      observerId: "split",
      collectorId: "builtin:network",
      collectorVersion: "1.0.0",
      envelopeId: "split-diag-net",
      observedAt: tDiag,
      leaseMs: 60_000,
      output: {
        topology: { anchors: ["host:split"] },
        metrics: [
          {
            key: "edge.collector.duration_ms",
            kind: "gauge",
            unit: "ms",
            value: 38.5,
          },
          {
            key: "edge.collector.steps",
            kind: "gauge",
            unit: "count",
            value: 310,
          },
          {
            key: "edge.buffer.backlog_count",
            kind: "gauge",
            unit: "count",
            value: 4,
          },
          {
            key: "edge.buffer.backlog_bytes",
            kind: "gauge",
            unit: "bytes",
            value: 2048,
          },
          {
            key: "edge.uplink.last_rtt_ms",
            kind: "gauge",
            unit: "ms",
            value: 14.2,
          },
          {
            key: "edge.uplink.last_success_at",
            kind: "gauge",
            unit: "count",
            value: tDiag - 1_000,
          },
        ],
      },
    });
    await sendObs({
      observerId: "router-2",
      collectorId: "builtin:system",
      collectorVersion: "1.0.0",
      envelopeId: "r2-diag-sys",
      observedAt: tDiag,
      leaseMs: 60_000,
      output: {
        topology: { anchors: ["host:router-2"] },
        attributes: { "sys.name": "Gateway 2" },
        metrics: [
          {
            key: "edge.collector.duration_ms",
            kind: "gauge",
            unit: "ms",
            value: 7.5,
          },
          {
            key: "edge.collector.steps",
            kind: "gauge",
            unit: "count",
            value: 45,
          },
          {
            key: "edge.buffer.backlog_count",
            kind: "gauge",
            unit: "count",
            value: 0,
          },
          {
            key: "edge.buffer.backlog_bytes",
            kind: "gauge",
            unit: "bytes",
            value: 0,
          },
          {
            key: "edge.uplink.last_rtt_ms",
            kind: "gauge",
            unit: "ms",
            value: 3.1,
          },
          {
            key: "edge.uplink.last_success_at",
            kind: "gauge",
            unit: "count",
            value: tDiag - 500,
          },
        ],
      },
    });
    await sendObs({
      observerId: "stale-edge",
      collectorId: "builtin:system",
      collectorVersion: "1.0.0",
      envelopeId: "stale-diag-sys",
      observedAt: tDiag - 40_000,
      leaseMs: 10_000,
      output: {
        topology: { anchors: ["host:stale-edge"] },
        attributes: { "sys.name": "Offline Edge" },
        metrics: [
          {
            key: "edge.collector.duration_ms",
            kind: "gauge",
            unit: "ms",
            value: 99,
          },
        ],
      },
    });

    const enriched = diagnosticsSnapshotSchema.parse(
      await (await request("/api/diagnostics")).json(),
    );
    assert.deepEqual(
      enriched.edgeAgents.map((entry) => entry.observerId),
      ["split", "router-2"],
    );
    const splitEdge = enriched.edgeAgents[0]!;
    assert.equal(splitEdge.title, "Bypass client");
    assert.equal(splitEdge.bufferBacklogCount, 4);
    assert.equal(splitEdge.bufferBacklogBytes, 2048);
    assert.equal(splitEdge.lastUploadRttMs, 14.2);
    assert.equal(splitEdge.lastUploadSuccessAt, tDiag - 1_000);
    assert.deepEqual(splitEdge.collectors, [
      {
        collectorId: "builtin:network",
        durationMs: 38.5,
        steps: 310,
        observedAt: tDiag,
      },
    ]);
    assert.equal(enriched.edgeAgents[1]!.title, "Gateway 2");
  });
});

void it("keeps catchup diagnostics during rule churn while ingest is over capacity", async () => {
  await (
    await createTestWorld({
      catchupMaxItems: 2,
      scheduleCatchupSlice: () => () => {},
    })
  ).run(async (world) => {
    const request = centerRequest(world);
    const observerId = "diag-queue";
    const token = await request("/api/edge-tokens", "POST", { observerId });
    assert.equal(token.status, 201);
    const { edgeToken } = (await token.json()) as { edgeToken: string };
    const now = world.clock.now();
    const ingest = (envelopeId: string, observedAt: number) =>
      fetch(new URL("/api/ingest", world.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${edgeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          observerId,
          envelopeId,
          collectorId: "builtin:system",
          collectorVersion: "1",
          observedAt,
          leaseMs: 1_000,
          output: { topology: { anchors: ["wg:diag-queue"] } },
        }),
      });
    assert.equal((await ingest("live", now)).status, 202);
    assert.equal((await ingest("queued", now - 10_000)).status, 202);
    assert.equal((await ingest("rejected", now - 5_000)).status, 503);
    const catchup = async () =>
      diagnosticsSnapshotSchema
        .parse(await (await request("/api/diagnostics")).json())
        .entries.find(({ category }) => category === "catchup");
    const initial = await catchup();
    assert.equal(initial?.gauges.depth, 2);
    assert.ok(initial.gauges.bytes! > 0);
    assert.equal(initial.gauges.oldestAt, now - 10_000);
    assert.equal(initial.counters.rejected, 1);

    const pulled = await (await request("/api/workspace/pull")).json();
    const files = { ...pulled.files };
    for (let index = 0; index < 256; index++) {
      files[`probes/diag-queue-${index}.ts`] =
        `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Queue diagnostic ${index}",
  source: "diag-queue",
  evaluate(ctx) { return ctx.up(); },
} satisfies ProbeDefinition;`;
    }
    const pushed = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    assert.deepEqual((await catchup())?.gauges, initial.gauges);
    const rejected = await ingest("rejected", now - 5_000);
    assert.equal(rejected.status, 503);
    assert.equal(rejected.headers.get("Retry-After"), "5");
    const final = await catchup();
    assert.equal(final?.counters.rejected, 2);
    assert.deepEqual(final.gauges, initial.gauges);
  });
});

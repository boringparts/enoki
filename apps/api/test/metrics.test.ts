import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";

import { startCenter, type CenterLogEvent } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import {
  metricPointResponseSchema,
  metricSampleResponseSchema,
  metricWindowSchema,
  metricWindowSurfaceSchema,
  nodeAttributesCatalogSchema,
  nodeAttributeValueResponseSchema,
  nodeDirectoryListSchema,
  nodeMetricsResponseSchema,
  type ObservationEnvelope,
} from "@enoki/core";
import { openDatabase } from "@enoki/db";
import { readScenarioSamples } from "@enoki/test-scenarios";

import { tokenHash } from "../src/auth.ts";
import { createObservability } from "../src/observability.ts";
import { createApp } from "../src/runtime.ts";
import { archivedObserver, centerRequest, metric } from "./center.ts";

void it("drains expired metric batches between center sweeps and cancels pending retention on close", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-retention-"));
  const databasePath = join(directory, "center.db");
  const first = Date.UTC(2025, 0, 1);
  const year = 365 * 24 * 60 * 60 * 1_000;
  const interval = 30_000;
  let now = first;
  let sweep: (() => void) | undefined;
  const database = openDatabase(databasePath, () => now);
  try {
    for (let batch = 0; batch < 5; batch++) {
      now = first + batch * interval;
      database.appendObservation(
        {
          observerId: "router",
          collectorId: "hardware",
          collectorVersion: "1",
          leaseMs: 60_000,
          envelopeId: `sample-${batch}`,
          observedAt: now,
          output: {
            metrics: Array.from({ length: 300 }, (_, index) => ({
              key: `sample.series${index}`,
              kind: "gauge",
              unit: "count",
              value: batch,
            })),
          },
        },
        now,
      );
    }
    now = first + year;
    const center = await startCenter({
      adminToken: "retention-admin",
      databasePath,
      port: 0,
      clock: {
        now: () => now,
        subscribe(listener) {
          sweep = listener;
          return () => {
            sweep = undefined;
          };
        },
      },
      log() {},
    });
    try {
      const query = database.sqlite.prepare(
        "SELECT count(*) AS count FROM metric_samples WHERE observed_at < ?",
      );
      assert.ok(sweep);
      for (let batch = 0; batch < 5; batch++) {
        const cutoff = first + batch * interval + 1;
        now = year + cutoff;
        sweep();
        assert.equal(query.get(cutoff)?.count, 44);
        if (batch === 4) {
          await center.close();
          assert.equal(sweep, undefined);
        }
        await setImmediate();
        assert.equal(query.get(cutoff)?.count, batch === 4 ? 44 : 0);
      }
    } finally {
      await center.close();
    }
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

void it("maps the requested HTTP window to recorded counters, boundary gaps and counter deltas", async () => {
  const [first, last] = readScenarioSamples("all-in-one", {
    observerId: "nas",
    collectorId: "builtin:network",
  });
  assert.ok(first && last && last.observedAt > first.observedAt);
  const key = "net.lan0.rx_bytes";
  await (
    await createTestWorld({ now: first.observedAt - 1 })
  ).run(async (world) => {
    const send = archivedObserver(world);
    await send(first);
    await send(last);
    const request = centerRequest(world);
    const { nodes } = await (await request("/api/nodes")).json();
    const node = nodes.find(
      (n: { claimAuthority: string }) => n.claimAuthority === "self",
    );
    const from = first.observedAt - 1;
    const at = world.clock.advance(1);
    const path = `/api${node.href}/metrics/${key}`;
    const response = await request(`${path}?from=${from}&at=${at}`);
    assert.equal(response.status, 200);
    const delta = metric(last, key) - metric(first, key);
    assert.partialDeepStrictEqual(await response.json(), {
      status: "available",
      from,
      to: at,
      delta,
      segments: [
        {
          granularity: "raw",
          points: [
            { observedAt: first.observedAt, value: metric(first, key) },
            { observedAt: last.observedAt, value: metric(last, key), delta },
          ],
        },
      ],
      gaps: [
        { from, to: first.observedAt },
        { from: last.observedAt, to: at },
      ],
    });
    assert.equal(
      (await request(`${path}?from=${from}&windowSeconds=1`)).status,
      400,
    );
    assert.equal(
      (await request(`${path}?at=${first.observedAt}&from=${at}`)).status,
      400,
    );
  });
});

void it("uses the reset day effective at the requested time for the HTTP monthly counter window", async () => {
  const startAt = Date.UTC(2025, 0, 8, 12);
  const samples = readScenarioSamples(
    "hybrid-home",
    { observerId: "proxy-2" },
    startAt,
  );
  const first = samples.find(
    (s) => s.output.attributes?.["billing.reset_day"] === 7,
  );
  const changed = samples.find(
    (s) => s.output.attributes?.["billing.reset_day"] === 8,
  );
  assert.ok(first && changed && changed.observedAt > first.observedAt);
  const routes = samples.filter((s) => s.collectorId === "builtin:network");
  assert.ok(routes.length >= 2);
  await (
    await createTestWorld({
      now: Math.min(first.observedAt, ...routes.map((s) => s.observedAt)),
    })
  ).run(async (world) => {
    const send = archivedObserver(world);
    for (const sample of [first, changed, ...routes].sort(
      (a, b) => a.observedAt - b.observedAt,
    ))
      await send(sample);
    const request = centerRequest(world);
    const { nodes } = await (await request("/api/nodes")).json();
    const node = nodes.find((n: { title: string }) => n.title === "proxy-2");
    const key = "net.lan0.rx_bytes";
    const path = `/api${node.href}/metrics/${key}`;
    // The first attribute can precede the network sample from the same collection cycle.
    const before = routes
      .filter(
        (s) =>
          s.observedAt >= first.observedAt && s.observedAt < changed.observedAt,
      )
      .at(-1);
    assert.ok(before);
    for (const [at, day] of [
      [before.observedAt, 7],
      [world.clock.now(), 8],
    ] as const) {
      const explicit = await request(
        `${path}?at=${at}&monthlyResetDayAttr=billing.reset_day`,
      );
      assert.equal(explicit.status, 200);
      const monthly = await explicit.json();
      assert.partialDeepStrictEqual(monthly, {
        status: "available",
        from: Date.UTC(2025, 0, day),
        to: at,
      });
      const named = await request(`${path}?at=${at}&window=billing`);
      assert.equal(named.status, 200);
      assert.deepEqual(await named.json(), monthly);
    }
  });
});

void it("reads metric catalog, 365-day point values, sample references and chart surfaces without running probes", async () => {
  const samples = readScenarioSamples("all-in-one", {
    observerId: "nas",
    collectorId: "builtin:network",
  });
  const first = samples[0]!;
  const second = samples[1]!;
  assert.ok(first && second && second.observedAt > first.observedAt);
  const key = "net.lan0.rx_bytes";
  const gaugeSamples = readScenarioSamples("all-in-one", {
    observerId: "nas",
    collectorId: "builtin:system",
  });
  const g0 = gaugeSamples[0]!;
  const g1 = gaugeSamples[1]!;
  assert.ok(g0 && g1);
  const evaluations: CenterLogEvent[] = [];

  await (
    await createTestWorld({
      now: g0.observedAt,
      writeFailureLog(event) {
        if (event.event === "probe_evaluation") evaluations.push(event);
      },
    })
  ).run(async (world) => {
    const send = archivedObserver(world);
    await send(g0);
    // Shift first network sample 1s after system sample so the node exists before net.lan0.rx_bytes starts.
    const firstNetwork = { ...first, observedAt: g0.observedAt + 1000 };
    const secondNetwork = {
      ...second,
      observedAt: firstNetwork.observedAt + 5000,
    };
    world.clock.advance(1000);
    await send(firstNetwork);
    const request = centerRequest(world);

    // Install a probe so we can assert metric reads never trigger probe evaluation.
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "probes/probe.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Probe", source: "nas", ttlSeconds: 60,
  evaluate() { return { state: "up", detail: "ok" } as never; }
} satisfies ProbeDefinition;`,
      },
    });
    // Actually push a valid probe and verify zero evaluations happen during metric HTTP reads.
    assert.equal(pushed.status, 422);
    const validPush = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "probes/probe.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Probe", source: "nas", ttlSeconds: 60,
  evaluate(ctx) { return ctx.self.metric("sys.uptime_seconds") >= 0 ? ctx.up() : ctx.down({ value: "missing" }); }
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(validPush.status, 200, await validPush.clone().text());

    const { nodes } = await (await request("/api/nodes")).json();
    const nas = nodes.find(
      (n: { claimAuthority: string }) => n.claimAuthority === "self",
    );
    assert.ok(nas);

    // Clear evaluation count after setup.
    evaluations.length = 0;

    // 1. Metric catalog endpoint includes descriptors, latest readings, and provenance without N+1 check runs.
    const catalogRes = await request(`/api${nas.href}/metrics`);
    assert.equal(catalogRes.status, 200);
    const catalog = nodeMetricsResponseSchema.parse(await catalogRes.json());
    assert.equal(catalog.nodeId, nas.nodeId);
    assert.equal(catalog.billingAvailable, false);
    const rxCatalogEntry = catalog.metrics.find((m) => m.key === key);
    assert.deepEqual(rxCatalogEntry, {
      key,
      kind: "counter",
      unit: "bytes",
      latest: {
        value: metric(firstNetwork, key),
        observedAt: firstNetwork.observedAt,
        provenance: {
          observerId: firstNetwork.observerId,
          collectorId: firstNetwork.collectorId,
          collectorVersion: firstNetwork.collectorVersion,
          observedAt: firstNetwork.observedAt,
        },
      },
    });
    const loadCatalogEntry = catalog.metrics.find(
      (m) => m.key === "sys.load_1m",
    );
    assert.deepEqual(loadCatalogEntry, {
      key: "sys.load_1m",
      kind: "gauge",
      unit: "count",
      latest: {
        value: metric(g0, "sys.load_1m"),
        observedAt: g0.observedAt,
        provenance: {
          observerId: g0.observerId,
          collectorId: g0.collectorId,
          collectorVersion: g0.collectorVersion,
          observedAt: g0.observedAt,
        },
      },
    });
    const earlyCatalog = nodeMetricsResponseSchema.parse(
      await (
        await request(`/api${nas.href}/metrics?at=${g0.observedAt}`)
      ).json(),
    );
    assert.equal(
      earlyCatalog.metrics.some((m) => m.key === key),
      false,
    );

    // 2. Point read anchored mid-day, verified 8 days later (raw lossless) and at 365d boundary.
    const anchor = firstNetwork.observedAt;
    const day = 86_400_000;
    world.clock.advance(8 * day);
    const pointRes = await request(
      `/api${nas.href}/metrics/${key}/value?at=${anchor}`,
    );
    assert.equal(pointRes.status, 200);
    const point = metricPointResponseSchema.parse(await pointRes.json());
    assert.equal(point.status, "available");
    assert.equal(point.sample.observedAt, anchor);
    assert.equal(point.sample.value, metric(firstNetwork, key));
    assert.equal(
      point.sample.provenance.collectorVersion,
      firstNetwork.collectorVersion,
    );

    // 3. Window with single counter sample (missing predecessor) returns insufficient while preserving raw point.
    const singleWinRes = await request(
      `/api${nas.href}/metrics/${key}?from=${anchor}&at=${anchor}`,
    );
    assert.equal(singleWinRes.status, 200);
    const singleWin = metricWindowSchema.parse(await singleWinRes.json());
    assert.equal(singleWin.status, "insufficient");
    assert.equal(singleWin.segments.length, 1);
    assert.equal(
      singleWin.segments[0]?.granularity === "raw"
        ? singleWin.segments[0].points[0]?.sampleRef
        : undefined,
      point.sample.sampleRef,
    );

    // 4. Same-millisecond samples, duplicate delivery, and out-of-order late backfill preserve order & update delta.
    const laterAt = secondNetwork.observedAt;
    const sameMsA = {
      ...secondNetwork,
      envelopeId: "same-ms-a",
      output: {
        metrics: [
          { key, kind: "counter" as const, unit: "bytes" as const, value: 120 },
        ],
      },
    };
    const sameMsB = {
      ...secondNetwork,
      envelopeId: "same-ms-b",
      output: {
        metrics: [
          { key, kind: "counter" as const, unit: "bytes" as const, value: 40 },
        ],
      },
    };
    // Deliver sameMsB first, then sameMsA (which sorts before sameMsB at the same observedAt).
    await send(sameMsB);
    await send(sameMsA);
    // Duplicate delivery must be ignored.
    await send(sameMsB);

    const bPoint = metricPointResponseSchema.parse(
      await (
        await request(`/api${nas.href}/metrics/${key}/value?at=${laterAt}`)
      ).json(),
    );
    assert.equal(bPoint.status, "available");
    assert.equal(bPoint.sample.value, 40);

    const winAfterSameMs = metricWindowSchema.parse(
      await (
        await request(
          `/api${nas.href}/metrics/${key}?from=${anchor}&at=${laterAt}`,
        )
      ).json(),
    );
    assert.equal(winAfterSameMs.status, "available");
    const rawSeg = winAfterSameMs.segments[0]!;
    assert.equal(rawSeg.granularity, "raw");
    assert.deepEqual(
      rawSeg.points.map((p) => ({ value: p.value, delta: p.delta })),
      [
        { value: metric(first, key), delta: undefined },
        {
          value: 120,
          delta: 120 < metric(first, key) ? 120 : 120 - metric(first, key),
        },
        { value: 40, delta: 40 },
      ],
    );

    // Single-sample lookup works across restart and reflects updated delta after late backfill.
    const aRef = rawSeg.points[1]!.sampleRef;
    const bRef = rawSeg.points[2]!.sampleRef;
    await world.restart();
    const bSample = metricSampleResponseSchema.parse(
      await (
        await request(`/api${nas.href}/metrics/${key}/samples/${bRef}`)
      ).json(),
    );
    assert.equal(bSample.value, 40);
    assert.equal(bSample.delta, 40);
    const aSample = metricSampleResponseSchema.parse(
      await (
        await request(`/api${nas.href}/metrics/${key}/samples/${aRef}`)
      ).json(),
    );
    assert.equal(aSample.value, 120);

    // Chart view and validation checks
    const chartRes = await request(
      `/api${nas.href}/metrics/${key}?from=${anchor}&at=${laterAt}&view=chart`,
    );
    assert.equal(chartRes.status, 200);
    metricWindowSurfaceSchema.parse(await chartRes.json());
    assert.equal(
      (await request(`/api${nas.href}/metrics/${key}?view=bad`)).status,
      400,
    );
    assert.equal(
      (await request(`/api${nas.href}/metrics/${key}/samples/not-a-ref`))
        .status,
      400,
    );
    assert.equal(
      (await request(`/api${nas.href}/metrics/sys.load_1m/samples/${bRef}`))
        .status,
      404,
    );
    assert.equal((await request(`/api/nodes/absent/metrics`)).status, 404);
    assert.equal(
      (await request(`/api${nas.href}/metrics/absent.key/value`)).status,
      404,
    );

    // Before first sample (while node already exists at g0.observedAt) & before node exists & 365-day boundary expiration
    const beforeNodeRes = await request(
      `/api${nas.href}/metrics/${key}/value?at=${g0.observedAt - 1}`,
    );
    assert.equal(beforeNodeRes.status, 404);
    const beforeFirstRes = await request(
      `/api${nas.href}/metrics/${key}/value?at=${g0.observedAt}`,
    );
    assert.equal(beforeFirstRes.status, 200);
    const beforeFirst = metricPointResponseSchema.parse(
      await beforeFirstRes.json(),
    );
    assert.equal(beforeFirst.status, "insufficient");
    assert.equal(beforeFirst.reason, "before_first_sample");

    // Retiring freezes metrics at snapshotAt and excludes post-retirement samples.
    const retiredAt = world.clock.now();
    assert.equal(
      (await request(`/api${nas.href}/retire`, "POST", {})).status,
      200,
    );
    world.clock.advance(1000);
    await send({
      ...secondNetwork,
      envelopeId: "post-retire",
      observedAt: world.clock.now(),
      output: {
        metrics: [
          {
            key,
            kind: "counter" as const,
            unit: "bytes" as const,
            value: 99999,
          },
        ],
      },
    });
    const retiredCatalog = nodeMetricsResponseSchema.parse(
      await (await request(`/api${nas.href}/metrics`)).json(),
    );
    assert.equal(retiredCatalog.retiredAt, retiredAt);
    assert.ok(retiredCatalog.snapshotAt !== undefined);
    assert.equal(
      retiredCatalog.metrics.find((m) => m.key === key)?.latest?.value,
      40,
    );
    const retiredPoint = metricPointResponseSchema.parse(
      await (await request(`/api${nas.href}/metrics/${key}/value`)).json(),
    );
    assert.equal(retiredPoint.status, "available");
    assert.equal(retiredPoint.retiredAt, retiredAt);
    assert.equal(retiredPoint.sample.value, 40);

    // Advance past anchor + 365 days
    world.clock.advance(anchor + 365 * day + 1 - world.clock.now());
    const expiredRes = await request(
      `/api${nas.href}/metrics/${key}/value?at=${anchor}`,
    );
    assert.equal(expiredRes.status, 200);
    const expiredPoint = metricPointResponseSchema.parse(
      await expiredRes.json(),
    );
    assert.equal(expiredPoint.status, "insufficient");
    assert.equal(expiredPoint.reason, "retention_expired");
    const expiredCatalog = nodeMetricsResponseSchema.parse(
      await (await request(`/api${nas.href}/metrics?at=${anchor}`)).json(),
    );
    assert.deepEqual(
      expiredCatalog.metrics.find((m) => m.key === key),
      { key, kind: "counter", unit: "bytes" },
    );
    assert.equal(
      (
        await request(
          `/api${nas.href}/metrics/${key}/samples/${point.sample.sampleRef}`,
        )
      ).status,
      404,
    );

    // Confirm none of the metric queries triggered probe evaluations!
    assert.equal(evaluations.length, 0);
  });
});

void it("resolves node aliases and retirement snapshots for metric endpoints and replays legacy metric_hours over HTTP", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-http-legacy-metrics-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "center.db");
  const start = Date.UTC(2025, 0, 1);
  const hour = 3_600_000;
  const day = 24 * hour;

  const old = new DatabaseSync(databasePath);
  old.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE edge_tokens (observer_id TEXT NOT NULL PRIMARY KEY, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL) STRICT;
    CREATE TABLE observations (observer_id TEXT NOT NULL, envelope_id TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY (observer_id, envelope_id)) STRICT;
    CREATE TABLE topology_nodes (id INTEGER PRIMARY KEY, alias_of INTEGER REFERENCES topology_nodes(id)) STRICT;
    CREATE TABLE topology_identities (identity TEXT PRIMARY KEY NOT NULL, node_id INTEGER NOT NULL REFERENCES topology_nodes(id)) STRICT;
    CREATE TABLE self_observations (observer_id TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY (observer_id, observed_at)) STRICT;
    CREATE TABLE attribute_confirmations (node_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, observer_id TEXT NOT NULL, collector_id TEXT NOT NULL, collector_version TEXT NOT NULL, envelope_id TEXT NOT NULL, observed_at INTEGER NOT NULL) STRICT;
    CREATE TABLE attribute_revisions (node_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, previous_value TEXT, first_ms INTEGER NOT NULL, last_confirmed_ms INTEGER NOT NULL, PRIMARY KEY (node_id, key, first_ms)) STRICT;
    CREATE TABLE metric_series (id INTEGER PRIMARY KEY, observer_id TEXT NOT NULL, collector_id TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, unit TEXT NOT NULL, first_at INTEGER NOT NULL, UNIQUE (observer_id, collector_id, key, kind, unit)) STRICT;
    CREATE TABLE metric_samples (series_id INTEGER NOT NULL REFERENCES metric_series(id), observed_at INTEGER NOT NULL, envelope_id TEXT NOT NULL, sample_index INTEGER NOT NULL, value REAL NOT NULL, previous_value REAL, PRIMARY KEY (series_id, observed_at, envelope_id, sample_index)) STRICT;
    CREATE INDEX metric_samples_by_age ON metric_samples(observed_at);
    CREATE TABLE metric_hours (series_id INTEGER NOT NULL REFERENCES metric_series(id), hour_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (series_id, hour_at)) STRICT;
    CREATE INDEX metric_hours_by_age ON metric_hours(hour_at);

    INSERT INTO topology_nodes VALUES (1, NULL);
    INSERT INTO topology_nodes VALUES (2, 1);
    INSERT INTO topology_identities VALUES ('observer:router', 1);
    INSERT INTO self_observations VALUES ('router', ${start + hour});
    INSERT INTO self_observations VALUES ('router', ${start + 2 * hour});
    INSERT INTO metric_series VALUES (1, 'router', 'network', 'sys.load_1m', 'gauge', 'count', ${start});
    INSERT INTO metric_hours VALUES (1, ${start + hour}, '${JSON.stringify({ kind: "gauge", count: 2, lastAt: start + 1.5 * hour, min: 1.5, avg: 2.5, max: 3.5 })}');
    INSERT INTO observations VALUES ('router', 'e-raw', ${start + 2 * hour});
    INSERT INTO attribute_confirmations VALUES (1, 'sys.name', '"router"', 'router', 'network', '0.8.0', 'e-raw', ${start + 2 * hour});
    INSERT INTO attribute_revisions VALUES (1, 'sys.name', '"router"', NULL, ${start + 2 * hour}, ${start + 2 * hour});
    INSERT INTO metric_samples VALUES (1, ${start + 2 * hour}, 'e-raw', 0, 4.25, NULL);
  `);
  old.close();

  const now = start + 10 * day;
  const center = await startCenter({
    adminToken: "legacy-metrics-admin",
    databasePath,
    port: 0,
    clock: { now: () => now },
    log() {},
  });
  try {
    const request = centerRequest({
      ...center,
      adminToken: "legacy-metrics-admin",
    });

    // Old alias n00000002 resolves to canonical n00000001.
    const catalog = nodeMetricsResponseSchema.parse(
      await (await request("/api/nodes/n00000002/metrics")).json(),
    );
    assert.equal(catalog.nodeId, "n00000001");
    assert.equal(catalog.metrics[0]?.key, "sys.load_1m");

    // Hourly-only point read refuses to fake hour.avg and returns hourly_summary_only.
    const hourlyPoint = metricPointResponseSchema.parse(
      await (
        await request(
          `/api/nodes/n00000002/metrics/sys.load_1m/value?at=${start + 1.5 * hour}`,
        )
      ).json(),
    );
    assert.deepEqual(hourlyPoint, {
      at: start + 1.5 * hour,
      nodeId: "n00000001",
      key: "sys.load_1m",
      kind: "gauge",
      unit: "count",
      status: "insufficient",
      reason: "hourly_summary_only",
      retainedFrom: now - 365 * day,
      hourlySummary: {
        hourFrom: start + hour,
        hourTo: start + 2 * hour,
        min: 1.5,
        avg: 2.5,
        max: 3.5,
      },
    });

    // Window combines legacy hourly summary and retained raw sample.
    const win = metricWindowSchema.parse(
      await (
        await request(
          `/api/nodes/n00000002/metrics/sys.load_1m?from=${start + hour}&at=${start + 2 * hour}`,
        )
      ).json(),
    );
    assert.equal(win.status, "available");
    assert.equal(win.segments.length, 2);
    assert.equal(win.segments[0]?.granularity, "hour");
    assert.equal(win.segments[1]?.granularity, "raw");
  } finally {
    await center.close();
  }
});

void it("resolves node observerId and title aliases on /metrics* and /attributes* endpoints", async () => {
  const [nasSys] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:system",
  });
  const [nasNet] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:network",
  });
  assert.ok(nasSys && nasNet);
  await (
    await createTestWorld({
      now: Math.min(nasSys.observedAt, nasNet.observedAt),
    })
  ).run(async (world) => {
    const send = archivedObserver(world);
    await send(nasSys);
    await send(nasNet);
    const customTitle = "Storage Vault";
    await send({
      ...nasSys,
      envelopeId: "rename-nas",
      observedAt: world.clock.advance(1000),
      output: { attributes: { "sys.name": customTitle } },
    });

    const request = centerRequest(world);
    const { nodes } = await (await request("/api/nodes")).json();
    const nas = nodes.find((n: { title: string }) => n.title === customTitle);
    assert.ok(nas);

    for (const ref of ["nas", customTitle]) {
      const catalog = nodeMetricsResponseSchema.parse(
        await (
          await request(`/api/nodes/${encodeURIComponent(ref)}/metrics`)
        ).json(),
      );
      assert.equal(catalog.nodeId, nas.nodeId);

      const point = metricPointResponseSchema.parse(
        await (
          await request(
            `/api/nodes/${encodeURIComponent(ref)}/metrics/net.lan0.rx_bytes/value`,
          )
        ).json(),
      );
      assert.equal(point.nodeId, nas.nodeId);
      assert.equal(point.status, "available");

      const attrs = nodeAttributesCatalogSchema.parse(
        await (
          await request(`/api/nodes/${encodeURIComponent(ref)}/attributes`)
        ).json(),
      );
      assert.equal(attrs.nodeId, nas.nodeId);

      const attrVal = nodeAttributeValueResponseSchema.parse(
        await (
          await request(
            `/api/nodes/${encodeURIComponent(ref)}/attributes/sys.name`,
          )
        ).json(),
      );
      assert.equal(attrVal.nodeId, nas.nodeId);
      assert.equal(attrVal.status, "available");
      if (attrVal.status === "available") {
        assert.equal(attrVal.value, customTitle);
      }
    }
  });
});

void it("returns 404 node_not_found on /metrics* for expired or reporter-retired unreferenced neighbors while keeping active, managed, and retained neighbors", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "enoki-metric-neighbor-expiry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const [nasSys] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:system",
  });
  const [nasTs] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:tailscale",
  });
  assert.ok(nasSys && nasTs && nasTs.leaseMs !== undefined);
  const start = Math.max(nasSys.observedAt, nasTs.observedAt);
  let now = start;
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
  const telemetry = createObservability({ now: () => now }, () => {});
  const adminToken = "metric-neighbor-admin";
  const app = createApp(spiedDb, tokenHash(adminToken), telemetry);
  const api = async (path: string, method = "GET", body?: unknown) =>
    app.request(
      new Request(`http://center.test${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${adminToken}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  const tokenRes = await api("/api/edge-tokens", "POST", { observerId: "nas" });
  assert.equal(tokenRes.status, 201);
  const { edgeToken } = (await tokenRes.json()) as { edgeToken: string };
  for (const envelope of [nasSys, nasTs]) {
    const ingestRes = await app.request(
      new Request("http://center.test/api/ingest", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${edgeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(envelope),
      }),
    );
    assert.equal(ingestRes.status, 202);
  }

  const nasId = spiedDb.nodeIdForObserver("nas")!;
  const nodes = nodeDirectoryListSchema.parse(
    await (await api("/api/nodes")).json(),
  ).nodes;
  const peer = nodes.find((n) => n.claimAuthority === "neighbor");
  assert.ok(peer);

  // Active neighbor and managed node use zero observation-graph builds.
  readObservationsCalls = 0;
  assert.equal((await api(`/api/nodes/${nasId}/metrics`)).status, 200);
  assert.equal(
    (await api(`/api/nodes/${nasId}/metrics/sys.load_1m/value`)).status,
    200,
  );
  assert.equal(
    (await api(`/api/nodes/${nasId}/metrics/sys.load_1m`)).status,
    200,
  );
  assert.equal((await api(`/api/nodes/${peer.nodeId}/metrics`)).status, 200);
  const activePeerMissingMetric = await api(
    `/api/nodes/${peer.nodeId}/metrics/sys.load_1m`,
  );
  assert.equal(activePeerMissingMetric.status, 404);
  assert.deepEqual(await activePeerMissingMetric.json(), {
    code: "metric_not_found",
  });
  assert.equal(readObservationsCalls, 0);

  // Advance past lease expiry: managed node still uses fast path, unreferenced peer returns 404 node_not_found.
  now += 60 * 60_000;
  readObservationsCalls = 0;
  assert.equal((await api(`/api/nodes/${nasId}/metrics`)).status, 200);
  assert.equal(readObservationsCalls, 0);

  for (const path of [
    `/api/nodes/${peer.nodeId}/metrics`,
    `/api/nodes/${peer.nodeId}/metrics/sys.load_1m`,
    `/api/nodes/${peer.nodeId}/metrics/sys.load_1m/value`,
  ]) {
    const res = await api(path);
    assert.equal(res.status, 404, path);
    assert.deepEqual(await res.json(), { code: "node_not_found" }, path);
  }

  // Reporter retired before lease expiry also hides unreferenced neighbor at >= retiredAt.
  const retireAt = nasTs.observedAt + 1000;
  assert.ok(retireAt < nasTs.observedAt + nasTs.leaseMs);
  now = retireAt;
  assert.equal(
    (await api(`/api/nodes/${nasId}/retire`, "POST", {})).status,
    200,
  );

  readObservationsCalls = 0;
  assert.equal(
    (await api(`/api/nodes/${peer.nodeId}/metrics?at=${retireAt - 1}`)).status,
    200,
  );
  assert.equal(readObservationsCalls, 0);

  const retiredReporterRes = await api(
    `/api/nodes/${peer.nodeId}/metrics?at=${retireAt}`,
  );
  assert.equal(retiredReporterRes.status, 404);
  assert.deepEqual(await retiredReporterRes.json(), {
    code: "node_not_found",
  });

  // Adding a guardrail retains the expired neighbor, matching full node visibility (200 OK).
  now = start + 60 * 60_000;
  assert.equal(
    (
      await api(`/api/nodes/${peer.nodeId}/guardrail`, "PUT", {
        name: "Peer Gateway",
        pointer: [],
        taboo: [],
      })
    ).status,
    200,
  );
  assert.equal((await api(`/api/nodes/${peer.nodeId}/metrics`)).status, 200);
  const retainedMetricRes = await api(
    `/api/nodes/${peer.nodeId}/metrics/sys.load_1m`,
  );
  assert.equal(retainedMetricRes.status, 404);
  assert.deepEqual(await retainedMetricRes.json(), {
    code: "metric_not_found",
  });
});

void it("aligns /metrics* node visibility with resolveNeighborId for multi-anchor ownership, primary-only fallback, conflicts, and handover", async (t) => {
  async function createHarness(tag: string) {
    const dir = await mkdtemp(join(tmpdir(), `enoki-metric-anchors-${tag}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));

    let now = 1000;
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
    const telemetry = createObservability({ now: () => now }, () => {});
    const adminToken = `metric-anchors-${tag}`;
    const app = createApp(spiedDb, tokenHash(adminToken), telemetry);
    const api = async (path: string, method = "GET", body?: unknown) =>
      app.request(
        new Request(`http://center.test${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${adminToken}`,
            ...(body === undefined
              ? {}
              : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const tokens = new Map<string, string>();
    const issueAndIngest = async (
      observerId: string,
      envelopes: ObservationEnvelope[],
    ) => {
      let edgeToken = tokens.get(observerId);
      if (edgeToken === undefined) {
        const tokenRes = await api("/api/edge-tokens", "POST", { observerId });
        assert.equal(tokenRes.status, 201);
        ({ edgeToken } = (await tokenRes.json()) as { edgeToken: string });
        tokens.set(observerId, edgeToken);
      }
      for (const envelope of envelopes) {
        const res = await app.request(
          new Request("http://center.test/api/ingest", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${edgeToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(envelope),
          }),
        );
        assert.equal(res.status, 202);
      }
    };
    return {
      spiedDb,
      api,
      issueAndIngest,
      setNow: (value: number) => {
        now = value;
      },
      resetReadCalls: () => {
        readObservationsCalls = 0;
      },
      readCalls: () => readObservationsCalls,
    };
  }

  // Counterexample 1: Multi-anchor neighbor claimed by live managed node.
  {
    const h = await createHarness("ce1");
    await h.issueAndIngest("router", [
      {
        observerId: "router",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "r-1",
        observedAt: 1000,
        leaseMs: 500,
        output: {
          topology: {
            anchors: ["tailscale:router"],
            neighbors: [{ anchors: ["mac:02:00:00:00:00:aa"] }],
          },
        },
      },
    ]);
    await h.issueAndIngest("laptop", [
      {
        observerId: "laptop",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "l-1",
        observedAt: 1600,
        leaseMs: 60_000,
        output: {
          topology: { anchors: ["tailscale:laptop"] },
          metrics: [
            { key: "sys.load_1m", kind: "gauge", unit: "count", value: 1.5 },
          ],
        },
      },
    ]);
    await h.issueAndIngest("router", [
      {
        observerId: "router",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "r-2",
        observedAt: 2000,
        leaseMs: 60_000,
        output: {
          topology: {
            anchors: ["tailscale:router"],
            neighbors: [
              { anchors: ["mac:02:00:00:00:00:aa", "tailscale:laptop"] },
            ],
          },
        },
      },
    ]);
    const oldPeerId = "n00000002";
    const laptopId = h.spiedDb.nodeIdForObserver("laptop")!;
    h.setNow(2500);
    const point = metricPointResponseSchema.parse(
      await (
        await h.api(`/api/nodes/${laptopId}/metrics/sys.load_1m/value?at=2500`)
      ).json(),
    );
    assert.equal(point.status, "available");

    for (const path of [
      `/api/nodes/${oldPeerId}/metrics?at=2500`,
      `/api/nodes/${oldPeerId}/metrics/sys.load_1m?at=2500`,
      `/api/nodes/${oldPeerId}/metrics/sys.load_1m/value?at=2500`,
      `/api/nodes/${oldPeerId}/metrics/sys.load_1m/samples/${point.sample.sampleRef}`,
    ]) {
      const res = await h.api(path);
      assert.equal(res.status, 404, path);
      assert.deepEqual(await res.json(), { code: "node_not_found" }, path);
    }

    h.resetReadCalls();
    assert.equal(
      (await h.api(`/api/nodes/${laptopId}/metrics?at=2500`)).status,
      200,
    );
    assert.equal(
      (await h.api(`/api/nodes/${laptopId}/metrics/sys.load_1m?at=2500`))
        .status,
      200,
    );
    assert.equal(
      (await h.api(`/api/nodes/${laptopId}/metrics/sys.load_1m/value?at=2500`))
        .status,
      200,
    );
    assert.equal(
      (
        await h.api(
          `/api/nodes/${laptopId}/metrics/sys.load_1m/samples/${point.sample.sampleRef}`,
        )
      ).status,
      200,
    );
    assert.equal(h.readCalls(), 0);
  }

  // Counterexample 2: Pure unmanaged multi-anchor neighbor falls back only to anchors[0].
  {
    const h = await createHarness("ce2");
    await h.issueAndIngest("router", [
      {
        observerId: "router",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "r-1",
        observedAt: 1000,
        leaseMs: 500,
        output: {
          topology: {
            anchors: ["tailscale:router"],
            neighbors: [
              { anchors: ["mac:02:00:00:00:00:01"] },
              { anchors: ["tailscale:peer2"] },
            ],
          },
        },
      },
      {
        observerId: "router",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "r-2",
        observedAt: 2000,
        leaseMs: 60_000,
        output: {
          topology: {
            anchors: ["tailscale:router"],
            neighbors: [
              { anchors: ["mac:02:00:00:00:00:01", "tailscale:peer2"] },
            ],
          },
        },
      },
    ]);
    h.setNow(2500);
    for (const path of [
      "/api/nodes/n00000003/metrics?at=2500",
      "/api/nodes/n00000003/metrics/sys.load_1m?at=2500",
      "/api/nodes/n00000003/metrics/sys.load_1m/value?at=2500",
    ]) {
      const res = await h.api(path);
      assert.equal(res.status, 404, path);
      assert.deepEqual(await res.json(), { code: "node_not_found" }, path);
    }
    h.resetReadCalls();
    assert.equal(
      (await h.api("/api/nodes/n00000002/metrics?at=2500")).status,
      200,
    );
    const missingMetric = await h.api(
      "/api/nodes/n00000002/metrics/sys.load_1m?at=2500",
    );
    assert.equal(missingMetric.status, 404);
    assert.deepEqual(await missingMetric.json(), { code: "metric_not_found" });
    assert.equal(h.readCalls(), 0);
  }

  // Counterexample 3: Shared anchor conflict and handover keep /metrics* on canonical owners with 0 graph builds.
  {
    const h = await createHarness("ce3");
    await h.issueAndIngest("nas", [
      {
        observerId: "nas",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "nas-1",
        observedAt: 1000,
        leaseMs: 400,
        output: {
          topology: { anchors: ["tailscale:shared"] },
          metrics: [
            { key: "sys.load_1m", kind: "gauge", unit: "count", value: 0.5 },
          ],
        },
      },
    ]);
    await h.issueAndIngest("laptop", [
      {
        observerId: "laptop",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "laptop-1",
        observedAt: 1200,
        leaseMs: 60_000,
        output: {
          topology: { anchors: ["tailscale:shared", "tailscale:laptop"] },
          metrics: [
            { key: "sys.load_1m", kind: "gauge", unit: "count", value: 1.2 },
          ],
        },
      },
    ]);
    await h.issueAndIngest("router", [
      {
        observerId: "router",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "router-1",
        observedAt: 1300,
        leaseMs: 60_000,
        output: {
          topology: {
            anchors: ["tailscale:router"],
            neighbors: [{ anchors: ["tailscale:shared"] }],
          },
        },
      },
      {
        observerId: "router",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "router-2",
        observedAt: 2000,
        leaseMs: 60_000,
        output: {
          topology: {
            anchors: ["tailscale:router"],
            neighbors: [{ anchors: ["tailscale:shared"] }],
          },
        },
      },
    ]);
    const nasId = h.spiedDb.nodeIdForObserver("nas")!;
    const laptopId = h.spiedDb.nodeIdForObserver("laptop")!;
    for (const at of [1350, 2500]) {
      h.setNow(at);
      h.resetReadCalls();
      const nasPoint = metricPointResponseSchema.parse(
        await (
          await h.api(`/api/nodes/${nasId}/metrics/sys.load_1m/value?at=${at}`)
        ).json(),
      );
      const laptopPoint = metricPointResponseSchema.parse(
        await (
          await h.api(
            `/api/nodes/${laptopId}/metrics/sys.load_1m/value?at=${at}`,
          )
        ).json(),
      );
      assert.equal(nasPoint.status, "available");
      assert.equal(nasPoint.sample.value, 0.5);
      assert.equal(laptopPoint.status, "available");
      assert.equal(laptopPoint.sample.value, 1.2);
      assert.equal(h.readCalls(), 0);
    }
  }
});

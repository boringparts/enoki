import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { startCenter, type CenterLogEvent } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import {
  edgeTokenListResponseSchema,
  edgeTokenSummarySchema,
  issuedEdgeTokenSchema,
  metricPointResponseSchema,
  metricSampleResponseSchema,
  metricWindowSchema,
} from "@enoki/core";
import {
  readScenarioArchive,
  readScenarioSamples,
} from "@enoki/test-scenarios";

void it("reports a ready database through anonymous health on the assigned HTTP port", async () => {
  const world = await createTestWorld();
  await world.run(async ({ url }) => {
    const response = await fetch(new URL("/api/health", url));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  });
});

void it("requires the admin bearer for every non-health API route before routing", async () => {
  const world = await createTestWorld();
  await world.run(async ({ adminToken, url }) => {
    for (const [path, method, candidate, status] of [
      ["/api/health", "HEAD", undefined, 401],
      ["/api/health", "POST", undefined, 401],
      ["/api/session", "GET", undefined, 401],
      ["/api/session", "GET", "wrong-token", 401],
      ["/api/unknown", "GET", undefined, 401],
      ["/api", "GET", undefined, 401],
      ["/api/unknown", "GET", adminToken, 404],
      ["/api/session", "GET", adminToken, 204],
      ["/api/session?at=0", "GET", adminToken, 400],
      ["/api/session?at=0", "GET", "wrong-token", 401],
      ["/api/health", "GET", undefined, 200],
    ] as const) {
      const response = await fetch(new URL(path, url), {
        method,
        headers:
          candidate === undefined
            ? {}
            : { Authorization: `Bearer ${candidate}` },
      });
      assert.equal(response.status, status, `${method} ${path}`);
      if (status === 401) {
        assert.equal(response.headers.get("www-authenticate"), "Bearer");
      }
      if (status === 204) assert.equal(await response.text(), "");
      else await response.text();
    }
  });
});

void it("attaches X-Center-Time only to authenticated API responses", async () => {
  const world = await createTestWorld();
  await world.run(async ({ adminToken, clock, url }) => {
    const [sample] = readScenarioSamples(
      "all-in-one",
      { observerId: "router", collectorId: "builtin:system" },
      clock.now(),
    );
    assert.ok(sample);
    const issued = await fetch(new URL("/api/edge-tokens", url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ observerId: sample.observerId }),
    });
    assert.equal(issued.status, 201);
    const { edgeToken } = (await issued.json()) as { edgeToken: string };

    clock.advance(42_000);
    const expected = String(clock.now());

    const health = await fetch(new URL("/api/health", url));
    assert.equal(health.status, 200);
    assert.equal(health.headers.get("X-Center-Time"), null);
    await health.text();

    const unauth = await fetch(new URL("/api/session", url));
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get("X-Center-Time"), null);
    await unauth.text();

    const session = await fetch(new URL("/api/session", url), {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(session.status, 204);
    assert.equal(session.headers.get("X-Center-Time"), expected);
    await session.text();

    const ingest = await fetch(new URL("/api/ingest", url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(sample),
    });
    assert.equal(ingest.status, 202);
    assert.equal(ingest.headers.get("X-Center-Time"), expected);
    await ingest.text();
  });
});

void it("issues, lists and selectively revokes observer-bound edge credentials", async () => {
  const world = await createTestWorld();
  await world.run(async ({ url, adminToken, clock }) => {
    const credentialsUrl = new URL("/api/edge-tokens", url);
    const admin = { Authorization: `Bearer ${adminToken}` };
    const credentials = new Map<string, string>();

    const [router, nas] = ["router", "nas"].map(
      (observerId) =>
        readScenarioSamples(
          "all-in-one",
          { observerId, collectorId: "builtin:system" },
          clock.now(),
        )[0]!,
    );
    for (const observerId of [router!.observerId, nas!.observerId]) {
      const response = await fetch(credentialsUrl, {
        method: "POST",
        headers: { ...admin, "Content-Type": "application/json" },
        body: JSON.stringify({ observerId }),
      });
      assert.equal(response.status, 201);
      const issued = issuedEdgeTokenSchema.parse(await response.json());
      assert.deepEqual(issued, {
        observerId,
        createdAt: clock.now(),
        edgeToken: issued.edgeToken,
      });
      credentials.set(observerId, issued.edgeToken);
    }
    const routerA = credentials.get("router")!;
    const routerB = credentials.get("nas")!;
    assert.notEqual(routerA, routerB);

    for (const invalidBody of [{ observerId: ".bad" }, {}, null]) {
      const invalid = await fetch(credentialsUrl, {
        method: "POST",
        headers: { ...admin, "Content-Type": "application/json" },
        body: JSON.stringify(invalidBody),
      });
      assert.equal(invalid.status, 400);
      assert.deepEqual(await invalid.json(), { code: "invalid_observer" });
    }

    const duplicate = await fetch(credentialsUrl, {
      method: "POST",
      headers: { ...admin, "Content-Type": "application/json" },
      body: JSON.stringify({ observerId: "router" }),
    });
    assert.equal(duplicate.status, 409);
    await duplicate.text();

    const listed = await fetch(credentialsUrl, { headers: admin });
    assert.equal(listed.status, 200);
    const listedBody = edgeTokenListResponseSchema.parse(await listed.json());
    assert.deepEqual(listedBody, {
      tokens: ["nas", "router"].map((observerId) => ({
        observerId,
        createdAt: clock.now(),
      })),
    });

    const single = await fetch(new URL("/api/edge-tokens/router", url), {
      headers: admin,
    });
    assert.equal(single.status, 200);
    const singleRaw = (await single.json()) as Record<string, unknown>;
    const singleBody = edgeTokenSummarySchema.parse(singleRaw);
    assert.deepEqual(singleBody, listedBody.tokens[1]);
    assert.deepEqual(Object.keys(singleRaw).toSorted(), [
      "createdAt",
      "observerId",
    ]);

    // Valid observer IDs containing colons/dots round-trip cleanly across issue, single-get, list, and revoke.
    const encodedId = "edge:1.test";
    const issuedEncoded = await fetch(credentialsUrl, {
      method: "POST",
      headers: { ...admin, "Content-Type": "application/json" },
      body: JSON.stringify({ observerId: encodedId }),
    });
    assert.equal(issuedEncoded.status, 201);
    await issuedEncoded.text();
    const fetchedEncoded = await fetch(
      new URL(`/api/edge-tokens/${encodeURIComponent(encodedId)}`, url),
      { headers: admin },
    );
    assert.equal(fetchedEncoded.status, 200);
    assert.deepEqual(await fetchedEncoded.json(), {
      observerId: encodedId,
      createdAt: clock.now(),
    });
    const revokedEncoded = await fetch(
      new URL(`/api/edge-tokens/${encodeURIComponent(encodedId)}`, url),
      { method: "DELETE", headers: admin },
    );
    assert.equal(revokedEncoded.status, 204);

    for (const [method, path, candidate, status, code] of [
      ["GET", "/api/session", routerA, 401, "unauthorized"],
      ["GET", "/api/session?at=0", routerA, 401, "unauthorized"],
      ["GET", "/api/edge-tokens", undefined, 401, "unauthorized"],
      ["GET", "/api/edge-tokens", "wrong-token", 401, "unauthorized"],
      ["GET", "/api/edge-tokens", routerA, 401, "unauthorized"],
      ["POST", "/api/edge-tokens", undefined, 401, "unauthorized"],
      ["POST", "/api/edge-tokens", "wrong-token", 401, "unauthorized"],
      ["POST", "/api/edge-tokens", routerA, 401, "unauthorized"],
      ["DELETE", "/api/edge-tokens/router", undefined, 401, "unauthorized"],
      ["DELETE", "/api/edge-tokens/router", "wrong-token", 401, "unauthorized"],
      ["DELETE", "/api/edge-tokens/router", routerA, 401, "unauthorized"],
      ["GET", "/api/edge-tokens?at=0", adminToken, 400, "invalid_query"],
      ["GET", "/api/edge-tokens?at=0", routerA, 401, "unauthorized"],
      ["GET", "/api/edge-tokens/router?at=0", adminToken, 400, "invalid_query"],
      ["GET", "/api/edge-tokens/router?at=0", routerA, 401, "unauthorized"],
      ["GET", "/api/edge-tokens/router", undefined, 401, "unauthorized"],
      ["GET", "/api/edge-tokens/router", "wrong-token", 401, "unauthorized"],
      ["GET", "/api/edge-tokens/router", routerA, 401, "unauthorized"],
      [
        "GET",
        "/api/edge-tokens/wrong%2Fobserver",
        adminToken,
        400,
        "invalid_observer",
      ],
      ["GET", "/api/edge-tokens/.bad", adminToken, 400, "invalid_observer"],
      [
        "GET",
        "/api/edge-tokens/absent",
        adminToken,
        404,
        "edge_token_not_found",
      ],
      ["GET", "/api/notification-sink?at=0", adminToken, 400, "invalid_query"],
      ["GET", "/api/notification-sink?at=0", routerA, 401, "unauthorized"],
    ] as const) {
      const response = await fetch(new URL(path, url), {
        method,
        headers:
          candidate === undefined
            ? {}
            : { Authorization: `Bearer ${candidate}` },
      });
      assert.equal(response.status, status, `${method} ${path} (${candidate})`);
      assert.deepEqual(await response.json(), { code }, path);
    }

    for (const [token, observerId, status] of [
      [adminToken, "router", 401],
      [routerA, "nas", 403],
      [routerA, "router", 202],
    ] as const) {
      const received = await fetch(new URL("/api/ingest", url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(observerId === "router" ? router : nas),
      });
      assert.equal(received.status, status);
      await received.text();
    }
    const revoked = await fetch(new URL("/api/edge-tokens/router", url), {
      method: "DELETE",
      headers: admin,
    });
    assert.equal(revoked.status, 204);
    assert.equal(await revoked.text(), "");
    const revokedSingle = await fetch(new URL("/api/edge-tokens/router", url), {
      headers: admin,
    });
    assert.equal(revokedSingle.status, 404);
    assert.deepEqual(await revokedSingle.json(), {
      code: "edge_token_not_found",
    });
    const duplicateRevoke = await fetch(
      new URL("/api/edge-tokens/router", url),
      { method: "DELETE", headers: admin },
    );
    assert.equal(duplicateRevoke.status, 404);
    assert.deepEqual(await duplicateRevoke.json(), {
      code: "edge_token_not_found",
    });

    const remaining = await fetch(credentialsUrl, { headers: admin });
    assert.deepEqual(await remaining.json(), {
      tokens: [{ observerId: "nas", createdAt: clock.now() }],
    });
    for (const [token, observerId, status] of [
      [routerA, "router", 401],
      [routerB, "nas", 202],
    ] as const) {
      const received = await fetch(new URL("/api/ingest", url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(observerId === "router" ? router : nas),
      });
      assert.equal(received.status, status);
      await received.text();
    }

    // Re-issuing for a revoked observer delivers a fresh token without reviving the old one.
    clock.advance(50);
    const reissuedRes = await fetch(credentialsUrl, {
      method: "POST",
      headers: { ...admin, "Content-Type": "application/json" },
      body: JSON.stringify({ observerId: "router" }),
    });
    assert.equal(reissuedRes.status, 201);
    const reissued = issuedEdgeTokenSchema.parse(await reissuedRes.json());
    assert.notEqual(reissued.edgeToken, routerA);
    assert.equal(reissued.createdAt, clock.now());
    const reissuedMeta = await fetch(new URL("/api/edge-tokens/router", url), {
      headers: admin,
    });
    assert.equal(reissuedMeta.status, 200);
    assert.deepEqual(await reissuedMeta.json(), {
      observerId: "router",
      createdAt: clock.now(),
    });
    assert.equal(
      (
        await fetch(new URL("/api/ingest", url), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${routerA}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(router),
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(new URL("/api/ingest", url), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${reissued.edgeToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(router),
        })
      ).status,
      202,
    );
  });
});

void it("reports an unavailable database without exposing its internal error", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-readiness-"));
  const logs: CenterLogEvent[] = [];
  try {
    const center = await startCenter({
      adminToken: "admin-token-that-must-not-be-logged",
      databasePath: directory,
      port: 0,
      log: (event) => logs.push(event),
    });
    try {
      const response = await fetch(new URL("/api/health", center.url));
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { ok: false });

      const session = await fetch(new URL("/api/session", center.url), {
        headers: {
          Authorization: "Bearer admin-token-that-must-not-be-logged",
        },
      });
      assert.equal(session.status, 204);
      for (const path of [
        "/api/edge-tokens",
        "/api/edge-tokens/router",
        "/api/notification-sink",
      ]) {
        const unavailable = await fetch(new URL(path, center.url), {
          headers: {
            Authorization: "Bearer admin-token-that-must-not-be-logged",
          },
        });
        assert.equal(unavailable.status, 503, path);
        assert.deepEqual(await unavailable.json(), {
          code: "database_unavailable",
        });
      }
      const ingestUnavailable = await fetch(
        new URL("/api/ingest", center.url),
        {
          method: "POST",
          headers: {
            Authorization: "Bearer admin-token-that-must-not-be-logged",
            "Content-Type": "application/json",
          },
          body: "{}",
        },
      );
      assert.equal(ingestUnavailable.status, 401);
      assert.deepEqual(await ingestUnavailable.json(), {
        code: "unauthorized",
      });
      assert.ok(
        logs.some(
          (log) =>
            log.event === "internal_error" &&
            log.errorCode === "database_open_failed" &&
            log.durationMs >= 0,
        ),
      );
      assert.ok(
        logs.some(
          (log) =>
            log.event === "diagnostics" &&
            log.recentInternalErrors.some(
              (error) => error.errorCode === "database_open_failed",
            ),
        ),
      );
      assert.ok(
        logs.some(
          (log) =>
            log.event === "request" &&
            log.status === 503 &&
            log.errorCode === "database_unavailable" &&
            log.durationMs >= 0,
        ),
      );
      assert.doesNotMatch(
        JSON.stringify(logs),
        /admin-token-that-must-not-be-logged|enoki-readiness-/u,
      );
    } finally {
      await center.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void it("dumps safe request diagnostics and reaps a child when a world assertion fails", async () => {
  const logs: CenterLogEvent[] = [];
  const world = await createTestWorld({
    writeFailureLog: (event) => logs.push(event),
  });
  const wrongToken = "secret-supplied-in-authorization-and-path";
  const assertionFailure = new Error("Expected test assertion failure");
  let closedChild = false;
  await assert.rejects(
    world.run(async ({ track, url, clock }) => {
      const child = track(
        spawn(
          process.execPath,
          ["-e", "process.stdout.write('ready'); setInterval(() => {}, 1000);"],
          {
            stdio: ["ignore", "pipe", "ignore"],
          },
        ),
      );
      child.once("close", () => {
        closedChild = true;
      });
      await once(child.stdout, "data");
      const observedAt = clock.advance(1234);
      const response = await fetch(
        new URL(`/api/${wrongToken}?token=${wrongToken}`, url),
        {
          headers: { Authorization: `Bearer ${wrongToken}` },
        },
      );
      assert.equal(response.status, 401);
      await response.text();
      assert.equal(clock.now(), observedAt);
      throw assertionFailure;
    }),
    (error) => error === assertionFailure,
  );
  assert.equal(closedChild, true);
  assert.ok(
    logs.some(
      (log) =>
        log.event === "request" &&
        log.status === 401 &&
        log.errorCode === "unauthorized" &&
        log.durationMs >= 0,
    ),
  );
  assert.doesNotMatch(JSON.stringify(logs), new RegExp(wrongToken, "u"));
  await assert.rejects(fetch(new URL("/api/health", world.url)));
});

void it("retains an issued edge credential when the center restarts on the same datastore", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-restart-"));
  const options = {
    adminToken: "restart-test-key",
    databasePath: join(directory, "enoki.db"),
    port: 0,
    log() {},
  };
  const [sample] = readScenarioSamples("all-in-one", {
    observerId: "router",
    collectorId: "builtin:system",
  });
  assert.ok(sample);
  const { observerId } = sample;
  const headers = {
    Authorization: `Bearer ${options.adminToken}`,
    "Content-Type": "application/json",
  };
  try {
    const first = await startCenter(options);
    let edgeToken: string;
    try {
      const issued = await fetch(new URL("/api/edge-tokens", first.url), {
        method: "POST",
        headers,
        body: JSON.stringify({ observerId }),
      });
      assert.equal(issued.status, 201);
      ({ edgeToken } = (await issued.json()) as { edgeToken: string });
    } finally {
      await first.close();
    }
    const restarted = await startCenter(options);
    try {
      const response = await fetch(new URL("/api/ingest", restarted.url), {
        method: "POST",
        headers: { ...headers, Authorization: `Bearer ${edgeToken}` },
        body: JSON.stringify(sample),
      });
      assert.equal(response.status, 202);
      assert.deepEqual(await response.json(), { ok: true });
    } finally {
      await restarted.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void it("ingests single envelopes, batches, and offline backfills with per-observer deduplication and structured provenance", async () => {
  const routerSamples = readScenarioSamples("all-in-one", {
    observerId: "router",
    collectorId: "builtin:system",
  });
  const nasSamples = readScenarioSamples("all-in-one", {
    observerId: "nas",
    collectorId: "builtin:system",
  });
  const recoveryBatch = readScenarioArchive("bypass-gateway")
    .phases.flatMap((phase) => phase.batches)
    .find(
      (batch) =>
        batch.observerId === "split" &&
        "envelopes" in batch.body &&
        batch.body.envelopes.length > 1 &&
        batch.body.disconnectionRecord !== undefined,
    );
  assert.ok(
    routerSamples.length >= 3 &&
      nasSamples.length >= 2 &&
      recoveryBatch &&
      "envelopes" in recoveryBatch.body &&
      recoveryBatch.body.disconnectionRecord,
  );
  const batchBody = recoveryBatch.body;
  const dr = batchBody.disconnectionRecord;
  assert.ok(dr);
  const [r0, r1, r2] = routerSamples;
  const [n0, n1] = nasSamples;
  assert.ok(r0 && r1 && r2 && n0 && n1);
  const startAt = Math.max(r2.observedAt, recoveryBatch.receivedAt) + 60_000;

  await (
    await createTestWorld({ now: startAt })
  ).run(async ({ url, adminToken }) => {
    const adminHeaders = {
      Authorization: `Bearer ${adminToken}`,
      "Content-Type": "application/json",
    };
    const tokens = new Map<string, string>();
    for (const observerId of ["router", "nas", "split"]) {
      const issued = await fetch(new URL("/api/edge-tokens", url), {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ observerId }),
      });
      assert.equal(issued.status, 201);
      tokens.set(
        observerId,
        issuedEdgeTokenSchema.parse(await issued.json()).edgeToken,
      );
    }
    const routerToken = tokens.get("router")!;
    const nasToken = tokens.get("nas")!;
    const splitToken = tokens.get("split")!;

    const ingest = (token: string, body: unknown) =>
      fetch(new URL("/api/ingest", url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

    // 1. Single envelope ingest with structured attributes, metrics, and provenance.
    const singleRes = await ingest(routerToken, r0);
    assert.equal(singleRes.status, 202);
    assert.deepEqual(await singleRes.json(), { ok: true });

    const nodesRes = await fetch(new URL("/api/nodes", url), {
      headers: adminHeaders,
    });
    const { nodes } = (await nodesRes.json()) as {
      nodes: { nodeId: string; title: string }[];
    };
    const routerNode = nodes.find((n) => n.title === "Virtual router");
    assert.ok(routerNode);

    const detailRes = await fetch(
      new URL(`/api/nodes/${routerNode.nodeId}`, url),
      { headers: adminHeaders },
    );
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as {
      attributes: Record<string, unknown>;
      attributeRevisions: Record<
        string,
        { provenance: unknown; value: unknown }
      >;
    };
    assert.equal(detail.attributes["sys.name"], "Virtual router");
    assert.deepEqual(detail.attributeRevisions["sys.name"]?.provenance, {
      observerId: r0.observerId,
      collectorId: r0.collectorId,
      collectorVersion: r0.collectorVersion,
      observedAt: r0.observedAt,
    });

    const point = metricPointResponseSchema.parse(
      await (
        await fetch(
          new URL(
            `/api/nodes/${routerNode.nodeId}/metrics/sys.uptime_seconds/value`,
            url,
          ),
          { headers: adminHeaders },
        )
      ).json(),
    );
    assert.equal(point.status, "available");
    const r0Uptime = r0.output.metrics?.find(
      (m) => m.key === "sys.uptime_seconds",
    )?.value;
    assert.equal(point.sample.value, r0Uptime);
    assert.equal(point.sample.observedAt, r0.observedAt);
    assert.deepEqual(point.sample.provenance, {
      observerId: r0.observerId,
      collectorId: r0.collectorId,
      collectorVersion: r0.collectorVersion,
      observedAt: r0.observedAt,
    });

    const sampleDetail = metricSampleResponseSchema.parse(
      await (
        await fetch(
          new URL(
            `/api/nodes/${routerNode.nodeId}/metrics/sys.uptime_seconds/samples/${encodeURIComponent(point.sample.sampleRef)}`,
            url,
          ),
          { headers: adminHeaders },
        )
      ).json(),
    );
    assert.equal(sampleDetail.value, r0Uptime);
    assert.deepEqual(sampleDetail.provenance, point.sample.provenance);

    // 2. Batch input deduplicating already-seen r0 while accepting r1, plus single duplicate rejection of mutated r1.
    const batchRes = await ingest(routerToken, { envelopes: [r0, r1] });
    assert.equal(batchRes.status, 202);
    const duplicateMutated = {
      ...r1,
      output: {
        ...r1.output,
        metrics: r1.output.metrics?.map((m) =>
          m.key === "sys.uptime_seconds" ? { ...m, value: 999_999 } : m,
        ),
      },
    };
    assert.equal((await ingest(routerToken, duplicateMutated)).status, 202);

    const window = metricWindowSchema.parse(
      await (
        await fetch(
          new URL(
            `/api/nodes/${routerNode.nodeId}/metrics/sys.uptime_seconds?from=${r0.observedAt - 1}&at=${startAt}`,
            url,
          ),
          { headers: adminHeaders },
        )
      ).json(),
    );
    assert.equal(window.segments.length, 1);
    assert.equal(window.segments[0]?.granularity, "raw");
    const r1Uptime = r1.output.metrics?.find(
      (m) => m.key === "sys.uptime_seconds",
    )?.value;
    assert.deepEqual(
      window.segments[0]?.points.map((p) => ({
        observedAt: p.observedAt,
        value: p.value,
      })),
      [
        { observedAt: r0.observedAt, value: r0Uptime },
        { observedAt: r1.observedAt, value: r1Uptime },
      ],
    );

    // 3. Another observer reusing the same envelopeId is accepted independently.
    const sharedEnvelopeIdNas = { ...n0, envelopeId: r0.envelopeId };
    assert.equal((await ingest(nasToken, sharedEnvelopeIdNas)).status, 202);
    const afterNasNodes = (
      (await (
        await fetch(new URL("/api/nodes", url), { headers: adminHeaders })
      ).json()) as { nodes: { nodeId: string; title: string }[] }
    ).nodes;
    const nasNode = afterNasNodes.find((n) => n.title === "Virtual NAS");
    assert.ok(nasNode);
    const nasPoint = metricPointResponseSchema.parse(
      await (
        await fetch(
          new URL(
            `/api/nodes/${nasNode.nodeId}/metrics/sys.uptime_seconds/value`,
            url,
          ),
          { headers: adminHeaders },
        )
      ).json(),
    );
    assert.equal(nasPoint.status, "available");
    assert.deepEqual(nasPoint.sample.provenance, {
      observerId: "nas",
      collectorId: n0.collectorId,
      collectorVersion: n0.collectorVersion,
      observedAt: n0.observedAt,
    });

    // 4. Admin token is rejected on ingest (401), and cross-observer mixed batch is rejected atomically (403).
    assert.equal((await ingest(adminToken, r2)).status, 401);
    const mixedBatch = await ingest(routerToken, { envelopes: [r2, n1] });
    assert.equal(mixedBatch.status, 403);
    assert.deepEqual(await mixedBatch.json(), { code: "observer_mismatch" });
    const afterRejectPoint = metricPointResponseSchema.parse(
      await (
        await fetch(
          new URL(
            `/api/nodes/${routerNode.nodeId}/metrics/sys.uptime_seconds/value`,
            url,
          ),
          { headers: adminHeaders },
        )
      ).json(),
    );
    assert.equal(afterRejectPoint.status, "available");
    assert.equal(afterRejectPoint.sample.observedAt, r1.observedAt);

    // 5. Offline backfill batch commits multi-collector data, provenance, and disconnectionRecord in one transaction.
    const backfillRes = await ingest(splitToken, batchBody);
    assert.equal(backfillRes.status, 202);
    const splitNode = (
      (await (
        await fetch(new URL("/api/nodes", url), { headers: adminHeaders })
      ).json()) as { nodes: { nodeId: string; title: string }[] }
    ).nodes.find((n) => n.title === "Bypass client");
    assert.ok(splitNode);
    const splitSys = batchBody.envelopes.find(
      (e) => e.collectorId === "builtin:system",
    );
    assert.ok(splitSys);
    const splitPoint = metricPointResponseSchema.parse(
      await (
        await fetch(
          new URL(
            `/api/nodes/${splitNode.nodeId}/metrics/sys.uptime_seconds/value?at=${startAt}`,
            url,
          ),
          { headers: adminHeaders },
        )
      ).json(),
    );
    assert.equal(splitPoint.status, "available");
    assert.equal(splitPoint.sample.observedAt, splitSys.observedAt);
    assert.deepEqual(splitPoint.sample.provenance, {
      observerId: "split",
      collectorId: splitSys.collectorId,
      collectorVersion: splitSys.collectorVersion,
      observedAt: splitSys.observedAt,
    });
    const timeline = (await (
      await fetch(
        new URL(`/api/timeline?from=${dr.startedAt}&at=${dr.recoveredAt}`, url),
        { headers: adminHeaders },
      )
    ).json()) as { events: Record<string, unknown>[] };
    assert.ok(
      timeline.events.some(
        (event) =>
          event.kind === "disconnectionRecord" &&
          event.observerId === "split" &&
          event.recoveredAt === dr.recoveredAt,
      ),
    );
  });
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { startCenter, type CenterLogEvent } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";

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
      await response.text();
    }
  });
});

void it("issues, lists and selectively revokes observer-bound edge credentials", async () => {
  const world = await createTestWorld();
  await world.run(async ({ url, adminToken, clock }) => {
    const credentialsUrl = new URL("/api/edge-tokens", url);
    const admin = { Authorization: `Bearer ${adminToken}` };
    const credentials = new Map<string, string>();

    for (const observerId of ["router-a", "router-b"]) {
      const response = await fetch(credentialsUrl, {
        method: "POST",
        headers: { ...admin, "Content-Type": "application/json" },
        body: JSON.stringify({ observerId }),
      });
      assert.equal(response.status, 201);
      const issued = (await response.json()) as { edgeToken: string };
      assert.match(issued.edgeToken, /^[A-Za-z0-9_-]{43}$/u);
      assert.deepEqual(issued, {
        observerId,
        createdAt: clock.now(),
        edgeToken: issued.edgeToken,
      });
      credentials.set(observerId, issued.edgeToken);
    }
    const routerA = credentials.get("router-a")!;
    const routerB = credentials.get("router-b")!;
    assert.notEqual(routerA, routerB);

    const duplicate = await fetch(credentialsUrl, {
      method: "POST",
      headers: { ...admin, "Content-Type": "application/json" },
      body: JSON.stringify({ observerId: "router-a" }),
    });
    assert.equal(duplicate.status, 409);
    await duplicate.text();

    const listed = await fetch(credentialsUrl, { headers: admin });
    assert.equal(listed.status, 200);
    assert.deepEqual(await listed.json(), {
      tokens: ["router-a", "router-b"].map((observerId) => ({
        observerId,
        createdAt: clock.now(),
      })),
    });
    const denied = await fetch(credentialsUrl, {
      headers: { Authorization: `Bearer ${routerA}` },
    });
    assert.equal(denied.status, 401);
    await denied.text();

    for (const [token, observerId, status] of [
      [adminToken, "router-a", 401],
      [routerA, "router-b", 403],
      [routerA, "router-a", 202],
    ] as const) {
      const received = await fetch(new URL("/api/ingest", url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          observerId,
          envelopeId: "snapshot-1",
          collectorId: "fixture:system",
          collectorVersion: "v1",
          output: {},
          observedAt: clock.now(),
        }),
      });
      assert.equal(received.status, status);
      await received.text();
    }
    const revoked = await fetch(new URL("/api/edge-tokens/router-a", url), {
      method: "DELETE",
      headers: admin,
    });
    assert.equal(revoked.status, 204);
    const remaining = await fetch(credentialsUrl, { headers: admin });
    assert.deepEqual(await remaining.json(), {
      tokens: [{ observerId: "router-b", createdAt: clock.now() }],
    });
    for (const [token, observerId, status] of [
      [routerA, "router-a", 401],
      [routerB, "router-b", 202],
    ] as const) {
      const received = await fetch(new URL("/api/ingest", url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          observerId,
          envelopeId: "snapshot-2",
          collectorId: "fixture:system",
          collectorVersion: "v1",
          output: {},
          observedAt: clock.now(),
        }),
      });
      assert.equal(received.status, status);
      await received.text();
    }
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

void it(
  "serves the same authorization over an owner-only local Unix socket",
  { skip: process.platform === "win32" },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "enoki-socket-"));
    const socketPath = join(directory, "run", "center.sock");
    const adminToken = "socket-test-key";
    try {
      const center = await startCenter({
        adminToken,
        databasePath: join(directory, "enoki.db"),
        port: 0,
        socketPath,
        log() {},
      });
      try {
        assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
        for (const [headers, status] of [
          [{}, 401],
          [{ Authorization: `Bearer ${adminToken}` }, 204],
        ] as const) {
          const outgoing = request({
            socketPath,
            path: "/api/session",
            headers: { ...headers, Host: "localhost" },
          });
          outgoing.end();
          const [response] = await once(outgoing, "response");
          assert.equal(response.statusCode, status);
          response.resume();
        }
      } finally {
        await center.close();
      }
      await assert.rejects(stat(socketPath), { code: "ENOENT" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

void it("retains an issued edge credential when the center restarts on the same datastore", async () => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-restart-"));
  const options = {
    adminToken: "restart-test-key",
    databasePath: join(directory, "enoki.db"),
    port: 0,
    log() {},
  };
  const observerId = "persisted-router";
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
        body: JSON.stringify({
          observerId,
          envelopeId: "after-restart",
          collectorId: "fixture:system",
          collectorVersion: "v1",
          output: {},
          observedAt: 1_730_000_000_000,
        }),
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

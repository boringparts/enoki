import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { it } from "node:test";
import { setTimeout } from "node:timers/promises";

import { createTestWorld } from "@enoki/api/testing";
import {
  checkEvaluationsResponseSchema,
  checkResultResponseSchema,
} from "@enoki/core";
import {
  createScenarioClient,
  loadNetworkScenario,
  readScenarioSamples,
} from "@enoki/test-scenarios";

import { centerRequest, metric } from "./center.ts";

void it("retries a rejected transition with the same idempotency key and drains the in-flight retry before stopping", async (t) => {
  const attempts: { body: string; key: string | string[] | undefined }[] = [];
  let retry: ServerResponse | undefined;
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    attempts.push({
      body: Buffer.concat(chunks).toString(),
      key: req.headers["idempotency-key"],
    });
    if (attempts.length === 1) res.writeHead(204).end();
    else if (attempts.length === 2) res.writeHead(503).end();
    else retry = res;
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  t.after(() => {
    receiver.closeAllConnections();
    return new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const address = receiver.address();
  assert.ok(address && typeof address === "object");
  let failed = false;
  const world = await createTestWorld({
    writeFailureLog(event) {
      if (
        event.event === "internal_error" &&
        event.errorCode === "notification_delivery_failed"
      )
        failed = true;
    },
  });
  await world.run(async () => {
    await loadNetworkScenario(world, "bypass-gateway");
    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const put = await fetch(new URL("/api/notification-sink", world.url), {
      method: "PUT",
      headers,
      body: JSON.stringify({ url: `http://127.0.0.1:${address.port}/events` }),
    });
    assert.equal(put.status, 204);
    for (const verdict of [
      "ctx.up()",
      'ctx.down("Route unavailable")',
      "ctx.up()",
    ]) {
      world.clock.advance(1);
      const { state, files } = await (
        await fetch(new URL("/api/workspace/pull", world.url), { headers })
      ).json();
      files["checks/route.ts"] =
        `import type { CheckDefinition } from "@enoki/sdk";
export default { name: "Route", source: "Primary router", ttlSeconds: 60,
  evaluate(ctx) { return ${verdict}; }
} satisfies CheckDefinition;`;
      const response = await fetch(new URL("/api/workspace/push", world.url), {
        method: "POST",
        headers,
        body: JSON.stringify({ state, files }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      if (verdict.includes("ctx.down"))
        await t.waitFor(() => assert.equal(attempts.length, 1));
    }
    await t.waitFor(() => {
      world.dumpLogs();
      assert.ok(failed);
    });
    assert.equal(attempts.length, 2);
    world.clock.advance(1);
    await t.waitFor(() => assert.ok(retry));
    assert.equal(JSON.parse(attempts[0]!.body).type, "alert");
    assert.match(String(attempts[0]!.key), /^transition-\d+$/u);
    assert.notEqual(attempts[0]!.key, attempts[1]!.key);
    assert.deepEqual(attempts, [attempts[0], attempts[1], attempts[1]]);
    const timeline = await (
      await fetch(new URL("/api/timeline", world.url), { headers })
    ).json();
    const transitions = timeline.events.filter(
      (e: { kind: string }) => e.kind === "transitionEvent",
    );
    const [
      { eventRef: recoveryRef, ...recoveryEvent },
      { eventRef: alertRef, ...alertEvent },
    ] = transitions;
    assert.equal(recoveryRef, recoveryEvent.eventId);
    assert.equal(alertRef, alertEvent.eventId);
    assert.deepEqual(JSON.parse(attempts[0]!.body), {
      type: "alert",
      event: alertEvent,
    });
    assert.deepEqual(JSON.parse(attempts[1]!.body), {
      type: "recovery",
      event: recoveryEvent,
    });
    const closing = world.close();
    try {
      await assert.rejects(fetch(new URL("/api/health", world.url)));
      assert.equal(
        await Promise.race([
          closing.then(() => "closed"),
          setTimeout(50, "pending"),
        ]),
        "pending",
      );
    } finally {
      retry!.writeHead(204).end();
      await closing;
    }
  });
});

void it("interrupts debounce on thrown and timed-out check failures, preserves confirmed state and open incidents, skips notifications, and aggregates node indicators", async (t) => {
  const deliveries: { type: string; event: { after: { state: string } } }[] =
    [];
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    deliveries.push(
      JSON.parse(
        Buffer.concat(chunks).toString(),
      ) as (typeof deliveries)[number],
    );
    res.writeHead(204).end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  t.after(() => {
    receiver.closeAllConnections();
    return new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const address = receiver.address();
  assert.ok(address && typeof address === "object");

  const samples = readScenarioSamples("bypass-gateway", {
    observerId: "split",
    collectorId: "builtin:system",
  })
    .sort((a, b) => a.observedAt - b.observedAt)
    .filter(
      (s, i, list) =>
        i === 0 ||
        metric(s, "sys.uptime_seconds") >
          metric(list[i - 1]!, "sys.uptime_seconds"),
    );
  const [s0, s1, s2, s3, s4, s5, s6, s7, s8, s9] = samples;
  assert.ok(s0 && s1 && s2 && s3 && s4 && s5 && s6 && s7 && s8 && s9);
  const u = (sample: typeof s0) => metric(sample, "sys.uptime_seconds");

  await (
    await createTestWorld({ now: s0.observedAt })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const { edgeToken } = await client.issueEdgeToken(s0.observerId);
    await client.ingest(edgeToken, s0);
    const request = centerRequest(world);

    assert.equal(
      (
        await request("/api/notification-sink", "PUT", {
          url: `http://127.0.0.1:${address.port}/events`,
        })
      ).status,
      204,
    );

    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const push = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "checks/guard.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Guard",
  source: "Bypass client",
  ttlSeconds: 60,
  debounce: 2,
  evaluate(ctx) {
    const value = ctx.self.metric("sys.uptime_seconds");
    if (value === ${u(s2)} || value === ${u(s7)}) throw new Error("boom-" + value);
    if (value === ${u(s5)}) { while (true) {} }
    if (value === ${u(s1)} || value === ${u(s3)} || value === ${u(s4)}) return ctx.down("down-" + value);
    return ctx.up("up-" + value);
  },
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    const nodeId = (await (await request("/api/checks/guard/result")).json())
      .ownerNodeId as string;

    // Initial confirmed up at s0.
    const countsAt = async () =>
      (await (await request("/api/global")).json()).uptime.find(
        (c: { checkId: string }) => c.checkId === "guard",
      ).counts;
    const nodeAt = async () =>
      await (await request(`/api/nodes/${nodeId}`)).json();
    const transitions = async () =>
      (await (await request("/api/timeline")).json()).events.filter(
        (e: { kind: string }) => e.kind === "transitionEvent",
      );

    assert.deepEqual(await countsAt(), {
      up: 1,
      degraded: 0,
      down: 0,
      unknown: 0,
    });

    // s1 -> down (pendingCount = 1, below debounce 2).
    world.clock.advance(s1.observedAt - world.clock.now());
    await client.ingest(edgeToken, s1);
    assert.equal((await transitions()).length, 0);
    assert.equal(deliveries.length, 0);

    // s2 -> thrown error: interrupts debounce, retains stable=up, excludes from counts, no notification, nodeIndicator=unknown.
    world.clock.advance(s2.observedAt - world.clock.now());
    await client.ingest(edgeToken, s2);
    const failedResult = checkResultResponseSchema.parse(
      await (await request("/api/checks/guard/result")).json(),
    );
    assert.equal(failedResult.status, "failed");
    assert.equal(failedResult.errorCode, "check_evaluation_failed");
    assert.equal(failedResult.lastConfirmed?.verdict.state, "up");
    assert.equal(failedResult.lastConfirmed?.confirmedAt, s0.observedAt);
    assert.equal((await transitions()).length, 0);
    assert.equal(deliveries.length, 0);
    assert.deepEqual(await countsAt(), {
      up: 1,
      degraded: 0,
      down: 1,
      unknown: 0,
    });
    const greyNode = await nodeAt();
    assert.equal(greyNode.nodeCheckState, "unknown");
    assert.equal(greyNode.nodeIndicator, "unknown");

    // Repeated read-only queries and re-submitting a batch of historical failure envelopes never advance debounce.
    for (let i = 0; i < 2; i++) {
      await request("/api/checks/guard/result");
      const batch: Response = await fetch(new URL("/api/ingest", world.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${edgeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ envelopes: [s2, s1] }),
      });
      assert.equal(batch.status, 202);
    }
    assert.equal((await transitions()).length, 0);
    assert.equal(deliveries.length, 0);

    // s3 -> down again: pendingCount is only 1 (not 2!), because s2 interrupted it.
    world.clock.advance(s3.observedAt - world.clock.now());
    await client.ingest(edgeToken, s3);
    assert.equal((await transitions()).length, 0);
    assert.equal(deliveries.length, 0);

    // s4 -> second consecutive down: confirms transition up -> down and sends alert.
    world.clock.advance(s4.observedAt - world.clock.now());
    await client.ingest(edgeToken, s4);
    await t.waitFor(() => assert.equal(deliveries.length, 1));
    assert.equal(deliveries[0]?.type, "alert");
    assert.equal(deliveries[0]?.event.after.state, "down");

    // s5 -> 50ms timeout while incident is open: keeps stable=down, keeps incidentOpen, no notification.
    world.clock.advance(s5.observedAt - world.clock.now());
    await client.ingest(edgeToken, s5);
    const timeoutResult = checkResultResponseSchema.parse(
      await (await request("/api/checks/guard/result")).json(),
    );
    assert.equal(timeoutResult.status, "failed");
    assert.match(timeoutResult.error, /50ms/u);
    assert.equal(timeoutResult.lastConfirmed?.verdict.state, "down");
    assert.equal(timeoutResult.lastConfirmed?.confirmedAt, s4.observedAt);
    assert.equal(deliveries.length, 1);

    // Adding a down check while guard fails keeps nodeCheckState=down and nodeIndicator=critical.
    const pullCrit = await (await request("/api/workspace/pull")).json();
    const pushCrit = await request("/api/workspace/push", "POST", {
      state: pullCrit.state,
      files: {
        ...pullCrit.files,
        "checks/critical.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Critical",
  source: "Bypass client",
  ttlSeconds: 60,
  evaluate(ctx) { return ctx.down("always-down"); },
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(pushCrit.status, 200);
    const redNode = await nodeAt();
    assert.equal(redNode.nodeCheckState, "down");
    assert.equal(redNode.nodeIndicator, "critical");

    // s6 -> up (pendingCount = 1), s7 -> throw (resets pendingCount = 0, keeps incidentOpen),
    // s8 -> up (pendingCount = 1, still no recovery), s9 -> up (pendingCount = 2 -> recovery!).
    for (const [sample, expectedDeliveries] of [
      [s6, 1],
      [s7, 1],
      [s8, 1],
      [s9, 2],
    ] as const) {
      world.clock.advance(sample.observedAt - world.clock.now());
      await client.ingest(edgeToken, sample);
      if (expectedDeliveries === 2) {
        await t.waitFor(() => assert.equal(deliveries.length, 2));
      } else {
        await setTimeout(20);
        assert.equal(deliveries.length, expectedDeliveries);
      }
    }
    assert.equal(deliveries[1]?.type, "recovery");
    assert.equal(deliveries[1]?.event.after.state, "up");
  });
});

void it("omits lastConfirmed when a check fails on its very first evaluation", async () => {
  const [s0] = readScenarioSamples("bypass-gateway", {
    observerId: "split",
    collectorId: "builtin:system",
  }).sort((a, b) => a.observedAt - b.observedAt);
  assert.ok(s0);
  await (
    await createTestWorld({ now: s0.observedAt })
  ).run(async (world) => {
    const client = createScenarioClient(world);
    const { edgeToken } = await client.issueEdgeToken(s0.observerId);
    await client.ingest(edgeToken, s0);
    const request = centerRequest(world);
    const previewAt = s0.observedAt;
    const failAt = world.clock.advance(100);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const push = await request("/api/workspace/push", "POST", {
      state,
      at: new Date(previewAt).toISOString(),
      files: {
        ...files,
        "checks/first-fail.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "First fail",
  source: "Bypass client",
  ttlSeconds: 600,
  evaluate(ctx) {
    if (Date.parse(ctx.at) >= ${failAt}) throw new Error("initial failure");
    return ctx.up("ok-at-preview");
  },
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());
    const result = checkResultResponseSchema.parse(
      await (await request("/api/checks/first-fail/result")).json(),
    );
    assert.equal(result.status, "failed");
    assert.equal(result.errorCode, "check_evaluation_failed");
    assert.equal(result.error, "initial failure");
    assert.equal(result.lastConfirmed, undefined);

    const evals = checkEvaluationsResponseSchema.parse(
      await (await request("/api/checks/first-fail/evaluations")).json(),
    );
    assert.equal(evals.evaluations.length, 1);
    assert.deepEqual(evals.evaluations[0]?.outcome, {
      status: "failed",
      errorCode: "check_evaluation_failed",
      error: "initial failure",
    });
  });
});

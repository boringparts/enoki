import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { it } from "node:test";
import { setTimeout } from "node:timers/promises";

import { createTestWorld } from "@enoki/api/testing";
import { loadNetworkScenario } from "@enoki/test-scenarios";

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

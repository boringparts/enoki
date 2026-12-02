import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import { readScenarioSamples } from "@enoki/test-scenarios";

import { archivedObserver, centerRequest, metric } from "./center.ts";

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

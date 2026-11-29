import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  createScenarioClient,
  loadNetworkScenario,
  standardHomeSamples,
} from "@enoki/test-scenarios";

void it("replays late attribute changes and records the same frozen outage once", async () => {
  const world = await createTestWorld();
  await world.run(async (context) => {
    const home = await loadNetworkScenario(context, "standard-home");
    const scenario = createScenarioClient(context);
    const { old, current: fresh } = standardHomeSamples.reordered;
    const observerId = old.observerId;
    const { edgeToken } = await scenario.issueEdgeToken(observerId);
    const startedAt = home.baselineAt + 50;
    const recoveredAt = home.baselineAt + 250;
    const headers = { Authorization: `Bearer ${context.adminToken}` };
    context.clock.advance(300);
    const sample = (
      envelopeId: string,
      observedAt: number,
      value: string,
      base = old,
    ) => ({
      ...base,
      envelopeId,
      observedAt,
      output: { ...base.output, attributes: { "sys.name": value } },
    });
    const early = sample("early", home.baselineAt, "Initial");
    const late = sample("late", home.baselineAt + 100, "During outage");
    const current = sample(
      "current",
      home.baselineAt + 200,
      "Recovered",
      fresh,
    );
    await scenario.ingest(edgeToken, early);
    await scenario.ingest(edgeToken, current);
    const disconnectionRecord = {
      startedAt,
      recoveredAt,
      frozenSnapshot: { route: "192.168.10.1", carrier: false },
    };
    const postBatch = async (envelopes: object[]) =>
      await fetch(new URL("/api/ingest", context.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${edgeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ envelopes, disconnectionRecord }),
      });

    const wrongObserver = await postBatch([
      late,
      { ...early, observerId: "different-observer" },
    ]);
    assert.equal(wrongObserver.status, 403);
    const beforeBatch = await fetch(
      new URL(`/api/timeline?from=${startedAt}`, context.url),
      { headers },
    );
    assert.equal(beforeBatch.status, 200);
    assert.partialDeepStrictEqual(await beforeBatch.json(), {
      events: [
        {
          kind: "attributeRevision",
          observedAt: current.observedAt,
          revision: { previousValue: "Initial", value: "Recovered" },
        },
      ],
    });
    for (const envelopes of [
      [current, late],
      [late],
      [sample("confirm", recoveredAt, "Recovered", fresh)],
    ]) {
      const response = await postBatch(envelopes);
      assert.equal(response.status, 202);
      assert.deepEqual(await response.json(), { ok: true });
    }

    const timeline = await fetch(
      new URL(`/api/timeline?from=${startedAt}`, context.url),
      { headers },
    );
    assert.equal(timeline.status, 200);
    const payload = (await timeline.json()) as { events: { kind: string }[] };
    assert.equal(payload.events.length, 3);
    assert.partialDeepStrictEqual(payload.events, [
      {
        kind: "disconnectionRecord",
        observedAt: recoveredAt,
        observerId,
        ...disconnectionRecord,
      },
      {
        kind: "attributeRevision",
        observedAt: current.observedAt,
        key: "sys.name",
        revision: {
          previousValue: "During outage",
          value: "Recovered",
          lastConfirmedMs: recoveredAt,
        },
      },
      {
        kind: "attributeRevision",
        observedAt: late.observedAt,
        key: "sys.name",
        revision: { previousValue: "Initial", value: "During outage" },
      },
    ]);

    const at = late.observedAt;
    const replay = await fetch(
      new URL(`/api/timeline?from=${startedAt}&at=${at}`, context.url),
      { headers },
    );
    assert.equal(replay.status, 200);
    assert.partialDeepStrictEqual(await replay.json(), {
      at,
      events: [{ kind: "attributeRevision", observedAt: at }],
    });
    for (const [at, title] of [
      [late.observedAt, "During outage"],
      [context.clock.now(), "Recovered"],
    ] as const) {
      const fleet = await fetch(new URL(`/api/nodes?at=${at}`, context.url), {
        headers,
      });
      assert.equal(fleet.status, 200);
      assert.partialDeepStrictEqual(await fleet.json(), {
        at,
        nodes: [{ title }],
      });
    }
  });
});

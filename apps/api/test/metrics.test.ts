import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  createScenarioClient,
  loadNetworkScenario,
} from "@enoki/test-scenarios";

void it("reports the observed boundaries and gaps of raw metric windows", async () => {
  const start = Date.UTC(2025, 0, 2, 8);
  const world = await createTestWorld({ now: start });
  await world.run(async ({ clock }) => {
    const scenario = createScenarioClient(world);
    const observerId = "meter";
    const { edgeToken } = await scenario.issueEdgeToken(observerId);
    async function sample(envelopeId: string, value: number) {
      await scenario.ingest(edgeToken, {
        observerId,
        collectorId: "fixture:system",
        collectorVersion: "v1",
        envelopeId,
        output: {
          metrics: [
            { key: "sys.load", kind: "gauge", unit: "count", value },
            { key: "net.rx_bytes", kind: "counter", unit: "bytes", value },
          ],
        },
      });
    }
    const headers = { Authorization: `Bearer ${world.adminToken}` };
    clock.advance(45_000);
    await sample("first", 7);
    clock.advance(15_000);
    const fleet = await fetch(new URL("/api/nodes", world.url), { headers });
    assert.equal(fleet.status, 200);
    const {
      nodes: [{ nodeId }],
    } = await fleet.json();
    async function read(key: string) {
      const response = await fetch(
        new URL(
          `/api/nodes/${nodeId}/metrics/${key}?from=${start - 3_600_000}&at=${clock.now()}`,
          world.url,
        ),
        { headers },
      );
      assert.equal(response.status, 200);
      return await response.json();
    }
    const first = start + 45_000;
    assert.partialDeepStrictEqual(await read("sys.load"), {
      status: "available",
      segments: [
        {
          granularity: "raw",
          from: first,
          to: first,
          points: [{ observedAt: first, value: 7 }],
        },
      ],
      gaps: [
        { from: start - 3_600_000, to: first },
        { from: first, to: start + 60_000 },
      ],
    });
    await sample("second", 11);
    const last = start + 60_000;
    clock.advance(15_000);
    assert.partialDeepStrictEqual(await read("net.rx_bytes"), {
      status: "available",
      delta: 4,
      segments: [
        {
          granularity: "raw",
          from: first,
          to: last,
          points: [
            { observedAt: first, value: 7 },
            { observedAt: last, value: 11, delta: 4 },
          ],
        },
      ],
      gaps: [
        { from: start - 3_600_000, to: first },
        { from: last, to: start + 75_000 },
      ],
    });
  });
});

void it("replays VPS counters and the billing reset day by observation time", async () => {
  const start = Date.UTC(2025, 0, 8, 12);
  const world = await createTestWorld({ now: start });
  await world.run(async (context) => {
    await loadNetworkScenario(context, "vps-fleet");
    const scenario = createScenarioClient(context);
    const observerId = "vps-1";
    const headers = { Authorization: `Bearer ${context.adminToken}` };
    // Issue a fresh credential for the scenario's observer through the public endpoint.
    const revoked = await fetch(
      new URL(`/api/edge-tokens/${observerId}`, context.url),
      {
        method: "DELETE",
        headers,
      },
    );
    assert.equal(revoked.status, 204);
    const { edgeToken } = await scenario.issueEdgeToken(observerId);
    const minute = 60_000;
    const key = "net.tx_bytes";
    const metric = (
      envelopeId: string,
      observedAt: number,
      value: number,
      resetDay: number,
    ) => ({
      observerId,
      envelopeId,
      collectorId: "builtin:network",
      collectorVersion: "v1",
      observedAt,
      output: {
        attributes: { "billing.reset_day": resetDay },
        metrics: [
          { key, kind: "counter" as const, unit: "bytes" as const, value },
        ],
      },
    });
    const initial = metric("counter-1", start, 100, 7);
    const reset = metric("counter-2", start + minute, 7, 7);
    const latest = metric("counter-3", start + 2 * minute, 120, 8);
    context.clock.advance(2 * minute);
    await scenario.ingest(edgeToken, initial);
    await scenario.ingest(edgeToken, latest);
    await scenario.ingest(edgeToken, reset);
    await scenario.ingest(edgeToken, reset);

    const fleet = await fetch(new URL("/api/nodes", context.url), { headers });
    assert.equal(fleet.status, 200);
    const payload = (await fleet.json()) as {
      nodes: { title: string; nodeId: string }[];
    };
    const vps = payload.nodes.find(({ title }) => title === "VPS 1");
    assert.ok(vps);
    const path = `/api/nodes/${vps.nodeId}/metrics/${key}`;
    const rollingResponse = await fetch(
      new URL(`${path}?windowSeconds=120`, context.url),
      { headers },
    );
    assert.equal(rollingResponse.status, 200);
    const rolling = (await rollingResponse.json()) as {
      status: string;
      delta: number;
      segments: { granularity: string; points: { value: number }[] }[];
    };
    assert.equal(rolling.status, "available");
    assert.equal(rolling.delta, 120);
    assert.equal(rolling.segments[0]?.granularity, "raw");
    assert.deepEqual(
      rolling.segments.flatMap(({ points }) =>
        points.map(({ value }) => value),
      ),
      [100, 7, 120],
    );

    const historical = await fetch(
      new URL(
        `${path}?at=${start + minute}&monthlyResetDayAttr=billing.reset_day`,
        context.url,
      ),
      { headers },
    );
    assert.equal(historical.status, 200);
    assert.partialDeepStrictEqual(await historical.json(), {
      status: "available",
      from: Date.UTC(2025, 0, 7),
      delta: 7,
    });
    const current = await fetch(
      new URL(`${path}?monthlyResetDayAttr=billing.reset_day`, context.url),
      { headers },
    );
    assert.equal(current.status, 200);
    assert.partialDeepStrictEqual(await current.json(), {
      status: "available",
      from: Date.UTC(2025, 0, 8),
      delta: 120,
    });
  });
});

void it("compacts gauges and counters at the shared retention boundary", async () => {
  const day = Date.UTC(2025, 0, 1);
  const hour = 3_600_000;
  const minute = 60_000;
  const time = (hours: number, minutes = 0) =>
    day + hours * hour + minutes * minute;
  const world = await createTestWorld({ now: time(11, 15) });
  await world.run(async (context) => {
    const scenario = createScenarioClient(context);
    const observerId = "hourly-observer";
    const { edgeToken } = await scenario.issueEdgeToken(observerId);
    const submit = (
      envelopeId: string,
      observedAt: number,
      counter: number,
      gauge: number,
    ) =>
      scenario.ingest(edgeToken, {
        observerId,
        envelopeId,
        observedAt,
        collectorId: "builtin:network",
        collectorVersion: "v1",
        output: {
          metrics: [
            {
              key: "net.rx_bytes",
              kind: "counter",
              unit: "bytes",
              value: counter,
            },
            { key: "net.quality", kind: "gauge", unit: "pct", value: gauge },
          ],
        },
      });
    await submit("a", time(8, 20), 70, 60);
    await submit("b", time(9, 10), 80, 20);
    await submit("c", time(9, 50), 100, 60);
    await submit("d", time(10, 5), 120, 50);
    await submit("cutoff", time(10, 35), 125, 70);
    await submit("e", time(10, 45), 130, 80);
    await submit("f", time(11, 15), 135, 90);
    const headers = { Authorization: `Bearer ${context.adminToken}` };
    const fleet = await fetch(new URL("/api/nodes", context.url), { headers });
    const { nodes } = (await fleet.json()) as { nodes: { nodeId: string }[] };
    const node = nodes[0];
    assert.ok(node);
    const read = async (
      key: string,
      from: number,
      at: number,
    ): Promise<unknown> => {
      const response = await fetch(
        new URL(
          `/api/nodes/${node.nodeId}/metrics/${key}?from=${from}&at=${at}`,
          context.url,
        ),
        { headers },
      );
      assert.equal(response.status, 200);
      return await response.json();
    };

    context.clock.advance(7 * 24 * hour - 40 * minute);
    assert.partialDeepStrictEqual(
      await read("net.rx_bytes", time(8, 15), time(11, 15)),
      {
        status: "available",
        delta: 45,
        segments: [
          {
            granularity: "hour",
            from: time(9),
            to: time(10),
            points: [{ from: time(9), delta: 30 }],
          },
          {
            granularity: "raw",
            from: time(10, 35),
            to: time(11, 15),
            points: [
              { observedAt: time(10, 35), delta: 5 },
              { observedAt: time(10, 45), delta: 5 },
              { observedAt: time(11, 15), delta: 5 },
            ],
          },
        ],
        gaps: [
          { from: time(8, 15), to: time(9) },
          { from: time(10), to: time(10, 35) },
        ],
      },
    );
    assert.partialDeepStrictEqual(
      await read("net.quality", time(9, 15), time(9, 45)),
      {
        status: "insufficient",
        segments: [],
        gaps: [{ from: time(9, 15), to: time(9, 45) }],
      },
    );

    // The late reset lands at the end of one hour and changes the first increment in the next.
    await submit("late-reset", time(9, 55), 7, 40);
    await submit("late-reset", time(9, 55), 7, 40);
    assert.partialDeepStrictEqual(
      await read("net.quality", time(9), time(10)),
      {
        status: "available",
        segments: [{ points: [{ min: 20, avg: 40, max: 60 }] }],
      },
    );
    context.clock.advance(25 * minute);
    assert.partialDeepStrictEqual(
      await read("net.rx_bytes", time(9), time(11)),
      {
        status: "available",
        delta: 160,
        segments: [
          {
            granularity: "hour",
            points: [
              { from: time(9), delta: 37 },
              { from: time(10), delta: 123 },
            ],
          },
        ],
      },
    );

    // An interior sample cannot determine the order of the originals compressed into this hour.
    await submit("late-interior", time(9, 40), 90, 40);
    assert.partialDeepStrictEqual(
      await read("net.rx_bytes", time(9), time(11)),
      {
        status: "insufficient",
        gaps: [{ from: time(9), to: time(10) }],
        segments: [
          { granularity: "hour", points: [{ from: time(10), delta: 123 }] },
        ],
      },
    );
    context.clock.advance(4 * 24 * hour);
    assert.partialDeepStrictEqual(
      await read("net.quality", time(10, 15), time(12, 45)),
      {
        status: "available",
        segments: [
          {
            granularity: "hour",
            from: time(11),
            to: time(12),
            points: [{ min: 90, avg: 90, max: 90 }],
          },
        ],
        gaps: [
          { from: time(10, 15), to: time(11) },
          { from: time(12), to: time(12, 45) },
        ],
      },
    );
    assert.partialDeepStrictEqual(
      await read("net.quality", time(10, 15), time(10, 45)),
      {
        status: "insufficient",
        segments: [],
      },
    );
    context.clock.advance(365 * 24 * hour);
    assert.partialDeepStrictEqual(
      await read("net.quality", time(9), time(11)),
      {
        status: "insufficient",
        segments: [],
      },
    );
  });
});

import assert from "node:assert/strict";

import {
  createScenarioClient,
  standardHomeSamples,
} from "@enoki/test-scenarios";

import type { CliJourney } from "../journey.ts";

const journey: CliJourney = {
  name: "timeline",
  modes: ["source", "packed"],
  async run({ command, world }) {
    const scenario = createScenarioClient(world);
    const start = world.clock.now();
    const { old, current } = standardHomeSamples.reordered;
    const { edgeToken } = await scenario.issueEdgeToken(old.observerId);
    await scenario.ingest(edgeToken, {
      ...old,
      observedAt: start,
      output: {
        ...old.output,
        metrics: [
          { key: "net.rx_bytes", kind: "counter", unit: "bytes", value: 100 },
        ],
      },
    });
    await scenario.ingest(edgeToken, {
      ...current,
      observedAt: start + 600_000,
      leaseMs: 9 * 86_400_000,
      output: {
        ...current.output,
        metrics: [
          { key: "net.rx_bytes", kind: "counter", unit: "bytes", value: 7 },
        ],
      },
    });
    const at = new Date(start + 3_600_000).toISOString();
    world.clock.advance(8 * 86_400_000);

    const timeline = await command([
      "timeline",
      "--at",
      at,
      "--output=structured",
    ]);
    assert.equal(timeline.exitCode, 0, timeline.stderr);
    const { data } = JSON.parse(timeline.stdout) as {
      data: { events: { nodeId: string }[] };
    };
    assert.partialDeepStrictEqual(data, {
      at: start + 3_600_000,
      events: [
        {
          kind: "attributeRevision",
          revision: { previousValue: "Old router", value: "Current router" },
        },
      ],
    });
    const nodeId = data.events[0]?.nodeId;
    assert.ok(nodeId);

    const brief = await command([
      "brief",
      "--at",
      new Date(start).toISOString(),
    ]);
    assert.equal(brief.exitCode, 0, brief.stderr);
    assert.match(brief.stdout, /Old router/u);
    const node = await command([
      "node",
      nodeId,
      "--at",
      at,
      "--metric",
      "net.rx_bytes",
      "--from",
      new Date(start).toISOString(),
      "--output=structured",
    ]);
    assert.equal(node.exitCode, 0, node.stderr);
    const url = new URL(
      `/api/nodes/${nodeId}/metrics/net.rx_bytes?from=${start}&at=${start + 3_600_000}`,
      world.url,
    );
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${world.adminToken}` },
    });
    assert.equal(response.status, 200);
    const window: unknown = await response.json();
    assert.partialDeepStrictEqual(window, {
      status: "available",
      delta: 7,
      segments: [{ granularity: "hour" }],
    });
    assert.partialDeepStrictEqual(JSON.parse(node.stdout), {
      data: { nodes: [{ title: "Current router", metricWindow: window }] },
    });
  },
};

export default journey;

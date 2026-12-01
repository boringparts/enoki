import assert from "node:assert/strict";

import {
  briefSurfaceSchema,
  metricWindowSchema,
  timelineSurfaceSchema,
} from "@enoki/core";
import {
  loadNetworkScenario,
  readScenarioSamples,
} from "@enoki/test-scenarios";

import type { CliJourney } from "../journey.ts";

const journey: CliJourney = {
  name: "timeline",
  modes: ["source", "packed"],
  async run({ command, world }) {
    const samples = readScenarioSamples(
      "standard-home",
      { observerId: "nas", collectorId: "builtin:network" },
      world.clock.now(),
    );
    const metric = "net.lan0.rx_bytes";
    const points = new Map(
      samples.flatMap(({ observedAt, output }) =>
        (output.metrics ?? [])
          .filter(({ key }) => key === metric)
          .map(({ value }) => [observedAt, value] as const),
      ),
    );
    const times = [...points.keys()].toSorted((a, b) => a - b);
    assert.ok(times.length >= 2);
    const from = times[0]!;
    const at = times.at(-1)!;
    const scenario = await loadNetworkScenario(world, "standard-home");
    while ((await scenario.advance()) !== undefined) {
      // The window includes samples accepted after the initial phase.
    }
    world.clock.advance(60_000);
    const iso = new Date(at).toISOString();
    const timeline = await command([
      "timeline",
      "--at",
      iso,
      "--output=structured",
    ]);
    assert.equal(timeline.exitCode, 0, timeline.stderr);
    const history = timelineSurfaceSchema.parse(
      JSON.parse(timeline.stdout).data,
    );
    assert.equal(history.at, at);
    assert.ok(history.events.length > 0);
    assert.ok(history.events.every(({ observedAt }) => observedAt <= at));

    const brief = await command(["brief", "--at", iso, "--output=structured"]);
    assert.equal(brief.exitCode, 0, brief.stderr);
    const nas = briefSurfaceSchema
      .parse(JSON.parse(brief.stdout).data)
      .nodes.find(({ title }) => title === "Home NAS");
    assert.ok(nas);
    const node = await command([
      "node",
      nas.nodeId,
      "--at",
      iso,
      "--metric",
      metric,
      "--from",
      new Date(from).toISOString(),
      "--output=structured",
    ]);
    assert.equal(node.exitCode, 0, node.stderr);
    const response = await fetch(
      new URL(
        `/api/nodes/${nas.nodeId}/metrics/${metric}?from=${from}&at=${at}`,
        world.url,
      ),
      {
        headers: { Authorization: `Bearer ${world.adminToken}` },
      },
    );
    assert.equal(response.status, 200);
    const window = metricWindowSchema.parse(await response.json());
    assert.equal(window.status, "available");
    assert.deepEqual(
      window.segments.flatMap((segment) =>
        segment.granularity === "raw"
          ? segment.points.map(({ observedAt, value }) => [observedAt, value])
          : [],
      ),
      times.map((time) => [time, points.get(time)]),
    );
    assert.partialDeepStrictEqual(JSON.parse(node.stdout), {
      data: { nodes: [{ title: "Home NAS", metricWindow: window }] },
    });
  },
};

export default journey;

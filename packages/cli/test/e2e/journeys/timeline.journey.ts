import assert from "node:assert/strict";

import {
  attributeObservationsResponseSchema,
  briefSurfaceSchema,
  metricWindowSchema,
  nodeAttributeValueResponseSchema,
  timelineEventDetailResponseSchema,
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
      "all-in-one",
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
    const scenario = await loadNetworkScenario(world, "all-in-one");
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
      .nodes.find(({ title }) => title === "Virtual NAS");
    assert.ok(nas);

    // Cross-check CLI timeline output (observation time, event kind, and provenance) against HTTP details.
    const attrEventsCli = await command([
      "timeline",
      "--at",
      iso,
      "--kind",
      "attributeRevision",
      "--node",
      nas.nodeId,
      "--limit",
      "1",
      "--output=structured",
    ]);
    assert.equal(attrEventsCli.exitCode, 0, attrEventsCli.stderr);
    const attrPage1 = timelineSurfaceSchema.parse(
      JSON.parse(attrEventsCli.stdout).data,
    );
    assert.equal(attrPage1.events.length, 1);
    const attrEvent = attrPage1.events[0]!;
    assert.equal(attrEvent.kind, "attributeRevision");
    assert.equal(attrEvent.nodeId, nas.nodeId);

    const detailRes = await fetch(
      new URL(`/api/timeline/${attrEvent.eventRef}?at=${at}`, world.url),
      { headers: { Authorization: `Bearer ${world.adminToken}` } },
    );
    assert.equal(detailRes.status, 200);
    const detail = timelineEventDetailResponseSchema.parse(
      await detailRes.json(),
    );
    assert.deepEqual(detail.event, attrEvent);

    const attrValueRes = await fetch(
      new URL(
        `/api/nodes/${nas.nodeId}/attributes/${encodeURIComponent(attrEvent.key)}?at=${at}`,
        world.url,
      ),
      { headers: { Authorization: `Bearer ${world.adminToken}` } },
    );
    assert.equal(attrValueRes.status, 200);
    const attrValue = nodeAttributeValueResponseSchema.parse(
      await attrValueRes.json(),
    );
    assert.equal(attrValue.status, "available");
    assert.deepEqual(attrValue.provenance, attrEvent.revision.provenance);

    const attrObsRes = await fetch(
      new URL(
        `/api/nodes/${nas.nodeId}/attributes/${encodeURIComponent(attrEvent.key)}/observations?at=${at}`,
        world.url,
      ),
      { headers: { Authorization: `Bearer ${world.adminToken}` } },
    );
    assert.equal(attrObsRes.status, 200);
    const attrObs = attributeObservationsResponseSchema.parse(
      await attrObsRes.json(),
    );
    assert.ok(
      attrObs.observations.some(
        (obs) =>
          obs.provenance.observerId ===
            attrEvent.revision.provenance.observerId &&
          obs.provenance.collectorId ===
            attrEvent.revision.provenance.collectorId &&
          obs.provenance.observedAt ===
            attrEvent.revision.provenance.observedAt,
      ),
    );

    const textTimeline = await command([
      "timeline",
      "--at",
      iso,
      "--kind",
      "attributeRevision",
      "--node",
      nas.nodeId,
    ]);
    assert.equal(textTimeline.exitCode, 0, textTimeline.stderr);
    assert.ok(
      textTimeline.stdout.includes(
        new Date(attrEvent.observedAt).toISOString(),
      ),
    );
    assert.ok(textTimeline.stdout.includes(attrEvent.key));
    assert.ok(
      textTimeline.stdout.includes(
        `${attrEvent.revision.provenance.observerId}/${attrEvent.revision.provenance.collectorId}`,
      ),
    );

    if (attrPage1.nextCursor !== undefined) {
      const page2Cli = await command([
        "timeline",
        "--at",
        iso,
        "--kind",
        "attributeRevision",
        "--node",
        nas.nodeId,
        "--limit",
        "1",
        "--cursor",
        attrPage1.nextCursor,
        "--output=structured",
      ]);
      assert.equal(page2Cli.exitCode, 0, page2Cli.stderr);
      const attrPage2 = timelineSurfaceSchema.parse(
        JSON.parse(page2Cli.stdout).data,
      );
      assert.equal(attrPage2.events.length, 1);
      assert.notEqual(attrPage2.events[0]!.eventRef, attrEvent.eventRef);
    }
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
      data: { nodes: [{ title: "Virtual NAS", metricWindow: window }] },
    });
  },
};

export default journey;

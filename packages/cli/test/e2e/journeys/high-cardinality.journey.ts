import assert from "node:assert/strict";

import {
  briefSurfaceSchema,
  metricWindowSchema,
  nodeDirectoryWithStatusSchema,
  nodeStatusFullSchema,
  topologyWithStatusAndCheckLinksSchema,
} from "@enoki/core";
import { loadHighCardinalityNetwork } from "@enoki/test-scenarios";

import type { CliJourney } from "../journey.ts";

const journey: CliJourney = {
  name: "high-cardinality",
  modes: ["packed"],
  async run({ world, command }) {
    const at = await loadHighCardinalityNetwork(world);
    const response = await fetch(
      new URL("/api/topology?include=status,checkLinks", world.url),
      {
        headers: { Authorization: "Bearer " + world.adminToken },
      },
    );
    assert.equal(response.status, 200);
    const topology = topologyWithStatusAndCheckLinksSchema.parse(
      await response.json(),
    );
    const dirResponse = await fetch(
      new URL("/api/nodes?include=status", world.url),
      {
        headers: { Authorization: "Bearer " + world.adminToken },
      },
    );
    assert.equal(dirResponse.status, 200);
    const directory = nodeDirectoryWithStatusSchema.parse(
      await dirResponse.json(),
    );
    assert.deepEqual(directory.nodes, topology.nodes);
    assert.ok(topology.nodes.length >= 40);
    assert.ok(topology.checkLinks.length >= 15);

    const started = performance.now();
    const brief = await command(["brief", "--output=structured"]);
    assert.equal(brief.exitCode, 0, brief.stderr);
    const result = briefSurfaceSchema.parse(JSON.parse(brief.stdout).data);
    const structuredMs = Math.round(performance.now() - started);
    assert.ok(
      structuredMs < 5000,
      "Packed structured brief exceeded five seconds",
    );
    assert.deepEqual(
      result.nodes.map((n) => n.nodeId).sort(),
      topology.nodes.map((n) => n.nodeId).sort(),
    );
    for (const node of topology.nodes) {
      const briefNode = result.nodes.find(
        (entry) => entry.nodeId === node.nodeId,
      )!;
      assert.equal(briefNode.onlineState, node.onlineState);
      assert.equal(briefNode.nodeCheckState, node.nodeCheckState);
      assert.equal(briefNode.nodeIndicator, node.nodeIndicator);
      assert.deepEqual(
        briefNode.topologyConflicts ?? [],
        node.topologyConflicts,
      );
    }
    for (const sampleNode of [
      topology.nodes.find(
        (n) => n.onlineState === "up" && n.topologyConflicts.length === 0,
      )!,
      topology.nodes.find((n) => n.onlineState === "asleep")!,
      topology.nodes.find((n) => n.onlineState === "offline")!,
      topology.nodes.find((n) => n.topologyConflicts.length > 0)!,
    ]) {
      const status = nodeStatusFullSchema.parse(
        await (
          await fetch(
            new URL(`/api/nodes/${sampleNode.nodeId}/status`, world.url),
            { headers: { Authorization: "Bearer " + world.adminToken } },
          )
        ).json(),
      );
      assert.equal(status.nodeIndicator, sampleNode.nodeIndicator);
      assert.equal(status.nodeCheckState, sampleNode.nodeCheckState);
    }
    assert.deepEqual(result.checkLinks, topology.checkLinks);
    assert.deepEqual(result.lanScopes, topology.lanScopes);

    const textStarted = performance.now();
    const compact = await command(["brief"]);
    assert.equal(compact.exitCode, 0, compact.stderr);
    const compactMs = Math.round(performance.now() - textStarted);
    assert.ok(compactMs < 5000, "Packed brief exceeded five seconds");
    console.info(
      `Packed brief: ${result.nodes.length} nodes and ${result.checkLinks.length} checks in ${structuredMs} ms structured / ${compactMs} ms text`,
    );
    for (const node of topology.nodes)
      assert.ok(compact.stdout.includes(node.title), node.title);

    const meter = topology.nodes.find((n) => n.title === "proxy-2-9")!;
    const metricResponse = await fetch(
      new URL(
        `/api/nodes/${meter.nodeId}/metrics/net.lan0.rx_bytes?at=${at}&monthlyResetDayAttr=billing.reset_day`,
        world.url,
      ),
      {
        headers: { Authorization: "Bearer " + world.adminToken },
      },
    );
    assert.equal(metricResponse.status, 200);
    const expectedWindow = metricWindowSchema.parse(
      await metricResponse.json(),
    );
    assert.equal(expectedWindow.status, "available");
    assert.equal(expectedWindow.delta, 29278);
    assert.equal(expectedWindow.segments.length, 1);
    assert.equal(expectedWindow.segments[0]?.granularity, "raw");
    assert.equal(expectedWindow.segments[0]?.points.length, 2929);

    const isoAt = new Date(at).toISOString();
    const cliMetricStructured = await command([
      "node",
      meter.nodeId,
      "--at",
      isoAt,
      "--metric",
      "net.lan0.rx_bytes",
      "--monthly-reset-day-attr",
      "billing.reset_day",
      "--output=structured",
    ]);
    assert.equal(cliMetricStructured.exitCode, 0, cliMetricStructured.stderr);
    assert.deepEqual(
      JSON.parse(cliMetricStructured.stdout).data.nodes[0].metricWindow,
      expectedWindow,
    );

    const cliMetricText = await command([
      "node",
      meter.nodeId,
      "--at",
      isoAt,
      "--metric",
      "net.lan0.rx_bytes",
      "--monthly-reset-day-attr",
      "billing.reset_day",
    ]);
    assert.equal(cliMetricText.exitCode, 0, cliMetricText.stderr);
    assert.match(cliMetricText.stdout, /net\.lan0\.rx_bytes: 29278 bytes/u);
    assert.match(cliMetricText.stdout, /Raw samples .* \(2929\)/u);
  },
};

export default journey;

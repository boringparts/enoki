import assert from "node:assert/strict";

import { briefSurfaceSchema, topologySurfaceSchema } from "@enoki/core";
import { loadHighCardinalityNetwork } from "@enoki/test-scenarios";

import type { CliJourney } from "../journey.ts";

const journey: CliJourney = {
  name: "high-cardinality",
  modes: ["packed"],
  async run({ world, command }) {
    await loadHighCardinalityNetwork(world);
    const response = await fetch(new URL("/api/topology", world.url), {
      headers: { Authorization: "Bearer " + world.adminToken },
    });
    assert.equal(response.status, 200);
    const topology = topologySurfaceSchema.parse(await response.json());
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
      assert.equal(briefNode.nodeIndicator, node.nodeIndicator);
      assert.deepEqual(
        briefNode.checks,
        node.checks.filter((check) => check.verdict.state !== "up"),
      );
      assert.deepEqual(
        briefNode.topologyConflicts ?? [],
        node.topologyConflicts,
      );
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
  },
};

export default journey;

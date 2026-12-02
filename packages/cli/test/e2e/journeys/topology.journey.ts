import assert from "node:assert/strict";

import {
  loadNetworkScenario,
  readScenarioSamples,
} from "@enoki/test-scenarios";

import type { CliJourney } from "../journey.ts";

const journey: CliJourney = {
  name: "topology",
  modes: ["source", "packed"],
  async run({ command, world }) {
    const scenario = await loadNetworkScenario(world, "standard-home");
    while ((await scenario.advance()) !== undefined) {
      // Include the terminal after it enrolls with its own credential.
    }
    const compact = await command(["brief"]);
    assert.equal(compact.exitCode, 0);
    assert.equal(compact.stderr, "");
    assert.match(compact.stdout, /192\.168\.10\.0\/24/u);
    assert.match(compact.stdout, /Home NAS.*192\.168\.10\.20/u);
    assert.match(compact.stdout, /Living room.*192\.168\.10\.50/u);

    const structured = await command(["brief", "--output=structured"]);
    assert.equal(structured.exitCode, 0);
    assert.equal(structured.stderr, "");
    const wire = JSON.parse(structured.stdout) as {
      data: { nodes: { nodeId: string; title: string }[] };
    };
    const ids = ["Home NAS", "Home router"].map((title) => {
      const node = wire.data.nodes.find((entry) => entry.title === title);
      assert.ok(node);
      return node.nodeId;
    });
    const nodes = await command(["node", ...ids, "--output=structured"]);
    assert.equal(nodes.exitCode, 0);
    assert.equal(nodes.stderr, "");
    assert.partialDeepStrictEqual(JSON.parse(nodes.stdout), {
      kind: "data",
      variant: "nodes",
      data: {
        nodes: [
          {
            nodeId: ids[0],
            title: "Home NAS",
            nodeIndicator: "unchecked",
          },
          { nodeId: ids[1], title: "Home router" },
        ],
      },
    });
    const text = await command(["node", ...ids]);
    assert.equal(text.exitCode, 0);
    assert.equal(text.stderr, "");
    assert.match(text.stdout, /Home NAS[\s\S]*Home router/u);

    const sample = readScenarioSamples("standard-home", {
      observerId: "nas",
      collectorId: "builtin:tailscale",
    }).find((s) => s.output.topology?.anchors?.length)!;
    const observedAt = world.clock.advance(1);
    await scenario.ingest({
      ...sample,
      observedAt,
      envelopeId: crypto.randomUUID(),
    });
    const anchor = sample.output.topology!.anchors![0]!;
    const errorKey = "edge.collector.route.last_error";
    await scenario.ingest({
      ...sample,
      observedAt,
      envelopeId: crypto.randomUUID(),
      observerId: "copy",
      output: {
        ...sample.output,
        attributes: {
          ...sample.output.attributes,
          "sys.name": "Cloned NAS",
          [errorKey]: "Invalid gateway",
        },
      },
    });
    const brief = await command(["brief", "--output=structured"]);
    const clone = JSON.parse(brief.stdout).data.nodes.find(
      (n: { title: string }) => n.title === "Cloned NAS",
    );
    for (const args of [["brief"], ["node", clone.nodeId]]) {
      const summary = await command([...args, "--output=structured"]);
      assert.equal(summary.exitCode, 0, summary.stderr);
      const n = JSON.parse(summary.stdout).data.nodes.find(
        (n: { nodeId: string }) => n.nodeId === clone.nodeId,
      );
      assert.partialDeepStrictEqual(n, {
        onlineState: "up",
        nodeCheckState: "unchecked",
        nodeIndicator: "critical",
        collectorErrors: { [errorKey]: "Invalid gateway" },
      });
      assert.ok(
        n.topologyConflicts.some(
          (c: { kind: string; anchor?: string }) =>
            c.kind === "anchor" && c.anchor === anchor,
        ),
      );
      const details = await command(args);
      assert.equal(details.exitCode, 0, details.stderr);
      assert.match(details.stdout, /Cloned NAS[^\n]*critical/u);
      assert.ok(details.stdout.includes(anchor));
      assert.match(details.stdout, /Collector.*route.*Invalid gateway/u);
      if (args[0] === "node")
        assert.match(
          details.stdout,
          /Online state: up.*Check state: unchecked/u,
        );
    }
    const missing = await command(["node", "missing", "--output=structured"]);
    assert.equal(missing.exitCode, 1);
    assert.equal(missing.stdout, "");
    assert.partialDeepStrictEqual(JSON.parse(missing.stderr), {
      kind: "failure",
      data: { code: "node_not_found", nodeId: "missing" },
    });
  },
};

export default journey;

import assert from "node:assert/strict";

import { loadNetworkScenario } from "@enoki/test-scenarios";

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

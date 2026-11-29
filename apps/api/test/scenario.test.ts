import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import { createScenarioClient } from "@enoki/test-scenarios";

void it("loads observations over HTTP at the scenario's supplied clock", async () => {
  const world = await createTestWorld({ now: 1_730_000_000_000 });
  await world.run(async (context) => {
    const scenario = createScenarioClient(context);
    const observerId = "scenario-router";
    context.clock.advance(450);
    const token = await scenario.issueEdgeToken(observerId);
    assert.equal(token.createdAt, 1_730_000_000_450);
    await scenario.ingest(token.edgeToken, {
      observerId,
      envelopeId: "snapshot-1",
      collectorId: "builtin:system",
      collectorVersion: "v1",
      output: { attributes: { "sys.name": "router" } },
    });
    await assert.rejects(
      scenario.ingest(token.edgeToken, {
        observerId: "other-observer",
        envelopeId: "snapshot-2",
        collectorId: "builtin:system",
        collectorVersion: "v1",
        output: {},
      }),
      /ingest request failed with HTTP 403/u,
    );
  });
});

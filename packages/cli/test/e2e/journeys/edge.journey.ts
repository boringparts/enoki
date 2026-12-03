import assert from "node:assert/strict";

import { readScenarioSamples } from "@enoki/test-scenarios";

import type { CliJourney } from "../journey.ts";

const journey: CliJourney = {
  name: "edge",
  modes: ["source", "packed"],
  async run({ command, world }) {
    const help = await command(["edge", "--help"]);
    assert.equal(help.exitCode, 0);
    assert.equal(help.stderr, "");
    assert.match(help.stdout, /enoki edge <command>/u);
    for (const operation of ["issue", "list", "revoke"])
      assert.match(help.stdout, new RegExp(`\\b${operation}\\b`, "u"));

    const schema = await command(["edge", "issue", "--schema"]);
    assert.equal(schema.exitCode, 0);
    assert.equal(schema.stderr, "");
    assert.partialDeepStrictEqual(JSON.parse(schema.stdout), {
      kind: "summary",
      schemaVersion: "6",
      command: "edgeIssue",
      outputs: {
        default: "structured",
        modes: {
          structured: { delivery: "atomic", format: "structured" },
          text: { delivery: "atomic", format: "text" },
        },
      },
    });

    const invalid = await command(["edge", "issue", "wrong/observer"]);
    assert.equal(invalid.exitCode, 2);
    assert.equal(invalid.stdout, "");
    assert.partialDeepStrictEqual(JSON.parse(invalid.stderr), {
      schemaVersion: "3",
      kind: "usageFailure",
    });

    const denied = await command(["edge", "list", "--output=structured"], {
      ENOKI_ADMIN_TOKEN: "invalid-journey-key",
    });
    assert.equal(denied.exitCode, 1);
    assert.equal(denied.stdout, "");
    assert.partialDeepStrictEqual(JSON.parse(denied.stderr), {
      kind: "failure",
      variant: "centerError",
      data: { code: "unauthorized" },
    });

    const [sample] = readScenarioSamples(
      "all-in-one",
      { observerId: "router", collectorId: "builtin:system" },
      world.clock.now(),
    );
    assert.ok(sample);
    const issued = await command([
      "edge",
      "issue",
      sample.observerId,
      "--output=structured",
    ]);
    assert.equal(issued.exitCode, 0);
    assert.equal(issued.stderr, "");
    const wire = JSON.parse(issued.stdout) as { data: { edgeToken: string } };
    assert.match(wire.data.edgeToken, /^[A-Za-z0-9_-]{43}$/u);
    assert.deepEqual(wire, {
      schemaVersion: "3",
      command: "edgeIssue",
      outputMode: "structured",
      kind: "data",
      variant: "issued",
      data: {
        observerId: sample.observerId,
        createdAt: world.clock.now(),
        edgeToken: wire.data.edgeToken,
      },
    });

    const listed = await command(["edge", "list", "--output=text"]);
    assert.equal(listed.exitCode, 0);
    assert.equal(listed.stderr, "");
    assert.equal(
      listed.stdout,
      `${sample.observerId}\t${new Date(world.clock.now()).toISOString()}\n`,
    );
    assert.ok(!listed.stdout.includes(wire.data.edgeToken));

    const listedStructured = await command([
      "edge",
      "list",
      "--output=structured",
    ]);
    assert.equal(listedStructured.exitCode, 0);
    assert.equal(listedStructured.stderr, "");
    const listedTokens = JSON.parse(listedStructured.stdout) as {
      data: { tokens: { observerId: string; createdAt: number }[] };
    };
    assert.deepEqual(listedTokens.data.tokens, [
      { observerId: sample.observerId, createdAt: world.clock.now() },
    ]);

    const adminHeaders = { Authorization: `Bearer ${world.adminToken}` };
    const tokenLookup = await fetch(
      new URL(
        `/api/edge-tokens/${encodeURIComponent(sample.observerId)}`,
        world.url,
      ),
      { headers: adminHeaders },
    );
    assert.equal(tokenLookup.status, 200);
    const tokenSummary = (await tokenLookup.json()) as Record<string, unknown>;
    assert.deepEqual(tokenSummary, listedTokens.data.tokens[0]);
    assert.deepEqual(Object.keys(tokenSummary).toSorted(), [
      "createdAt",
      "observerId",
    ]);

    for (const expected of [202, 401]) {
      if (expected === 401) {
        const revoked = await command([
          "edge",
          "revoke",
          sample.observerId,
          "--output=text",
        ]);
        assert.equal(revoked.exitCode, 0);
        assert.equal(revoked.stderr, "");
        assert.equal(revoked.stdout, `Revoked ${sample.observerId}\n`);

        const revokedLookup = await fetch(
          new URL(
            `/api/edge-tokens/${encodeURIComponent(sample.observerId)}`,
            world.url,
          ),
          { headers: adminHeaders },
        );
        assert.equal(revokedLookup.status, 404);
        assert.deepEqual(await revokedLookup.json(), {
          code: "edge_token_not_found",
        });
      }
      const response = await fetch(new URL("/api/ingest", world.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${wire.data.edgeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(sample),
      });
      assert.equal(response.status, expected);
      await response.text();
    }

    const empty = await command(["edge", "list", "--output=structured"]);
    assert.equal(empty.exitCode, 0);
    assert.equal(empty.stderr, "");
    assert.partialDeepStrictEqual(JSON.parse(empty.stdout), {
      kind: "data",
      variant: "listed",
      data: { tokens: [] },
    });
  },
};

export default journey;

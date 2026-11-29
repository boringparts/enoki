import assert from "node:assert/strict";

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

    const issued = await command([
      "edge",
      "issue",
      "regional-router",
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
        observerId: "regional-router",
        createdAt: world.clock.now(),
        edgeToken: wire.data.edgeToken,
      },
    });

    const listed = await command(["edge", "list", "--output=text"]);
    assert.equal(listed.exitCode, 0);
    assert.equal(listed.stderr, "");
    assert.equal(listed.stdout, "regional-router\t2025-01-01T00:00:00.000Z\n");
    assert.ok(!listed.stdout.includes(wire.data.edgeToken));

    for (const [envelopeId, expected] of [
      ["before-revoke", 202],
      ["after-revoke", 401],
    ] as const) {
      if (expected === 401) {
        const revoked = await command([
          "edge",
          "revoke",
          "regional-router",
          "--output=text",
        ]);
        assert.equal(revoked.exitCode, 0);
        assert.equal(revoked.stderr, "");
        assert.equal(revoked.stdout, "Revoked regional-router\n");
      }
      const response = await fetch(new URL("/api/ingest", world.url), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${wire.data.edgeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          observerId: "regional-router",
          envelopeId,
          collectorId: "fixture:system",
          collectorVersion: "v1",
          output: {},
          observedAt: world.clock.now(),
        }),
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

import assert from "node:assert/strict";

import { nodeSurfaceSchema, workspacePullSchema } from "@enoki/core";
import { loadNetworkScenario } from "@enoki/test-scenarios";

import type { CliJourney } from "../journey.ts";

const journey: CliJourney = {
  name: "knowledge",
  modes: ["source", "packed"],
  async run({ command, world }) {
    const scenario = await loadNetworkScenario(world, "all-in-one");
    while ((await scenario.advance()) !== undefined) {
      // Read the host and guests after all accepted observations arrive.
    }
    const now = world.clock.now();
    const output = await command(["brief", "--output=structured"]);
    assert.equal(output.exitCode, 0);
    const { data } = JSON.parse(output.stdout);
    const node = data.nodes.find(
      ({ title }: { title: string }) => title === "Virtualization host",
    );
    const guest = data.nodes.find(
      ({ title }: { title: string }) => title === "Virtual NAS",
    );
    assert.ok(node);
    assert.ok(guest);
    const id = node.nodeId as string;
    const otherId = guest.nodeId as string;
    const guardrail = {
      pointer: ["SSH via ops", "Read /etc/firewall.conf"],
      taboo: ["Keep the kernel pinned"],
    };
    const set = await command([
      "guardrail",
      "set",
      id,
      "--pointer",
      guardrail.pointer[0]!,
      "--pointer",
      guardrail.pointer[1]!,
      "--taboo",
      guardrail.taboo[0]!,
    ]);
    assert.equal(set.exitCode, 0, set.stderr);
    const show = await command([
      "guardrail",
      "show",
      id,
      "--output=structured",
    ]);
    assert.equal(show.exitCode, 0, show.stderr);
    assert.partialDeepStrictEqual(JSON.parse(show.stdout), { data: guardrail });

    assert.equal(
      (
        await command([
          "case",
          "open",
          "nat-loss",
          "--title",
          "Routing incident",
          "--node",
          id,
          "--verdict",
          "Tracing NAT",
        ])
      ).exitCode,
      0,
    );
    assert.equal(
      (
        await command([
          "case",
          "append",
          "nat-loss",
          "finding",
          "The host route flaps",
        ])
      ).exitCode,
      0,
    );
    assert.equal(
      (
        await command([
          "case",
          "verdict",
          "nat-loss",
          "Intermittent upstream route",
        ])
      ).exitCode,
      0,
    );
    assert.equal(
      (
        await command([
          "case",
          "open",
          "old-incident",
          "--title",
          "Past incident",
          "--verdict",
          "Checking previous settings",
        ])
      ).exitCode,
      0,
    );
    assert.equal(
      (
        await command([
          "case",
          "archive",
          "old-incident",
          "--verdict",
          "Migration restored routing",
          "--exemption",
          "One-time migration",
        ])
      ).exitCode,
      0,
    );
    const history = await command([
      "case",
      "show",
      "nat-loss",
      "--output=structured",
    ]);
    assert.equal(history.exitCode, 0, history.stderr);
    assert.partialDeepStrictEqual(JSON.parse(history.stdout), {
      data: {
        verdict: "Intermittent upstream route",
        entries: [{ kind: "finding", text: "The host route flaps" }],
      },
    });

    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const { state, files } = workspacePullSchema.parse(
      await (
        await fetch(new URL("/api/workspace/pull", world.url), { headers })
      ).json(),
    );
    const checkDetail = "The gateway route flaps.\nThe link remains up.";
    const source = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Gateway path",
  source: "${id}",
  ttlSeconds: 60,
  evaluate(ctx) { return ctx.degraded(${JSON.stringify(checkDetail)}); }
} satisfies CheckDefinition;`;
    const publish = await fetch(new URL("/api/workspace/push", world.url), {
      method: "POST",
      headers,
      body: JSON.stringify({
        state,
        files: { ...files, "checks/gateway-path.ts": source },
      }),
    });
    assert.equal(publish.status, 200, await publish.text());

    const brief = await command(["brief"]);
    assert.equal(brief.exitCode, 0, brief.stderr);
    for (const item of [
      ...guardrail.pointer,
      ...guardrail.taboo,
      "Intermittent upstream route",
      "Past incident",
      "The gateway route flaps.",
      "The link remains up.",
    ]) {
      assert.ok(brief.stdout.includes(item), item);
    }
    const allAddresses = await command(["brief", "--include-host"]);
    assert.equal(allAddresses.exitCode, 0, allAddresses.stderr);
    const hostDetail = nodeSurfaceSchema.parse(
      await (
        await fetch(new URL(`/api/nodes/${id}`, world.url), { headers })
      ).json(),
    );
    const privateBridge = hostDetail.addresses.find(
      (entry) => entry.address === "172.18.0.1",
    );
    assert.ok(privateBridge);
    assert.equal(
      brief.stdout.includes(privateBridge.address),
      privateBridge.scope !== "host",
    );
    assert.ok(allAddresses.stdout.includes(privateBridge.address));
    const structured = await command(["brief", "--output=structured"]);
    assert.equal(structured.exitCode, 0, structured.stderr);
    assert.partialDeepStrictEqual(JSON.parse(structured.stdout).data.cases, [
      { caseId: "nat-loss" },
      { caseId: "old-incident", archivedAt: now },
    ]);
    assert.partialDeepStrictEqual(
      JSON.parse(structured.stdout).data.nodes.find(
        ({ nodeId }: { nodeId: string }) => nodeId === id,
      ),
      {
        guardrail,
        checks: [
          {
            checkId: "gateway-path",
            verdict: { state: "degraded", detail: checkDetail },
          },
        ],
        openCases: [{ caseId: "nat-loss" }],
      },
    );
    const lastSeenAt: number = node.lastSeenAt;
    assert.ok(Number.isSafeInteger(lastSeenAt));
    world.clock.advance(1_000_000);
    const offline = await command(["brief", "--output=structured"]);
    assert.equal(offline.exitCode, 0, offline.stderr);
    assert.partialDeepStrictEqual(
      JSON.parse(offline.stdout).data.nodes.find(
        ({ nodeId }: { nodeId: string }) => nodeId === id,
      ),
      { lastSeenAt, offlineForMs: world.clock.now() - lastSeenAt },
    );
    const retirement = await command([
      "edge",
      "retire",
      id,
      "--rebind-to",
      otherId,
    ]);
    assert.equal(retirement.exitCode, 0, retirement.stderr);
    const timeline = await command(["timeline"]);
    assert.equal(timeline.exitCode, 0, timeline.stderr);
    assert.match(timeline.stdout, /Node retired/u);
    assert.match(timeline.stdout, /Case archived/u);
  },
};

export default journey;

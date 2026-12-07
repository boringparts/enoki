import assert from "node:assert/strict";
import { createServer } from "node:http";

import {
  caseEntryAppendResponseSchema,
  caseEntryDetailSchema,
  caseRecordSchema,
  caseIndexListSchema,
  nodeSurfaceSchema,
  workspacePullSchema,
} from "@enoki/core";
import { loadNetworkScenario } from "@enoki/test-scenarios";

import type { CliJourney } from "../journey.ts";

const journey: CliJourney = {
  name: "knowledge",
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

    // Empty index must succeed in both structured and text modes.
    const emptyText = await command(["case", "list"]);
    assert.equal(emptyText.exitCode, 0, emptyText.stderr);
    assert.match(emptyText.stdout, /No entries/u);
    const emptyStructured = await command([
      "case",
      "list",
      "--output=structured",
    ]);
    assert.equal(emptyStructured.exitCode, 0, emptyStructured.stderr);
    assert.deepEqual(
      caseIndexListSchema.parse(JSON.parse(emptyStructured.stdout).data),
      { cases: [], nodes: [] },
    );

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
    const appended = await command([
      "case",
      "append",
      "nat-loss",
      "finding",
      "The host route flaps",
      "--output=structured",
    ]);
    assert.equal(appended.exitCode, 0, appended.stderr);
    const appendData = caseEntryAppendResponseSchema.parse(
      JSON.parse(appended.stdout).data,
    );
    assert.match(appendData.entryId, /^entry-[1-9]\d*$/u);
    assert.equal(appendData.entries[0]?.entryId, appendData.entryId);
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
    const shownCase = caseRecordSchema.parse(JSON.parse(history.stdout).data);
    assert.partialDeepStrictEqual(shownCase, {
      verdict: "Intermittent upstream route",
      verdictScope: "current",
      entries: [
        {
          entryId: appendData.entryId,
          kind: "finding",
          text: "The host route flaps",
        },
      ],
    });

    // Cross-check CLI compact list, CLI show (text + structured), and HTTP single-entry/single-case endpoints.
    const showText = await command(["case", "show", "nat-loss"]);
    assert.equal(showText.exitCode, 0, showText.stderr);
    assert.match(showText.stdout, new RegExp(appendData.entryId));
    assert.match(showText.stdout, /The host route flaps/u);

    const listedText = await command(["case", "list"]);
    assert.equal(listedText.exitCode, 0, listedText.stderr);
    assert.match(listedText.stdout, /nat-loss/u);
    assert.match(listedText.stdout, /old-incident/u);

    const listed = await command(["case", "list", "--output=structured"]);
    assert.equal(listed.exitCode, 0, listed.stderr);
    const listedIndex = caseIndexListSchema.parse(
      JSON.parse(listed.stdout).data,
    );
    assert.deepEqual(
      listedIndex.cases.map((c) => c.caseId),
      ["nat-loss", "old-incident"],
    );

    const headers = {
      Authorization: `Bearer ${world.adminToken}`,
      "Content-Type": "application/json",
    };
    const httpEntry = caseEntryDetailSchema.parse(
      await (
        await fetch(
          new URL(
            `/api/cases/nat-loss/entries/${appendData.entryId}`,
            world.url,
          ),
          { headers },
        )
      ).json(),
    );
    assert.deepEqual(httpEntry, {
      caseId: "nat-loss",
      ...shownCase.entries[0],
    });
    const missingCase = await command(["case", "show", "missing-case"]);
    assert.equal(missingCase.exitCode, 1);

    // Verify the CLI rejects truncated payloads missing required fields across cases, brief, and node.
    const truncatedServer = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/api/cases") {
        res.end(JSON.stringify({ cases: [] }));
        return;
      }
      if (req.url?.startsWith("/api/brief")) {
        res.end(JSON.stringify({ at: 0, lanScopes: [], nodes: [], cases: [] }));
        return;
      }
      if (req.url?.startsWith("/api/nodes/")) {
        res.end(
          JSON.stringify({
            nodeId: "n1",
            href: "/nodes/n1",
            title: "n1",
            onlineState: "up",
            nodeIndicator: "healthy",
            activeAlerts: [],
            claimAuthority: "self",
            lifecycle: "alwaysOn",
            lanScopes: [],
            addresses: [],
            attributes: {},
            attributeRevisions: {},
            topologyConflicts: [],
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          caseId: "nat-loss",
          title: "Routing incident",
          verdict: "Intermittent upstream route",
          verdictScope: "current",
          nodeIds: [],
          createdAt: 0,
          updatedAt: 0,
        }),
      );
    });
    await new Promise<void>((resolve) =>
      truncatedServer.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = truncatedServer.address();
      assert.ok(address && typeof address === "object");
      const mockUrl = `http://127.0.0.1:${address.port}`;
      for (const args of [
        ["case", "list"],
        ["case", "show", "nat-loss"],
        ["brief"],
        ["node", "n1"],
      ]) {
        const truncated = await command(args, { ENOKI_URL: mockUrl });
        assert.equal(truncated.exitCode, 1, args.join(" "));
        assert.match(
          `${truncated.stdout}${truncated.stderr}`,
          /unexpected response/u,
        );
      }
    } finally {
      await new Promise<void>((resolve) =>
        truncatedServer.close(() => resolve()),
      );
    }
    const { state, files } = workspacePullSchema.parse(
      await (
        await fetch(new URL("/api/workspace/pull", world.url), { headers })
      ).json(),
    );
    const probeDetail = "The gateway route flaps; the link remains up.";
    const probeSource = `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Gateway path",
  source: "${id}",
  ttlSeconds: 60,
  evaluate(ctx) { return ctx.down({ value: ${JSON.stringify(probeDetail)} }); }
} satisfies ProbeDefinition;`;
    const alertSource = `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  title: "Gateway path alert",
  evaluate(ctx) {
    if (ctx.self.id !== "${id}") return ctx.notApplicable();
    const p = ctx.probe("gateway-path");
    return p.state === "down" ? ctx.warning({ value: ${JSON.stringify(probeDetail)} }) : ctx.ok();
  }
} satisfies AlertDefinition;`;
    const publish = await fetch(new URL("/api/workspace/push", world.url), {
      method: "POST",
      headers,
      body: JSON.stringify({
        state,
        files: {
          ...files,
          "probes/gateway-path.ts": probeSource,
          "alerts/gateway-path.ts": alertSource,
        },
      }),
    });
    assert.equal(publish.status, 200, await publish.text());

    assert.equal(
      (
        await command([
          "case",
          "open",
          "route-fix",
          "--title",
          "Guarded route",
          "--node",
          id,
          "--verdict",
          "Investigating",
        ])
      ).exitCode,
      0,
    );
    const archivedWithRule = await command([
      "case",
      "archive",
      "route-fix",
      "--verdict",
      "Guarded by alert",
      "--rule",
      "alerts/gateway-path.ts",
    ]);
    assert.equal(archivedWithRule.exitCode, 0, archivedWithRule.stderr);
    assert.match(
      archivedWithRule.stdout,
      /Guarding rules: alerts\/gateway-path\.ts/u,
    );

    const brief = await command(["brief"]);
    assert.equal(brief.exitCode, 0, brief.stderr);
    for (const item of [
      ...guardrail.pointer,
      ...guardrail.taboo,
      "Intermittent upstream route",
      "Past incident",
      "Guarded route",
      "Alert [warning] gateway-path: Gateway path alert",
      probeDetail,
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
      { caseId: "route-fix", archivedAt: now },
    ]);
    assert.partialDeepStrictEqual(
      JSON.parse(structured.stdout).data.nodes.find(
        ({ nodeId }: { nodeId: string }) => nodeId === id,
      ),
      {
        guardrail,
        openCases: [{ caseId: "nat-loss" }],
      },
    );
    assert.partialDeepStrictEqual(
      JSON.parse(structured.stdout).data.probeResults,
      [
        {
          probeId: "gateway-path",
          verdict: { state: "down", reading: { value: probeDetail } },
        },
      ],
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

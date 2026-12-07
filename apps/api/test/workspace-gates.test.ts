import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import type { NodeSurface, WorkspacePushResult } from "@enoki/core";
import {
  createScenarioClient,
  loadNetworkScenario,
} from "@enoki/test-scenarios";

import { centerRequest } from "./center.ts";

type TestWorldScope = Omit<Awaited<ReturnType<typeof createTestWorld>>, "run">;

async function ingestSelf(
  world: TestWorldScope,
  observerId: string,
  anchor: string,
  attributes: Record<string, string>,
): Promise<void> {
  const client = createScenarioClient(world);
  const { edgeToken } = await client.issueEdgeToken(observerId);
  await client.ingest(edgeToken, {
    observerId,
    collectorId: "builtin:system",
    collectorVersion: "1.0.0",
    envelopeId: crypto.randomUUID(),
    leaseMs: 300_000,
    output: {
      topology: { anchors: [anchor] },
      attributes,
    },
  });
}

const fineProbe = (
  source: string,
) => `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Fine", source: ${JSON.stringify(source)}, ttlSeconds: 300,
  evaluate(ctx) { return ctx.up({ value: "fine" }); }
} satisfies ProbeDefinition;`;

const typoProbe = (
  source: string,
) => `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Typo", source: ${JSON.stringify(source)}, ttlSeconds: 300,
  evaluate(ctx) {
    const value = ctx.self.metric("sys.uptime_secondz");
    return value === undefined ? ctx.unknown() : ctx.up({ value: "present" });
  }
} satisfies ProbeDefinition;`;

function directory(response: Response) {
  return response.json() as Promise<{
    nodes: Array<{ nodeId: string; title: string }>;
  }>;
}

void it("blocks every push when an unchanged rule throws or times out during the full-workspace sandbox", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    await loadNetworkScenario(world, "hybrid-home");
    const request = centerRequest(world);
    const nodes = await directory(await request("/api/nodes"));
    const nas = nodes.nodes.find(({ title }) => title === "nas");
    assert.ok(nas);
    const pulled = await (await request("/api/workspace/pull")).json();
    const failureAt = world.clock.now() + 60_000;
    const created = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/unstable.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Unstable", source: ${JSON.stringify(nas.nodeId)}, ttlSeconds: 300,
  evaluate(ctx) {
    if (Date.parse(ctx.at) >= ${failureAt}) throw new Error("sandbox exploded");
    return ctx.up({ value: "stable" });
  }
} satisfies ProbeDefinition;`,
        "probes/slow.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Slow", source: ${JSON.stringify(nas.nodeId)}, ttlSeconds: 300,
  evaluate(ctx) {
    if (Date.parse(ctx.at) >= ${failureAt}) while (true) {}
    return ctx.up({ value: "fast" });
  }
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(created.status, 200, await created.clone().text());

    world.clock.advance(60_001);
    const next = await (await request("/api/workspace/pull")).json();
    for (const dryRun of [true, false]) {
      const blocked = await request("/api/workspace/push", "POST", {
        state: next.state,
        dryRun,
        files: {
          ...next.files,
          "probes/fine.ts": fineProbe(nas.nodeId),
        },
      });
      assert.equal(blocked.status, 422, await blocked.clone().text());
      const body = await blocked.json();
      assert.equal(body.code, "preview_failed");
      assert.deepEqual(
        body.diagnostics.map(({ path }: { path: string }) => path),
        ["probes/slow.ts", "probes/unstable.ts"],
      );
      assert.match(body.diagnostics[0].message, /step budget/u);
      assert.match(body.diagnostics[1].message, /sandbox exploded/u);
    }
    assert.equal(
      (await (await request("/api/workspace/pull")).json()).files[
        "probes/fine.ts"
      ],
      undefined,
    );
  });
});

void it("blocks warnings from files changed in this push unless ignoreWarnings is set", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    await loadNetworkScenario(world, "hybrid-home");
    const request = centerRequest(world);
    const nodes = await directory(await request("/api/nodes"));
    const nas = nodes.nodes.find(({ title }) => title === "nas");
    assert.ok(nas);
    const pulled = await (await request("/api/workspace/pull")).json();
    const files = { ...pulled.files, "probes/typo.ts": typoProbe(nas.nodeId) };

    for (const dryRun of [true, false]) {
      const blocked = await request("/api/workspace/push", "POST", {
        state: pulled.state,
        files,
        dryRun,
      });
      assert.equal(blocked.status, 422, await blocked.clone().text());
      const body = (await blocked.json()) as {
        code: string;
        changedWarnings: boolean;
        diagnostics: Array<{ path: string; message: string }>;
      };
      assert.equal(body.code, "workspace_warnings");
      assert.equal(body.changedWarnings, true);
      const warning = body.diagnostics.find(
        ({ path }) => path === "probes/typo.ts",
      );
      assert.ok(warning);
      assert.match(warning.message, /sys\.uptime_secondz/u);
      assert.match(warning.message, /Closest keys: .*sys\.uptime_seconds/u);
      assert.match(warning.message, new RegExp(`Node ${nas.nodeId}`, "u"));
    }
    assert.deepEqual(
      (await (await request("/api/workspace/pull")).json()).files,
      pulled.files,
    );

    const dryPreview = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files,
      dryRun: true,
      ignoreWarnings: true,
    });
    assert.equal(dryPreview.status, 200, await dryPreview.clone().text());
    const dryBody = (await dryPreview.json()) as WorkspacePushResult;
    assert.equal(dryBody.changedWarnings, true);
    assert.ok(
      dryBody.warnings.some(({ path }) => path === "probes/typo.ts"),
      JSON.stringify(dryBody.warnings),
    );
    assert.deepEqual(
      (await (await request("/api/workspace/pull")).json()).files,
      pulled.files,
    );

    const published = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files,
      ignoreWarnings: true,
    });
    assert.equal(published.status, 200, await published.clone().text());
    const publishedBody = (await published.json()) as WorkspacePushResult;
    assert.equal(publishedBody.changedWarnings, true);
    assert.equal(
      (await (await request("/api/workspace/pull")).json()).files[
        "probes/typo.ts"
      ],
      files["probes/typo.ts"],
    );

    const hard = await request("/api/workspace/push", "POST", {
      state: (await (await request("/api/workspace/pull")).json()).state,
      ignoreWarnings: true,
      files: {
        ...(await (await request("/api/workspace/pull")).json()).files,
        "probes/typo.ts": typoProbe(nas.nodeId).replace(
          'ctx.up({ value: "present" })',
          "42",
        ),
      },
    });
    assert.equal(hard.status, 422, await hard.clone().text());
    assert.equal((await hard.json()).code, "typecheck_failed");
  });
});

void it("reports pre-existing warnings without blocking unrelated rule edits", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    await loadNetworkScenario(world, "hybrid-home");
    const request = centerRequest(world);
    const nodes = await directory(await request("/api/nodes"));
    const nas = nodes.nodes.find(({ title }) => title === "nas");
    assert.ok(nas);
    const pulled = await (await request("/api/workspace/pull")).json();
    const seeded = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      ignoreWarnings: true,
      files: { ...pulled.files, "probes/typo.ts": typoProbe(nas.nodeId) },
    });
    assert.equal(seeded.status, 200, await seeded.clone().text());

    const next = await (await request("/api/workspace/pull")).json();
    const edited = await request("/api/workspace/push", "POST", {
      state: next.state,
      files: { ...next.files, "probes/fine.ts": fineProbe(nas.nodeId) },
    });
    assert.equal(edited.status, 200, await edited.clone().text());
    const body = (await edited.json()) as WorkspacePushResult;
    assert.equal(body.changedWarnings, false);
    const warning = body.warnings.find(({ path }) => path === "probes/typo.ts");
    assert.ok(warning, JSON.stringify(body.warnings));
    assert.match(warning.message, /Node .*sys\.uptime_secondz/u);
    assert.equal(
      (await (await request("/api/workspace/pull")).json()).files[
        "probes/fine.ts"
      ],
      fineProbe(nas.nodeId),
    );
  });
});

void it("merges unobserved node-lens keys by rule path and key", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    await loadNetworkScenario(world, "hybrid-home");
    const request = centerRequest(world);
    const nodes = await directory(await request("/api/nodes"));
    assert.ok(nodes.nodes.length > 1);
    const pulled = await (await request("/api/workspace/pull")).json();
    const lens = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  title: "Typo lens",
  project(ctx) {
    const value = ctx.self.metric("sys.uptime_secondz");
    return ctx.stat({ value: value === undefined ? "missing" : "present" });
  }
} satisfies LensDefinition;`;
    const pushed = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      ignoreWarnings: true,
      files: { ...pulled.files, "lenses/typo.ts": lens },
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    const body = (await pushed.json()) as WorkspacePushResult;
    const warnings = body.warnings.filter(
      ({ path }) => path === "lenses/typo.ts",
    );
    assert.equal(warnings.length, 1, JSON.stringify(warnings));
    const [warning] = warnings;
    assert.ok(warning);
    assert.match(warning.message, /sys\.uptime_secondz/u);
    assert.match(warning.message, /Closest keys: .*sys\.uptime_seconds/u);
    const nodesMentioned = /(\d+) nodes?/u.exec(warning.message);
    assert.ok(nodesMentioned);
    assert.ok(Number(nodesMentioned[1]) > 1);
  });
});

void it("warns about probes bound to retired nodes without blocking unrelated edits", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    await loadNetworkScenario(world, "hybrid-home");
    const request = centerRequest(world);
    const nodes = await directory(await request("/api/nodes"));
    const nas = nodes.nodes.find(({ title }) => title === "nas");
    assert.ok(nas);
    const pulled = await (await request("/api/workspace/pull")).json();
    const created = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "probes/nas.ts": fineProbe(nas.nodeId),
      },
    });
    assert.equal(created.status, 200, await created.clone().text());
    const retired = await request(
      `/api/nodes/${encodeURIComponent(nas.nodeId)}/retire`,
      "POST",
      {},
    );
    assert.equal(retired.status, 200, await retired.clone().text());

    const next = await (await request("/api/workspace/pull")).json();
    const active = nodes.nodes.find(({ nodeId }) => nodeId !== nas.nodeId);
    assert.ok(active);
    const unrelated = await request("/api/workspace/push", "POST", {
      state: next.state,
      files: { ...next.files, "probes/fine.ts": fineProbe(active.nodeId) },
    });
    assert.equal(unrelated.status, 200, await unrelated.clone().text());
    const unrelatedBody = (await unrelated.json()) as WorkspacePushResult;
    assert.equal(unrelatedBody.changedWarnings, false);
    const existing = unrelatedBody.warnings.find(
      ({ path }) => path === "probes/nas.ts",
    );
    assert.ok(existing, JSON.stringify(unrelatedBody.warnings));
    assert.match(existing.message, /retired/u);

    const current = await (await request("/api/workspace/pull")).json();
    const blocked = await request("/api/workspace/push", "POST", {
      state: current.state,
      files: {
        ...current.files,
        "probes/retired-source.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Retired source", source: "nas", ttlSeconds: 300,
  evaluate(ctx) { return ctx.up({ value: "fine" }); }
} satisfies ProbeDefinition;`,
        "probes/retired-target.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Retired target", source: ${JSON.stringify(active.nodeId)}, target: { node: "nas" }, ttlSeconds: 300,
  evaluate(ctx) { return ctx.up({ value: "fine" }); }
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(blocked.status, 422, await blocked.clone().text());
    const blockedBody = (await blocked.json()) as {
      code: string;
      diagnostics: Array<{ path: string; message: string }>;
    };
    assert.equal(blockedBody.code, "workspace_warnings");
    for (const path of [
      "probes/retired-source.ts",
      "probes/retired-target.ts",
    ]) {
      const warning = blockedBody.diagnostics.find(
        (diagnostic) => diagnostic.path === path,
      );
      assert.ok(warning, JSON.stringify(blockedBody.diagnostics));
      assert.match(warning.message, /retired/u);
    }

    const published = await request("/api/workspace/push", "POST", {
      state: current.state,
      ignoreWarnings: true,
      files: {
        ...current.files,
        "probes/retired-source.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Retired source", source: "nas", ttlSeconds: 300,
  evaluate(ctx) { return ctx.up({ value: "fine" }); }
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(published.status, 200, await published.clone().text());
    const publishedBody = (await published.json()) as WorkspacePushResult;
    assert.equal(publishedBody.changedWarnings, true);
    const detail = (await (
      await request(`/api/nodes/${encodeURIComponent(nas.nodeId)}`)
    ).json()) as NodeSurface;
    assert.equal(detail.lifecycle, "retired");
  });
});

void it("blocks a new retired-node probe even when the push observes a pre-retirement time", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    await loadNetworkScenario(world, "hybrid-home");
    const request = centerRequest(world);
    const nodes = await directory(await request("/api/nodes"));
    const nas = nodes.nodes.find(({ title }) => title === "nas");
    assert.ok(nas);
    const beforeRetirement = world.clock.now();
    world.clock.advance(2_000);
    const retired = await request(
      `/api/nodes/${encodeURIComponent(nas.nodeId)}/retire`,
      "POST",
      {},
    );
    assert.equal(retired.status, 200, await retired.clone().text());
    assert.ok(world.clock.now() > beforeRetirement);

    const next = await (await request("/api/workspace/pull")).json();
    const blocked = await request("/api/workspace/push", "POST", {
      state: next.state,
      at: new Date(beforeRetirement).toISOString(),
      files: {
        ...next.files,
        "probes/retired-at.ts": fineProbe("nas"),
      },
    });
    assert.equal(blocked.status, 422, await blocked.clone().text());
    const body = (await blocked.json()) as {
      code: string;
      changedWarnings: boolean;
      diagnostics: Array<{ path: string; message: string }>;
    };
    assert.equal(body.code, "workspace_warnings");
    assert.equal(body.changedWarnings, true);
    const warning = body.diagnostics.find(
      ({ path }) => path === "probes/retired-at.ts",
    );
    assert.ok(warning, JSON.stringify(body.diagnostics));
    assert.match(warning.message, /retired node "nas"/u);
    assert.equal(
      (await (await request("/api/workspace/pull")).json()).files[
        "probes/retired-at.ts"
      ],
      undefined,
    );
  });
});

void it("reports every distinct retired probe endpoint and deduplicates a shared node", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    await loadNetworkScenario(world, "hybrid-home");
    const request = centerRequest(world);
    const nodes = await directory(await request("/api/nodes"));
    const nas = nodes.nodes.find(({ title }) => title === "nas");
    const dns = nodes.nodes.find(({ title }) => title === "dns");
    assert.ok(nas && dns);
    for (const node of [nas, dns]) {
      world.clock.advance(1_000);
      const retired = await request(
        `/api/nodes/${encodeURIComponent(node.nodeId)}/retire`,
        "POST",
        {},
      );
      assert.equal(retired.status, 200, await retired.clone().text());
    }

    const pulled = await (await request("/api/workspace/pull")).json();
    const pushed = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      ignoreWarnings: true,
      files: {
        ...pulled.files,
        "probes/retired-both.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Both retired", source: "nas", target: { node: "dns" }, ttlSeconds: 300,
  evaluate(ctx) { return ctx.up({ value: "fine" }); }
} satisfies ProbeDefinition;`,
        "probes/retired-same.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Same retired", source: "nas", target: { node: "nas" }, ttlSeconds: 300,
  evaluate(ctx) { return ctx.up({ value: "fine" }); }
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    const body = (await pushed.json()) as WorkspacePushResult;
    const both = body.warnings.filter(
      ({ path }) => path === "probes/retired-both.ts",
    );
    assert.equal(both.length, 2, JSON.stringify(body.warnings));
    const messages = both.map(({ message }) => message).sort();
    assert.match(messages[0]!, /retired node "dns"/u);
    assert.match(messages[1]!, /retired node "nas"/u);
    const same = body.warnings.filter(
      ({ path }) => path === "probes/retired-same.ts",
    );
    assert.equal(same.length, 1, JSON.stringify(body.warnings));
    assert.match(same[0]!.message, /retired node "nas"/u);
  });
});

void it("rejects an ambiguous live title instead of silently binding its retired namesake", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    await ingestSelf(world, "gw-a", "mac:02:00:00:00:00:01", {
      "sys.name": "gw",
    });
    await ingestSelf(world, "other", "mac:02:00:00:00:00:02", {
      "sys.name": "other",
    });
    const seeded = await (await request("/api/workspace/pull")).json();
    const created = await request("/api/workspace/push", "POST", {
      state: seeded.state,
      files: {
        ...seeded.files,
        "probes/bound.ts": fineProbe("gw"),
      },
    });
    assert.equal(created.status, 200, await created.clone().text());

    world.clock.advance(1_000);
    await ingestSelf(world, "gw-c", "mac:02:00:00:00:00:03", {
      "sys.name": "gw",
    });
    await ingestSelf(world, "gw-d", "mac:02:00:00:00:00:04", {
      "sys.name": "gw",
      "test.marker": "retire",
    });
    const topology = (await (
      await request("/api/topology?include=status")
    ).json()) as {
      nodes: Array<{ nodeId: string; title: string }>;
    };
    const candidates = topology.nodes.filter(({ title }) => title === "gw");
    assert.equal(candidates.length, 3);
    let retireId: string | undefined;
    for (const candidate of candidates) {
      const detail = (await (
        await request(`/api/nodes/${encodeURIComponent(candidate.nodeId)}`)
      ).json()) as NodeSurface;
      if (detail.attributes["test.marker"] === "retire")
        retireId = candidate.nodeId;
    }
    assert.ok(retireId);
    const retired = await request(
      `/api/nodes/${encodeURIComponent(retireId)}/retire`,
      "POST",
      {},
    );
    assert.equal(retired.status, 200, await retired.clone().text());

    const pulled = await (await request("/api/workspace/pull")).json();
    const blocked = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      ignoreWarnings: true,
      files: {
        ...pulled.files,
        "probes/ambiguous.ts": fineProbe("gw"),
      },
    });
    assert.equal(blocked.status, 422, await blocked.clone().text());
    const body = (await blocked.json()) as {
      code: string;
      diagnostics: Array<{ path: string; message: string }>;
    };
    assert.equal(body.code, "preview_failed");
    assert.match(
      body.diagnostics[0]!.message,
      /Unknown or ambiguous node reference: gw/u,
    );
    assert.equal(
      (await (await request("/api/workspace/pull")).json()).files[
        "probes/ambiguous.ts"
      ],
      undefined,
    );
  });
});

void it("treats a node-scoped series line targeting the projected self as a relative read", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    await loadNetworkScenario(world, "hybrid-home");
    const request = centerRequest(world);
    const topology = (await (
      await request("/api/topology?include=status")
    ).json()) as {
      nodes: Array<{ nodeId: string; onlineState: string; title: string }>;
    };
    const unmanaged = topology.nodes.find(
      ({ onlineState }) => onlineState === "unmanaged",
    );
    assert.ok(unmanaged);
    const metrics = (await (
      await request(
        `/api/nodes/${encodeURIComponent(unmanaged.nodeId)}/metrics`,
      )
    ).json()) as { metrics: unknown[] };
    assert.equal(metrics.metrics.length, 0);

    const pulled = await (await request("/api/workspace/pull")).json();
    const lens = (key: string) =>
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "series",
  title: "Self series",
  project(ctx) {
    return ctx.series({
      lines: [{ label: "CPU", node: ctx.self.id, metricKey: ${JSON.stringify(key)} }],
    });
  }
} satisfies LensDefinition;`;
    const pushed = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "lenses/self-series.ts": lens("sys.uptime_seconds"),
      },
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());
    const body = (await pushed.json()) as WorkspacePushResult;
    assert.equal(body.changedWarnings, false);
    assert.equal(
      body.warnings.some(({ path }) => path === "lenses/self-series.ts"),
      false,
      JSON.stringify(body.warnings),
    );

    const next = await (await request("/api/workspace/pull")).json();
    const typo = await request("/api/workspace/push", "POST", {
      state: next.state,
      ignoreWarnings: true,
      files: {
        ...next.files,
        "lenses/self-typo.ts": lens("sys.uptime_secondz"),
      },
    });
    assert.equal(typo.status, 200, await typo.clone().text());
    const typoBody = (await typo.json()) as WorkspacePushResult;
    const warnings = typoBody.warnings.filter(
      ({ path }) => path === "lenses/self-typo.ts",
    );
    assert.equal(warnings.length, 1, JSON.stringify(typoBody.warnings));
    assert.match(warnings[0]!.message, /sys\.uptime_secondz/u);
    assert.match(warnings[0]!.message, /\d+ nodes?/u);
  });
});

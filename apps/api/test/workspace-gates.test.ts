import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import type { NodeSurface, WorkspacePushResult } from "@enoki/core";
import { loadNetworkScenario } from "@enoki/test-scenarios";

import { centerRequest } from "./center.ts";

const fineCheck = (
  source: string,
) => `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Fine", source: ${JSON.stringify(source)}, ttlSeconds: 300,
  evaluate(ctx) { return ctx.up("fine"); }
} satisfies CheckDefinition;`;

const typoCheck = (
  source: string,
) => `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Typo", source: ${JSON.stringify(source)}, ttlSeconds: 300,
  evaluate(ctx) {
    const value = ctx.self.metric("sys.uptime_secondz");
    return value === undefined ? ctx.unknown("missing") : ctx.up("present");
  }
} satisfies CheckDefinition;`;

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
        "checks/unstable.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Unstable", source: ${JSON.stringify(nas.nodeId)}, ttlSeconds: 300,
  evaluate(ctx) {
    if (Date.parse(ctx.at) >= ${failureAt}) throw new Error("sandbox exploded");
    return ctx.up("stable");
  }
} satisfies CheckDefinition;`,
        "checks/slow.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Slow", source: ${JSON.stringify(nas.nodeId)}, ttlSeconds: 300,
  evaluate(ctx) {
    if (Date.parse(ctx.at) >= ${failureAt}) while (true) {}
    return ctx.up("fast");
  }
} satisfies CheckDefinition;`,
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
          "checks/fine.ts": fineCheck(nas.nodeId),
        },
      });
      assert.equal(blocked.status, 422, await blocked.clone().text());
      const body = await blocked.json();
      assert.equal(body.code, "preview_failed");
      assert.deepEqual(
        body.diagnostics.map(({ path }: { path: string }) => path),
        ["checks/slow.ts", "checks/unstable.ts"],
      );
      assert.match(body.diagnostics[0].message, /50ms/u);
      assert.match(body.diagnostics[1].message, /sandbox exploded/u);
    }
    assert.equal(
      (await (await request("/api/workspace/pull")).json()).files[
        "checks/fine.ts"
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
    const files = { ...pulled.files, "checks/typo.ts": typoCheck(nas.nodeId) };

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
        ({ path }) => path === "checks/typo.ts",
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
      dryBody.warnings.some(({ path }) => path === "checks/typo.ts"),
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
        "checks/typo.ts"
      ],
      files["checks/typo.ts"],
    );

    const hard = await request("/api/workspace/push", "POST", {
      state: (await (await request("/api/workspace/pull")).json()).state,
      ignoreWarnings: true,
      files: {
        ...(await (await request("/api/workspace/pull")).json()).files,
        "checks/typo.ts": typoCheck(nas.nodeId).replace(
          'ctx.up("present")',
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
      files: { ...pulled.files, "checks/typo.ts": typoCheck(nas.nodeId) },
    });
    assert.equal(seeded.status, 200, await seeded.clone().text());

    const next = await (await request("/api/workspace/pull")).json();
    const edited = await request("/api/workspace/push", "POST", {
      state: next.state,
      files: { ...next.files, "checks/fine.ts": fineCheck(nas.nodeId) },
    });
    assert.equal(edited.status, 200, await edited.clone().text());
    const body = (await edited.json()) as WorkspacePushResult;
    assert.equal(body.changedWarnings, false);
    const warning = body.warnings.find(({ path }) => path === "checks/typo.ts");
    assert.ok(warning, JSON.stringify(body.warnings));
    assert.match(warning.message, /Node .*sys\.uptime_secondz/u);
    assert.equal(
      (await (await request("/api/workspace/pull")).json()).files[
        "checks/fine.ts"
      ],
      fineCheck(nas.nodeId),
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

void it("warns about checks bound to retired nodes without blocking unrelated edits", async () => {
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
        "checks/nas.ts": fineCheck(nas.nodeId),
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
      files: { ...next.files, "checks/fine.ts": fineCheck(active.nodeId) },
    });
    assert.equal(unrelated.status, 200, await unrelated.clone().text());
    const unrelatedBody = (await unrelated.json()) as WorkspacePushResult;
    assert.equal(unrelatedBody.changedWarnings, false);
    const existing = unrelatedBody.warnings.find(
      ({ path }) => path === "checks/nas.ts",
    );
    assert.ok(existing, JSON.stringify(unrelatedBody.warnings));
    assert.match(existing.message, /retired/u);

    const current = await (await request("/api/workspace/pull")).json();
    const blocked = await request("/api/workspace/push", "POST", {
      state: current.state,
      files: {
        ...current.files,
        "checks/retired-source.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Retired source", source: "nas", ttlSeconds: 300,
  evaluate(ctx) { return ctx.up("fine"); }
} satisfies CheckDefinition;`,
        "checks/retired-target.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Retired target", source: ${JSON.stringify(active.nodeId)}, target: { node: "nas" }, ttlSeconds: 300,
  evaluate(ctx) { return ctx.up("fine"); }
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(blocked.status, 422, await blocked.clone().text());
    const blockedBody = (await blocked.json()) as {
      code: string;
      diagnostics: Array<{ path: string; message: string }>;
    };
    assert.equal(blockedBody.code, "workspace_warnings");
    for (const path of [
      "checks/retired-source.ts",
      "checks/retired-target.ts",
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
        "checks/retired-source.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Retired source", source: "nas", ttlSeconds: 300,
  evaluate(ctx) { return ctx.up("fine"); }
} satisfies CheckDefinition;`,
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

import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { loadNetworkScenario } from "@enoki/test-scenarios";

import type { CliJourney } from "../journey.ts";

const journey: CliJourney = {
  name: "workspace",
  modes: ["source", "packed"],
  async run({ command, workDir, world }) {
    await loadNetworkScenario(world, "hybrid-home");
    const missing = await command(["push", "--output=structured"]);
    assert.equal(missing.exitCode, 1);
    assert.partialDeepStrictEqual(JSON.parse(missing.stderr), {
      data: { code: "workspace_missing" },
    });
    const work = join(workDir, "rules");
    const second = join(workDir, "second");
    const pull = await command(["pull", work]);
    assert.equal(pull.exitCode, 0, pull.stderr);
    assert.match(
      await readFile(join(work, ".enoki", "sdk.d.ts"), "utf8"),
      /"nas"/u,
    );
    assert.match(
      await readFile(join(work, "tsconfig.json"), "utf8"),
      /"strict": true/u,
    );
    const uptime = join(work, "checks", "uptime.ts");
    const source = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Uptime", source: "nas", ttlSeconds: 20,
  evaluate(ctx) { return ctx.self.metric("sys.uptime_seconds") >= 0 ? ctx.up() : ctx.degraded("Uptime unavailable"); }
} satisfies CheckDefinition;
`;
    const probe = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "NAS reachability", source: "router", target: { node: "nas" }, ttlSeconds: 120,
  evaluate(ctx) { return ctx.self.metric("sys.uptime_seconds") >= 0 ? ctx.up() : ctx.down("Router unavailable"); }
} satisfies CheckDefinition;
`;
    await writeFile(uptime, source);
    await writeFile(join(work, "checks", "reachability.ts"), probe);
    const lens = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "uptime",
  title: "Uptime seconds",
  project(ctx) {
    const uptime = ctx.self.metric("sys.uptime_seconds");
    return uptime === undefined ? ctx.notApplicable() : ctx.stat({ value: String(uptime) });
  }
} satisfies LensDefinition;
`;
    await writeFile(join(work, "lenses", "uptime.ts"), lens);
    const base = await readFile(join(work, ".enoki", "state.json"), "utf8");
    const preview = await command([
      "push",
      work,
      "--dry-run",
      "--at",
      new Date(world.clock.now()).toISOString(),
      "--output=structured",
    ]);
    assert.equal(preview.exitCode, 0, preview.stderr);
    assert.partialDeepStrictEqual(JSON.parse(preview.stdout), {
      data: {
        dryRun: true,
        changes: [
          {
            path: "checks/reachability.ts",
            before: null,
            after: { state: "up" },
          },
          { path: "checks/uptime.ts", before: null, after: { state: "up" } },
        ],
      },
    });
    const lensPreview = JSON.parse(preview.stdout).data.changes.find(
      ({ path }: { path: string }) => path === "lenses/uptime.ts",
    );
    assert.equal(lensPreview.after.scope, "node");
    const entries = lensPreview.after.nodes as Array<{
      title: string;
      outcome: { status: string; block?: { title: string } };
    }>;
    assert.partialDeepStrictEqual(
      entries.find(({ title }) => title === "nas")?.outcome,
      { status: "available", block: { title: "Uptime seconds" } },
    );
    assert.equal(
      entries.find(({ title }) => title === "laptop")?.outcome.status,
      "not_applicable",
    );
    assert.equal(
      await readFile(join(work, ".enoki", "state.json"), "utf8"),
      base,
    );
    const push = await command(["push", work]);
    assert.equal(push.exitCode, 0, push.stderr);
    assert.match(push.stdout, /checks\/uptime\.ts/u);
    assert.match(push.stdout, /nas +Uptime seconds/u);
    assert.equal((await command(["pull", second])).exitCode, 0);
    assert.equal(
      await readFile(join(second, "checks", "uptime.ts"), "utf8"),
      source,
    );
    assert.equal(
      await readFile(join(second, "lenses", "uptime.ts"), "utf8"),
      lens,
    );
    await writeFile(uptime, source.replace("Uptime", "Uptime on center"));
    assert.equal((await command(["push", work])).exitCode, 0);
    await rm(join(second, "checks", "reachability.ts"));
    const independent = await command(["push", second]);
    assert.equal(independent.exitCode, 0, independent.stderr);
    const third = join(workDir, "third");
    assert.equal((await command(["pull", third])).exitCode, 0);
    assert.match(
      await readFile(join(third, "checks", "uptime.ts"), "utf8"),
      /Uptime on center/u,
    );
    await assert.rejects(readFile(join(third, "checks", "reachability.ts")), {
      code: "ENOENT",
    });
    await writeFile(
      join(second, "checks", "uptime.ts"),
      source.replace("Uptime", "Conflicting edit"),
    );
    const conflict = await command(["push", second, "--output=structured"]);
    assert.equal(conflict.exitCode, 1);
    assert.partialDeepStrictEqual(JSON.parse(conflict.stderr), {
      data: {
        code: "workspace_conflict",
        diagnostics: [{ path: "checks/uptime.ts" }],
      },
    });
  },
};

export default journey;

import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { loadNetworkScenario } from "@enoki/test-scenarios";

import type { CliJourney } from "../journey.ts";

const journey: CliJourney = {
  name: "workspace",
  modes: ["source", "packed"],
  async run({ command, workDir, world }) {
    const home = await loadNetworkScenario(world, "standard-home");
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
      /"Roaming phone"/u,
    );
    assert.match(
      await readFile(join(work, "tsconfig.json"), "utf8"),
      /"strict": true/u,
    );
    const battery = join(work, "checks", "battery.ts");
    const source = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Battery", source: "Roaming phone", ttlSeconds: 20,
  evaluate(ctx) { return ctx.self.metric("battery.charge_pct") > 15 ? ctx.up() : ctx.degraded("Charge soon"); }
} satisfies CheckDefinition;
`;
    const probe = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Phone reachability", source: "Home router", target: { node: "Roaming phone" }, ttlSeconds: 120,
  evaluate(ctx) { return ctx.self.attr("probe.phone_reachable") ? ctx.up() : ctx.down("Phone unreachable"); }
} satisfies CheckDefinition;
`;
    const guest = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Guest service", source: "Home guest", ttlSeconds: 60,
  evaluate(ctx) { return ctx.degraded("Slow response"); }
} satisfies CheckDefinition;
`;
    await writeFile(battery, source);
    await writeFile(join(work, "checks", "guest.ts"), guest);
    await writeFile(join(work, "checks", "reachability.ts"), probe);
    const lens = `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  project(ctx) {
    const charge = ctx.self.metric("battery.charge_pct");
    return charge === undefined ? [] : [ctx.stat({ id: "charge", title: "Battery charge", value: String(charge) })];
  }
} satisfies LensDefinition;
`;
    await writeFile(join(work, "lenses", "battery.ts"), lens);
    const base = await readFile(join(work, ".enoki", "state.json"), "utf8");
    const preview = await command([
      "push",
      work,
      "--dry-run",
      "--at",
      new Date(home.baselineAt).toISOString(),
      "--output=structured",
    ]);
    assert.equal(preview.exitCode, 0, preview.stderr);
    assert.partialDeepStrictEqual(JSON.parse(preview.stdout), {
      data: {
        dryRun: true,
        changes: [
          { path: "checks/battery.ts", before: null, after: { state: "up" } },
          {
            path: "checks/guest.ts",
            before: null,
            after: { state: "degraded" },
          },
          {
            path: "checks/reachability.ts",
            before: null,
            after: { state: "up" },
          },
        ],
      },
    });
    const lensPreview = JSON.parse(preview.stdout).data.changes.find(
      ({ path }: { path: string }) => path === "lenses/battery.ts",
    );
    assert.equal(lensPreview.after.scope, "node");
    const entries = lensPreview.after.nodes as Array<{
      title: string;
      blocks: unknown[];
    }>;
    assert.partialDeepStrictEqual(
      entries.find(({ title }) => title === "Roaming phone")?.blocks,
      [{ title: "Battery charge" }],
    );
    assert.deepEqual(
      entries.find(({ title }) => title === "Home NAS")?.blocks,
      [],
    );
    assert.equal(
      await readFile(join(work, ".enoki", "state.json"), "utf8"),
      base,
    );
    const push = await command(["push", work]);
    assert.equal(push.exitCode, 0, push.stderr);
    assert.match(push.stdout, /checks\/battery\.ts/u);
    assert.match(push.stdout, /Roaming phone +Battery charge/u);
    assert.equal((await command(["pull", second])).exitCode, 0);
    assert.equal(
      await readFile(join(second, "checks", "battery.ts"), "utf8"),
      source,
    );
    assert.equal(
      await readFile(join(second, "lenses", "battery.ts"), "utf8"),
      lens,
    );
    const overview = await command(["brief", "--output=structured"]);
    const phone = (
      JSON.parse(overview.stdout) as {
        data: {
          nodes: { nodeId: string; title: string; nodeIndicator: string }[];
        };
      }
    ).data.nodes.find(({ title }) => title === "Roaming phone");
    assert.ok(phone);
    assert.equal(phone.nodeIndicator, "healthy");
    assert.partialDeepStrictEqual(JSON.parse(overview.stdout), {
      data: {
        checkLinks: [
          {
            checkId: "reachability",
            targetId: phone.nodeId,
            verdict: { state: "up" },
          },
        ],
      },
    });
    const brief = (await command(["brief"])).stdout;
    assert.match(brief, /Home NAS.*unchecked/u);
    assert.match(brief, /Home guest.*warning/u);
    assert.match(brief, /remote-peer.*unknown/u);
    await home.advance();
    await home.advance();
    const sleeping = await command(["node", phone.nodeId]);
    assert.equal(sleeping.exitCode, 0, sleeping.stderr);
    assert.match(sleeping.stdout, /Roaming phone.*asleep/u);
    assert.match(sleeping.stdout, /Battery.*unknown/u);
    await home.advance();
    const down = await command(["node", phone.nodeId, "--output=structured"]);
    assert.equal(down.exitCode, 0, down.stderr);
    assert.partialDeepStrictEqual(JSON.parse(down.stdout), {
      data: {
        nodes: [
          {
            healthState: "asleep",
            nodeIndicator: "critical",
            checks: [
              { name: "Battery", verdict: { state: "unknown" } },
              { name: "Phone reachability", verdict: { state: "down" } },
            ],
          },
        ],
      },
    });

    await writeFile(battery, source.replace("Battery", "Battery on center"));
    assert.equal((await command(["push", work])).exitCode, 0);
    await rm(join(second, "checks", "reachability.ts"));
    const independent = await command(["push", second]);
    assert.equal(independent.exitCode, 0, independent.stderr);
    const third = join(workDir, "third");
    assert.equal((await command(["pull", third])).exitCode, 0);
    assert.match(
      await readFile(join(third, "checks", "battery.ts"), "utf8"),
      /Battery on center/u,
    );
    await assert.rejects(readFile(join(third, "checks", "reachability.ts")), {
      code: "ENOENT",
    });
    await writeFile(
      join(second, "checks", "battery.ts"),
      source.replace("Battery", "Conflicting edit"),
    );
    const conflict = await command(["push", second, "--output=structured"]);
    assert.equal(conflict.exitCode, 1);
    assert.partialDeepStrictEqual(JSON.parse(conflict.stderr), {
      data: {
        code: "workspace_conflict",
        diagnostics: [{ path: "checks/battery.ts" }],
      },
    });
  },
};

export default journey;

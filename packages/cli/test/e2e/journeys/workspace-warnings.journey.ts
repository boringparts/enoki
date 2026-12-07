import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { loadNetworkScenario } from "@enoki/test-scenarios";

import type { CliJourney } from "../journey.ts";

const journey: CliJourney = {
  name: "workspace-warnings",
  async run({ command, workDir, world }) {
    await loadNetworkScenario(world, "bypass-gateway");
    const work = join(workDir, "rules");
    const pull = await command(["pull", work]);
    assert.equal(pull.exitCode, 0, pull.stderr);
    const typo = join(work, "probes", "typo.ts");
    const typoSource = `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Typo", source: "Bypass client", ttlSeconds: 600,
  evaluate(ctx) {
    const value = ctx.self.metric("sys.uptime_secondz");
    return value === undefined ? ctx.unknown() : ctx.up({ value: "present" });
  }
} satisfies ProbeDefinition;`;
    await writeFile(typo, typoSource);
    const state = join(work, ".enoki", "state.json");
    const before = await readFile(state, "utf8");

    for (const args of [
      ["push", work, "--dry-run"],
      ["push", work],
    ]) {
      const blocked = await command(args);
      assert.equal(blocked.exitCode, 1, blocked.stdout);
      assert.match(blocked.stderr, /changed rules have warnings/u);
      assert.match(blocked.stderr, /--ignore-warnings/u);
      assert.match(blocked.stderr, /sys\.uptime_secondz/u);
    }

    const preview = await command([
      "push",
      work,
      "--dry-run",
      "--ignore-warnings",
    ]);
    assert.equal(preview.exitCode, 0, preview.stderr);
    assert.match(preview.stdout, /Workspace warnings \(\d+\):/u);
    assert.match(preview.stdout, /sys\.uptime_secondz/u);
    assert.equal(await readFile(state, "utf8"), before);

    const pushed = await command(["push", work, "--ignore-warnings"]);
    assert.equal(pushed.exitCode, 0, pushed.stderr);
    assert.match(pushed.stdout, /Workspace warnings/u);
    assert.equal(await readFile(typo, "utf8"), typoSource);

    const unrelatedPath = join(work, "probes", "fine.ts");
    await writeFile(
      unrelatedPath,
      `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Fine", source: "Bypass client", ttlSeconds: 600,
  evaluate(ctx) { return ctx.up({ value: "fine" }); }
} satisfies ProbeDefinition;`,
    );
    const unrelated = await command(["push", work]);
    assert.equal(unrelated.exitCode, 0, unrelated.stderr);
    assert.match(unrelated.stdout, /probes\/fine\.ts/u);
    assert.match(unrelated.stdout, /Workspace warnings \(\d+\):/u);
    assert.match(unrelated.stdout, /probes\/typo\.ts/u);

    const lensPath = join(work, "lenses", "typo-lens.ts");
    await writeFile(
      lensPath,
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  title: "Typo lens",
  project(ctx) {
    const value = ctx.self.metric("sys.uptime_secondz");
    return ctx.stat({ value: value === undefined ? "missing" : "present" });
  }
} satisfies LensDefinition;`,
    );
    const lensPush = await command(["push", work, "--ignore-warnings"]);
    assert.equal(lensPush.exitCode, 0, lensPush.stderr);
    const lensWarnings = lensPush.stdout
      .split("\n")
      .filter((line) =>
        line.trimStart().startsWith("lenses/typo-lens.ts  Unobserved"),
      );
    assert.equal(lensWarnings.length, 1, lensPush.stdout);
    assert.match(lensWarnings[0]!, /sys\.uptime_secondz/u);
    assert.match(lensWarnings[0]!, /\d+ nodes?/u);
  },
};

export default journey;

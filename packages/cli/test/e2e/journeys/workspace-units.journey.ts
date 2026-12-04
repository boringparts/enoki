import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { loadNetworkScenario } from "@enoki/test-scenarios";

import type { CliJourney } from "../journey.ts";

const journey: CliJourney = {
  name: "workspace-units",
  modes: ["source", "packed"],
  async run({ command, workDir, world }) {
    await loadNetworkScenario(world, "all-in-one");
    const work = join(workDir, "rules");
    const pull = await command(["pull", work]);
    assert.equal(pull.exitCode, 0, pull.stderr);
    const state = join(work, ".enoki", "state.json");
    const before = await readFile(state, "utf8");

    for (const name of ["system-load", "system-uptime"]) {
      const file = join(work, "lenses", `${name}.ts`);
      await writeFile(file, `${await readFile(file, "utf8")}\n`);
    }
    const defaults = await command(["workspace", "diff", work]);
    assert.equal(defaults.exitCode, 0, defaults.stderr);
    assert.match(defaults.stdout, /过去 1 分钟平均系统负载/u);
    assert.match(defaults.stdout, /运行时长 (?:\d+ (?:天|小时|分钟|秒))/u);

    const target = world.clock.now();
    const description = "Expiry at the selected observation time";
    await writeFile(
      join(work, "lenses", "expiry.ts"),
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global", kind: "stat", title: "Expiry", description: ${JSON.stringify(description)},
  project(ctx) { return ctx.stat({ value: ${target}, unit: ctx.units.countdown }); }
} satisfies LensDefinition;
`,
    );
    await writeFile(
      join(work, "lenses", "semantic-table.ts"),
      `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global", kind: "table", title: "Semantic readings",
  project(ctx) {
    const units = ctx.units;
    return ctx.table({
      columns: [
        { key: "duration", label: "Duration", unit: units.duration },
        { key: "recorded", label: "Recorded", unit: units.timestamp },
        { key: "percent", label: "Utilization", unit: units.percent },
        { key: "temperature", label: "Temperature", unit: units.celsius },
        { key: "power", label: "Power", unit: units.watts },
        { key: "voltage", label: "Voltage", unit: units.volts },
        { key: "bytes", label: "Storage", unit: units.bytes },
        { key: "bytesPerSec", label: "Transfer", unit: units.bytesPerSec },
        { key: "bitsPerSec", label: "Link", unit: units.bitsPerSec },
        { key: "rate", label: "Rate", unit: units.custom({ suffix: "req/s" }) },
        { key: "mass", label: "Mass", unit: units.custom({ base: 1000, units: ["g", "kg"] }) },
        { key: "requests", label: "Requests", unit: units.custom({ steps: [[1, "requests"], [1000, "thousand requests"]] }) },
        { key: "missing", label: "Unavailable", unit: units.volts },
      ],
      rows: [
        { duration: 12000000, recorded: Date.UTC(2025, 0, 2, 8, 15), percent: 42, temperature: 32, power: 1500, voltage: 12, bytes: 1536, bytesPerSec: 2048, bitsPerSec: 1250000, rate: 12.345, mass: 1500, requests: 2500, missing: null },
        { duration: 34560000000, recorded: Date.UTC(2025, 0, 3), percent: null, temperature: null, power: 2000000, voltage: null, bytes: null, bytesPerSec: null, bitsPerSec: null, rate: null, mass: null, requests: null, missing: null },
        { duration: 12.4, recorded: null, percent: null, temperature: null, power: null, voltage: null, bytes: null, bytesPerSec: null, bitsPerSec: null, rate: null, mass: null, requests: null, missing: null },
      ],
    });
  }
} satisfies LensDefinition;
`,
    );

    for (const [name, rows] of [
      [
        "aligned-table",
        `[
        { node: "界", count: 1, power: 4 },
        { node: "abcd", count: 233, power: 147 },
        { node: "e\u0301", count: null, power: null },
      ]`,
      ],
      ["empty-table", "[]"],
    ]) {
      await writeFile(
        join(work, "lenses", `${name}.ts`),
        `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global", kind: "table", title: "${name}",
  project(ctx) {
    return ctx.table({
      columns: [
        { key: "node", label: "Node" },
        { key: "count", label: "N" },
        { key: "power", label: "Load", unit: ctx.units.watts },
      ],
      rows: ${rows},
    });
  }
} satisfies LensDefinition;
`,
      );
    }

    const tables = [
      [
        "After  aligned-table (3 rows)",
        "    Node |   N |  Load",
        "    界   |   1 |   4 W",
        "    abcd | 233 | 147 W",
        "    e\u0301    |   — |     —",
      ].join("\n"),
      "After  empty-table (0 rows)\n    Node | N | Load",
    ];
    for (const [delta, expiry] of [
      [12_000_000, "剩余 3 小时 20 分钟"],
      [59_999, "即将到期"],
    ] as const) {
      const at = new Date(target - delta).toISOString();
      const diff = await command(["workspace", "diff", work, "--at", at]);
      assert.equal(diff.exitCode, 0, diff.stderr);
      assert.ok(diff.stdout.includes(description), diff.stdout);
      assert.ok(diff.stdout.includes(expiry), diff.stdout);
      for (const reading of [
        "3 小时 20 分钟",
        "1 年 35 天",
        "12.4 毫秒",
        "2025年1月2日 08:15 UTC",
        "2025年1月3日",
        "42%",
        "32 °C",
        "1.5 kW",
        "2 MW",
        "12 V",
        "1.5 KiB",
        "2 KiB/s",
        "1.25 Mbit/s",
        "12.35 req/s",
        "1.5 kg",
        "2.5 thousand requests",
        ...tables,
      ]) {
        assert.ok(diff.stdout.includes(reading), diff.stdout);
      }
    }
    const structured = await command([
      "workspace",
      "diff",
      work,
      "--output=structured",
    ]);
    assert.equal(structured.exitCode, 0, structured.stderr);
    assert.partialDeepStrictEqual(JSON.parse(structured.stdout), {
      data: {
        at: target,
        dryRun: true,
        changes: [{ path: "lenses/expiry.ts", after: { description } }],
      },
    });
    assert.equal(await readFile(state, "utf8"), before);

    world.clock.advance(259_200_000);
    const push = await command(["workspace", "push", work]);
    assert.equal(push.exitCode, 0, push.stderr);
    assert.ok(push.stdout.includes(description), push.stdout);
    assert.ok(push.stdout.includes("已过期 3 天"), push.stdout);
    for (const table of tables) {
      assert.ok(push.stdout.includes(table), push.stdout);
    }
    const published = await readFile(state, "utf8");
    assert.notEqual(published, before);

    const invalidPath = join(work, "lenses", "invalid-reading.ts");
    for (const [declarations, text, project, diagnostic] of [
      [
        'const description = "first\\nsecond";',
        'title: "Reading", description',
        "ctx.stat({ value: 1 })",
        /description.*single line/u,
      ],
      [
        "",
        'title: "first\\nsecond"',
        "ctx.stat({ value: 1 })",
        /title.*single line/u,
      ],
      ["", 'title: "Reading"', "ctx.stat(data)", /value.*non-blank/u],
      [
        "",
        'title: "Reading"',
        "ctx.stat({ value: 10, unit: ctx.units.custom(custom) })",
        /suffix.*non-blank/u,
      ],
    ] as const) {
      await writeFile(
        invalidPath,
        `import type { LensDefinition } from "@enoki/sdk";
${declarations}
export default {
  scope: "global", kind: "stat", ${text},
  project(ctx) {
    const data = { value: "" };
    const custom = { suffix: " " };
    return ${project};
  }
} satisfies LensDefinition;`,
      );
      const rejected = await command(["workspace", "diff", work]);
      assert.equal(rejected.exitCode, 1, rejected.stdout);
      assert.match(rejected.stderr, diagnostic);
      assert.equal(await readFile(state, "utf8"), published);
    }
  },
};

export default journey;

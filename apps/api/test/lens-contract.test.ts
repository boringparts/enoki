import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  lensCatalogResponseSchema,
  lensDefinitionResponseSchema,
  lensResultResponseSchema,
} from "@enoki/core";
import { readScenarioSamples } from "@enoki/test-scenarios";

import { archivedObserver, centerRequest } from "./center.ts";

void it("validates single-line lens text and preserves it in previews and the catalog across restarts", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    let request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const path = "lenses/observation-description.ts";
    const submitSource = (source: string, dryRun: boolean) =>
      request("/api/workspace/push", "POST", {
        state,
        files: {
          ...files,
          [path]: `import type { LensDefinition } from "@enoki/sdk";\n${source}`,
        },
        dryRun,
      });
    const submit = (fields: string, dryRun: boolean, declarations = "") =>
      submitSource(
        `${declarations}
export default {
  scope: "global", kind: "stat", ${fields},
  project(ctx) { return ctx.stat({ value: "Observed" }); },
} satisfies LensDefinition;`,
        dryRun,
      );
    const description = "Observations collected over the preceding minute. "
      .repeat(8)
      .trim();
    const preview = await submit(
      "title, description",
      true,
      `const title = "Observation"; const description: string = ${JSON.stringify(`  ${description}  `)};`,
    );
    assert.equal(preview.status, 200, await preview.clone().text());
    assert.partialDeepStrictEqual((await preview.json()).changes, [
      { path, before: null, after: { scope: "global", description } },
    ]);
    for (const invalid of [
      "  ",
      "two\nlines",
      "two\rlines",
      "trailing\n",
      123,
    ]) {
      const rejected = await submit(
        `title: "Observation", description: ${JSON.stringify(invalid)}`,
        true,
      );
      assert.equal(rejected.status, 422, String(invalid));
      const problem = await rejected.json();
      assert.equal(problem.code, "typecheck_failed");
      assert.match(problem.diagnostics[0].message, /description|string/u);
    }
    for (const [field, fields, declarations] of [
      ["title", 'title: "two\\nlines"', ""],
      ["title", "title", 'const title: string = "two\\rlines";'],
      [
        "description",
        'title: "Observation", description',
        'const description = "first\\nsecond";',
      ],
      [
        "description",
        'title: "Observation", description: note',
        'const note: string = "first\\nsecond";',
      ],
    ] as const) {
      const rejected = await submit(fields, true, declarations);
      assert.equal(rejected.status, 422, fields);
      assert.partialDeepStrictEqual(await rejected.json(), {
        code: "typecheck_failed",
        diagnostics: [
          { path, message: `Lens ${field} must be a non-blank single line.` },
        ],
      });
    }
    for (const [field, fields] of [
      ["title", 'title: ["two", "lines"].join("\\n")'],
      [
        "description",
        'title: "Observation", description: ["two", "lines"].join("\\n")',
      ],
    ] as const) {
      const rejected = await submit(fields, true);
      assert.equal(rejected.status, 422, fields);
      assert.partialDeepStrictEqual(await rejected.json(), {
        code: "preview_failed",
        diagnostics: [
          { path, message: `Lens ${field} must be a non-blank single line.` },
        ],
      });
    }
    const literal = `{
  scope: "global", kind: "stat", title: "first\\nsecond",
  project(ctx) { return ctx.stat({ value: "Observed" }); },
}`;
    for (const definition of [
      `const lens: LensDefinition = ${literal}; export default lens;`,
      `const lens: LensDefinition = ${literal}; export { lens as default };`,
      `export default ${literal} as const satisfies LensDefinition;`,
    ]) {
      const annotated = await submitSource(definition, true);
      assert.equal(annotated.status, 422);
      assert.partialDeepStrictEqual(await annotated.json(), {
        code: "typecheck_failed",
        diagnostics: [
          { path, message: "Lens title must be a non-blank single line." },
        ],
      });
    }
    const changedBeforeExport = await submitSource(
      `const lens = ${literal} satisfies LensDefinition; lens.title = "Observation"; export default lens;`,
      true,
    );
    assert.equal(
      changedBeforeExport.status,
      200,
      await changedBeforeExport.clone().text(),
    );
    const published = await submit(
      `title: "Observation", description: ${JSON.stringify(description)}`,
      false,
    );
    assert.equal(published.status, 200, await published.clone().text());
    await world.restart();
    request = centerRequest(world);

    const catalog = lensCatalogResponseSchema.parse(
      await (await request("/api/lenses")).json(),
    );
    const lensId = "observation-description";
    assert.equal(
      catalog.lenses.find((lens) => lens.lensId === lensId)?.description,
      description,
    );
    const definition = lensDefinitionResponseSchema.parse(
      await (await request(`/api/lenses/${lensId}`)).json(),
    );
    assert.equal(definition.description, description);
  });
});

void it("returns frozen semantic units and nullable typed cells in workspace previews", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const path = "lenses/semantic-units.ts";
    const source = (
      project: string,
    ) => `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global", kind: "table", title: "Readings",
  project(ctx) { ${project} }
} satisfies LensDefinition;`;
    const submit = (project: string) =>
      request("/api/workspace/push", "POST", {
        state,
        files: { ...files, [path]: source(project) },
        dryRun: true,
      });
    const kinds = [
      "bytes",
      "bytesPerSec",
      "bitsPerSec",
      "duration",
      "timestamp",
      "countdown",
      "percent",
      "celsius",
      "watts",
      "volts",
    ];
    const preview = await submit(`
      const presets = [${kinds.map((kind) => `ctx.units.${kind}`).join(", ")}];
      if (!Object.isFrozen(ctx.units) || !presets.every((unit) => Object.isFrozen(unit))) {
        throw new Error("Unit presets must be frozen");
      }
      return ctx.table({
        columns: [
          ...presets.map((unit) => ({ key: unit.kind, label: unit.kind, unit })),
          { key: "suffix", label: "Suffix", unit: ctx.units.custom({ suffix: " req/s " }) },
          { key: "base", label: "Base", unit: ctx.units.custom({ base: 1000, units: ["g", "kg"] }) },
          { key: "steps", label: "Steps", unit: ctx.units.custom({ steps: [[1, "request"], [1000, "thousand requests"]] }) },
          { key: "active", label: "Active" },
        ],
        rows: [{ ${kinds.map((kind, index) => `${kind}: ${index === 0 ? "null" : "42"}`).join(", ")}, suffix: 3, base: 400, steps: 500, active: true }],
      });`);
    assert.equal(preview.status, 200, await preview.clone().text());
    assert.partialDeepStrictEqual((await preview.json()).changes, [
      {
        path,
        after: {
          outcome: {
            status: "available",
            block: {
              columns: [
                ...kinds.map((kind) => ({ key: kind, unit: { kind } })),
                { key: "suffix", unit: { kind: "custom", suffix: "req/s" } },
                {
                  key: "base",
                  unit: { kind: "custom", base: 1000, units: ["g", "kg"] },
                },
                {
                  key: "steps",
                  unit: {
                    kind: "custom",
                    steps: [
                      [1, "request"],
                      [1000, "thousand requests"],
                    ],
                  },
                },
                { key: "active" },
              ],
              rows: [{ bytes: null, watts: 42, suffix: 3, active: true }],
            },
          },
        },
      },
    ]);
    const wrongType = await submit(
      `return ctx.table({ columns: [{ key: "reading", label: "Reading", unit: ctx.units.volts }], rows: [{ reading: "unknown" }] });`,
    );
    assert.equal(wrongType.status, 422);
    assert.partialDeepStrictEqual(await wrongType.json(), {
      code: "typecheck_failed",
      diagnostics: [{ path }],
    });
    for (const rows of [
      '[{ reading: "unknown" }]',
      "[{ reading: false }]",
      '[{ reading: null }, { reading: 4 }, { reading: "unknown" }]',
    ]) {
      const invalid = await submit(
        `return ctx.insufficient({ columns: [{ key: "reading", label: "Reading", unit: ctx.units.volts }], rows: ${rows} });`,
      );
      assert.equal(invalid.status, 422);
      assert.partialDeepStrictEqual(await invalid.json(), {
        code: "typecheck_failed",
        diagnostics: [{ path }],
      });
    }
    for (const [method, rows, status, payload] of [
      ["table", [], "available", "block"],
      ["insufficient", [], "insufficient", "partial"],
      ["insufficient", undefined, "insufficient", "partial"],
      ["insufficient", [{ reading: null }], "insufficient", "partial"],
    ] as const) {
      const empty = await submit(
        `return ctx.${method}({ columns: [{ key: "reading", label: "Reading", unit: ctx.units.volts }]${rows === undefined ? "" : `, rows: ${JSON.stringify(rows)}`} });`,
      );
      assert.equal(empty.status, 200, await empty.clone().text());
      assert.partialDeepStrictEqual((await empty.json()).changes, [
        {
          path,
          after: {
            outcome: {
              status,
              [payload]: {
                columns: [
                  { key: "reading", label: "Reading", unit: { kind: "volts" } },
                ],
                ...(rows === undefined ? {} : { rows }),
              },
            },
          },
        },
      ]);
    }
    for (const [unit, value, diagnostic] of [
      ['ctx.units.custom({ suffix: "  ".trim() })', "0", /suffix.*non-blank/u],
      [
        "ctx.units.volts",
        '"unknown" as never',
        /cell.*reading.*finite number/iu,
      ],
      ["ctx.units.watts", "Infinity", /cell.*reading.*finite number/iu],
    ] as const) {
      const invalid = await submit(
        `return ctx.table({ columns: [{ key: "reading", label: "Reading", unit: ${unit} }], rows: [{ reading: ${value} }] });`,
      );
      assert.equal(invalid.status, 422);
      const problem = await invalid.json();
      assert.equal(problem.code, "preview_failed");
      assert.match(problem.diagnostics[0].message, diagnostic);
    }
  });
});

void it("keeps the activated lens identity and text across observation times", async () => {
  const january2 = Date.UTC(2025, 0, 2);
  const january3 = Date.UTC(2025, 0, 3);
  await (
    await createTestWorld({ now: january3 })
  ).run(async (world) => {
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const lensId = "day-reading";
    const path = `lenses/${lensId}.ts`;
    const published = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        [path]: `import type { LensDefinition } from "@enoki/sdk";
const day = new Date().getUTCDate();
export default {
  scope: day === 2 ? "node" : "global",
  kind: day === 2 ? "meter" : "stat",
  id: "id-" + day,
  title: "Reading " + day,
  description: "Published " + day,
  project(ctx) { return ctx.stat({ value: new Date(ctx.at).getUTCDate() }); },
} satisfies LensDefinition;`,
      },
    });
    assert.equal(published.status, 200, await published.clone().text());
    const meta = { scope: "global", kind: "stat", title: "Reading 3" };
    const blockId = JSON.stringify([path, null, "id-3"]);
    const definition = lensDefinitionResponseSchema.parse(
      await (await request(`/api/lenses/${lensId}`)).json(),
    );
    assert.partialDeepStrictEqual(definition, {
      ...meta,
      id: "id-3",
      description: "Published 3",
    });
    for (const [at, value] of [
      [january2, 2],
      [january3, 3],
    ] as const) {
      const result = lensResultResponseSchema.parse(
        await (await request(`/api/lenses/${lensId}/result?at=${at}`)).json(),
      );
      assert.partialDeepStrictEqual(result, {
        at,
        item: {
          ...meta,
          blockId,
          status: "available",
          block: { blockId, title: meta.title, kind: meta.kind, value },
        },
      });
    }
  });
});

void it("rejects blank unit suffixes and stat values known before observing any nodes", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const path = "lenses/known-readings.ts";
    const preview = (project: string) =>
      request("/api/workspace/push", "POST", {
        state,
        files: {
          ...files,
          [path]: `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global", kind: "stat", title: "Reading",
  project(ctx) { ${project} }
} satisfies LensDefinition;`,
        },
        dryRun: true,
      });
    for (const [input, projection, diagnostic] of [
      [
        'const custom = { suffix: " " };',
        "ctx.stat({ value: 10, unit: ctx.units.custom(custom) })",
        /suffix.*non-blank/u,
      ],
      ['const data = { value: "" };', "ctx.stat(data)", /value.*non-blank/u],
      [
        'const value: string = " "; const data = { value };',
        "ctx.insufficient(data)",
        /value.*non-blank/u,
      ],
      [
        'const data = { value: "" }; const length = data.value.length;',
        "length ? ctx.notApplicable() : ctx.stat(data)",
        /value.*non-blank/u,
      ],
      [
        'const custom = { suffix: " " }; const length = custom["suffix"].length;',
        "length ? ctx.stat({ value: 10, unit: ctx.units.custom(custom) }) : ctx.notApplicable()",
        /suffix.*non-blank/u,
      ],
      [
        'const data = { value: "" };',
        "ctx.at ? ctx.stat(data) : ctx.insufficient(data)",
        /value.*non-blank/u,
      ],
    ] as const) {
      const rejected = await preview(
        `${input} if (!ctx.nodes().length) return ctx.notApplicable(); return ${projection};`,
      );
      assert.equal(rejected.status, 422, input);
      const problem = await rejected.json();
      assert.equal(problem.code, "typecheck_failed");
      assert.equal(problem.diagnostics[0].path, path);
      assert.match(problem.diagnostics[0].message, diagnostic);
    }
    for (const project of [
      'const spec = { suffix: " " }; spec.suffix = "V"; return ctx.stat({ value: 1, unit: ctx.units.custom(spec) });',
      'const spec = { value: "" }; const alias = spec; alias.value = "Observed"; return ctx.stat(spec);',
      'const spec = { value: "" }; [spec.value] = ["Observed"]; return ctx.stat(spec);',
      'const spec = { value: "" }; const update = (input: { value: string }) => { input.value = "Observed"; }; update(spec); return ctx.stat(spec);',
      'const makeValue = (): string => "Observed"; const spec = { value: makeValue() }; return ctx.stat(spec);',
    ]) {
      const accepted = await preview(project);
      assert.equal(accepted.status, 200, await accepted.clone().text());
    }
    const dynamic = await preview(
      "const data = { value: String() }; return ctx.stat(data);",
    );
    assert.equal(dynamic.status, 422);
    const problem = await dynamic.json();
    assert.equal(problem.code, "preview_failed");
    assert.match(problem.diagnostics[0].message, /non-blank/u);
  });
});

void it("projects scalar lens values and records evidence for timestamp attributes", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const [sample] = readScenarioSamples("bypass-gateway", {
      observerId: "split",
      collectorId: "builtin:network",
    });
    assert.ok(sample);
    await archivedObserver(world)({
      ...sample,
      output: {
        ...sample.output,
        attributes: {
          ...sample.output.attributes,
          "billing.expires_at": "2025-01-02T24:00:00Z",
          "billing.calendar_date": "2025-01-02",
          "billing.recorded_at": "2025-01-02T10:15:00+02:00",
          "billing.started_at": 0,
          "billing.invalid_date": "2025-02-30",
          "billing.invalid_time": "2025-01-02T24:01:00Z",
        },
      },
    });
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const source = (
      project: string,
    ) => `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node", kind: "stat", title: "Observation time",
  project(ctx) { ${project} }
} satisfies LensDefinition;`;
    const path = "lenses/observed-date.ts";
    const push = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        [path]: source(`
          const date = ctx.self.timestamp("billing.recorded_at");
          if (date === undefined) return ctx.insufficient();
          return ctx.stat({ value: date, unit: ctx.units.timestamp });`),
        "lenses/calendar-date.ts": source(`
          const date = ctx.self.timestamp("billing.calendar_date");
          if (date === undefined) return ctx.insufficient();
          return ctx.stat({ value: date, unit: ctx.units.timestamp });`),
        "lenses/started-date.ts": source(`
          const date = ctx.self.timestamp("billing.started_at");
          if (date === undefined) return ctx.insufficient();
          return ctx.insufficient({ value: date, unit: ctx.units.countdown });`),
        "lenses/date-missing.ts": source(`
          return ctx.stat({ value: ["billing.invalid_date", "billing.invalid_time", "billing.missing_at"].every((key) => ctx.self.timestamp(key) === undefined) });`),
      },
      allowUnobserved: true,
    });
    assert.equal(push.status, 200, await push.clone().text());
    const lensResult = async (id: string, at: number) =>
      lensResultResponseSchema.parse(
        await (
          await request(`/api/lenses/${id}/result?node=split&at=${at}`)
        ).json(),
      );
    for (const [at, stale] of [
      [sample.observedAt, false],
      [sample.observedAt + 301_000, true],
    ] as const) {
      if (stale) world.clock.advance(301_000);
      for (const [id, key, value, kind] of [
        ["billing-expiry", "billing.expires_at", 1735862400000, "countdown"],
        ["calendar-date", "billing.calendar_date", 1735776000000, "timestamp"],
        ["observed-date", "billing.recorded_at", 1735805700000, "timestamp"],
      ] as const) {
        assert.partialDeepStrictEqual(await lensResult(id, at), {
          at,
          item: {
            status: "available",
            block: { value, unit: { kind }, stale },
            inputs: [
              {
                kind: "attr",
                key,
                stale,
                provenance: {
                  observerId: "split",
                  collectorId: "builtin:network",
                  observedAt: sample.observedAt,
                },
              },
            ],
          },
        });
      }
    }
    assert.partialDeepStrictEqual(
      await lensResult("started-date", sample.observedAt),
      {
        item: {
          status: "insufficient",
          partial: { value: 0, unit: { kind: "countdown" } },
        },
      },
    );
    assert.partialDeepStrictEqual(
      await lensResult("date-missing", sample.observedAt),
      {
        item: {
          status: "available",
          block: { value: true },
          inputs: [
            { key: "billing.invalid_date" },
            { key: "billing.invalid_time" },
          ],
        },
      },
    );

    const pulled = await (await request("/api/workspace/pull")).json();
    for (const [project, code, diagnostic] of [
      [
        "return ctx.stat({ value: true, unit: ctx.units.volts });",
        "typecheck_failed",
        /unit/u,
      ],
      [
        'return ctx.insufficient({ value: "Unavailable", unit: ctx.units.volts });',
        "typecheck_failed",
        /unit|volts/u,
      ],
      [
        'return ctx.stat({ value: 1, unit: "V" });',
        "typecheck_failed",
        /UnitFormat/u,
      ],
      ['return ctx.stat({ value: "" });', "typecheck_failed", /value|string/u],
      [
        "return ctx.stat({ value: true, unit: ctx.units.volts } as never);",
        "preview_failed",
        /unit.*numeric/u,
      ],
      [
        'return ctx.insufficient({ value: "Unavailable", unit: ctx.units.volts } as never);',
        "preview_failed",
        /unit.*numeric/u,
      ],
      [
        'return ctx.stat({ value: 1, unit: "V" } as never);',
        "preview_failed",
        /UnitFormat/u,
      ],
      ["return ctx.stat({ value: String() });", "preview_failed", /non-blank/u],
    ] as const) {
      const invalid = await request("/api/workspace/push", "POST", {
        state: pulled.state,
        files: { ...pulled.files, [path]: source(project) },
        dryRun: true,
        allowUnobserved: true,
      });
      assert.equal(invalid.status, 422, project);
      const problem = await invalid.json();
      assert.equal(problem.code, code, JSON.stringify(problem));
      assert.match(problem.diagnostics[0].message, diagnostic);
    }
  });
});

void it("projects numeric series capacities and unitless comparisons while preserving raw metric units", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const [sample] = readScenarioSamples("bypass-gateway", {
      observerId: "split",
      collectorId: "builtin:network",
    });
    assert.ok(sample);
    await archivedObserver(world)({
      ...sample,
      output: {
        ...sample.output,
        metrics: [
          {
            key: "test.latency_seconds",
            kind: "gauge",
            unit: "s",
            value: 1.25,
          },
          { key: "test.count", kind: "gauge", unit: "count", value: 2 },
        ],
      },
    });
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const series = (
      capacity: string,
    ) => `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global", kind: "series", title: "Readings",
  project(ctx) {
    const node = ctx.nodes()[0];
    if (!node) return ctx.insufficient();
    return ctx.series({ capacity: ${capacity}, lines: [{ label: "Count", node: node.id, metricKey: "test.count" }] });
  }
} satisfies LensDefinition;`;
    const path = "lenses/unitless-series.ts";
    const comparisonPath = "lenses/unitless-comparison.ts";
    const preview = await request("/api/workspace/push", "POST", {
      state,
      dryRun: true,
      files: {
        ...files,
        [path]: series("10"),
        [comparisonPath]: `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global", kind: "comparison", title: "Readings",
  project(ctx) { return ctx.comparison({ items: [{ label: "Count", value: 2 }] }); }
} satisfies LensDefinition;`,
      },
    });
    assert.equal(preview.status, 200, await preview.clone().text());
    const { changes } = await preview.json();
    const seriesBlock = changes.find(
      (change: { path: string }) => change.path === path,
    ).after.outcome.block;
    const comparisonBlock = changes.find(
      (change: { path: string }) => change.path === comparisonPath,
    ).after.outcome.block;
    assert.equal(seriesBlock.capacity, 10);
    assert.equal(Object.hasOwn(seriesBlock, "unit"), false);
    assert.equal(Object.hasOwn(comparisonBlock, "unit"), false);
    for (const capacity of ["-1", "Infinity"]) {
      const invalid = await request("/api/workspace/push", "POST", {
        state,
        dryRun: true,
        files: { ...files, [path]: series(capacity) },
      });
      assert.equal(invalid.status, 422);
      assert.partialDeepStrictEqual(await invalid.json(), {
        code: "preview_failed",
        diagnostics: [
          {
            path,
            message: "Series capacity must be a finite non-negative number.",
          },
        ],
      });
    }

    const latency = await (
      await request("/api/nodes/split/metrics/test.latency_seconds?view=chart")
    ).json();
    assert.equal(latency.unit, "s");
    assert.deepEqual(latency.series.unit, { kind: "duration" });
    assert.ok(
      latency.series.lines[0].points.some(
        (point: unknown[]) => point[1] === 1250,
      ),
    );
    const count = await (
      await request("/api/nodes/split/metrics/test.count?view=chart")
    ).json();
    assert.equal(count.unit, "count");
    assert.equal(Object.hasOwn(count.series, "unit"), false);
    assert.ok(
      count.series.lines[0].points.some((point: unknown[]) => point[1] === 2),
    );
  });
});

void it("rejects invalid block specifications during workspace typecheck and preview", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const path = "lenses/invalid-block.ts";
    const submit = (kind: string, project: string) =>
      request("/api/workspace/push", "POST", {
        state,
        files: {
          ...files,
          [path]: `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "global", kind: "${kind}", id: "reading", title: "Reading",
  project(ctx) { ${project} }
} satisfies LensDefinition;`,
        },
      });

    for (const [kind, method, spec, diagnostic] of [
      ["stat", "stat", '{ value: 1, id: "reading" }', /\bid\b/u],
      ["stat", "stat", '{ value: 1, subtitle: "Reading" }', /subtitle/u],
      [
        "meter",
        "meter",
        '{ current: 1, max: 2, detail: "Reading" }',
        /detail/u,
      ],
      [
        "meter",
        "meter",
        '{ current: 1, max: 2, unit: "%" }',
        /unit|UnitFormat/u,
      ],
      [
        "meter",
        "meter",
        '{ current: 1, max: 2, unit: { base: 1000, units: ["W", "kW"] } }',
        /unit|UnitFormat/u,
      ],
      [
        "table",
        "table",
        '{ columns: [{ key: "reading", label: "Reading", align: "right" }], rows: [{ reading: 1 }] }',
        /align/u,
      ],
      [
        "series",
        "series",
        '{ capacity: { value: 2, label: "Limit" }, lines: [{ label: "Reading", node: ctx.self.id, metricKey: "test.count" }] }',
        /capacity|number/u,
      ],
      [
        "comparison",
        "comparison",
        '{ title: "Reading", items: [{ label: "Count", value: 1 }] }',
        /title/u,
      ],
      [
        "comparison",
        "comparison",
        '{ unit: "", items: [{ label: "Count", value: 1 }] }',
        /unit|UnitFormat/u,
      ],
      ["stat", "insufficient", '{ value: 1, title: "Reading" }', /title/u],
      ["meter", "insufficient", '{ max: 2, unit: "" }', /unit|UnitFormat/u],
    ] as const) {
      for (const [assertion, code] of [
        ["", "typecheck_failed"],
        [" as never", "preview_failed"],
      ] as const) {
        const invalid = await submit(
          kind,
          `return ctx.${method}(${spec}${assertion});`,
        );
        assert.equal(invalid.status, 422, spec);
        const problem = await invalid.json();
        assert.equal(problem.code, code, JSON.stringify(problem));
        assert.equal(problem.diagnostics[0].path, path);
        assert.match(problem.diagnostics[0].message, diagnostic);
      }
    }

    for (const [project, code, diagnostic] of [
      [
        'return ctx.stat({ value: 1, unit: ctx.units.custom({ suffix: "" }) });',
        "typecheck_failed",
        /suffix.*non-blank/u,
      ],
      [
        'return ctx.stat({ value: 1, unit: { kind: "custom", suffix: " " } });',
        "typecheck_failed",
        /suffix.*non-blank/u,
      ],
      [
        'const suffix = " "; return ctx.stat({ value: 1, unit: ctx.units.custom({ suffix }) });',
        "typecheck_failed",
        /suffix.*non-blank/u,
      ],
      [
        'const spec: { suffix: " " } = { suffix: " " }; return ctx.stat({ value: 1, unit: ctx.units.custom(spec) });',
        "typecheck_failed",
        /suffix.*non-blank/u,
      ],
      [
        'return ctx.stat({ value: 1, unit: ctx.units.custom({ suffix: "".trim() }) });',
        "preview_failed",
        /suffix.*non-blank/u,
      ],
      [
        'return ctx.stat({ value: ctx.self.untilDays("test.time") ?? 0 });',
        "typecheck_failed",
        /untilDays/u,
      ],
      [
        'return ctx.stat({ value: ctx.self["untilDays" as "timestamp"]("test.time") ?? 0 });',
        "preview_failed",
        /untilDays|not a function/u,
      ],
      [
        'const partial = Object.defineProperty({ value: 1 }, "id", { value: "reading" }); return ctx.insufficient(partial);',
        "preview_failed",
        /\bid\b/u,
      ],
    ] as const) {
      const invalid = await submit("stat", project);
      assert.equal(invalid.status, 422, project);
      const problem = await invalid.json();
      assert.equal(problem.code, code, JSON.stringify(problem));
      assert.equal(problem.diagnostics[0].path, path);
      assert.match(problem.diagnostics[0].message, diagnostic);
    }
    assert.partialDeepStrictEqual(
      await (await request("/api/workspace/pull")).json(),
      {
        state,
        files,
      },
    );
  });
});

void it("rejects extra lens input properties in variables before any node projects them", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const path = "lenses/exact-input.ts";
    for (const [kind, project, property] of [
      [
        "stat",
        'const spec: { value: number; annotation: string } = { value: 1, annotation: "Reading" }; return ctx.stat(spec);',
        "annotation",
      ],
      [
        "stat",
        'const argumentsForStat = [{ value: 1, annotation: "Reading" }] as const; return ctx.stat(...argumentsForStat);',
        "annotation",
      ],
      [
        "meter",
        'const extras = { caption: "Reading" }; return ctx.meter({ current: 1, max: 2, ...extras });',
        "caption",
      ],
      [
        "table",
        'const column = { key: "v" as const, label: "V", layout: "right" }; return ctx.table({ columns: [column], rows: [{ v: 3 }] });',
        "layout",
      ],
      [
        "series",
        'const lines = [{ label: "Reading", node: ctx.self.id, metricKey: "test.count", decoration: true }]; return ctx.series({ lines });',
        "decoration",
      ],
      [
        "comparison",
        'const items = [{ label: "Reading", value: 1, notes: "sample" }]; return ctx.comparison({ items });',
        "notes",
      ],
      [
        "stat",
        'const partial = { value: 1, caption: "Reading" }; return ctx.insufficient(partial);',
        "caption",
      ],
      [
        "stat",
        'const unit = { suffix: "rpm", decoration: true }; return ctx.stat({ value: 1, unit: ctx.units.custom(unit) });',
        "decoration",
      ],
    ] as const) {
      const invalid = await request("/api/workspace/push", "POST", {
        state,
        files: {
          ...files,
          [path]: `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node", kind: "${kind}", title: "Reading",
  project(ctx) { ${project} }
} satisfies LensDefinition;`,
        },
        allowUnobserved: true,
      });
      assert.equal(invalid.status, 422, await invalid.clone().text());
      const problem = await invalid.json();
      assert.equal(problem.code, "typecheck_failed");
      assert.equal(problem.diagnostics[0].path, path);
      assert.ok(
        problem.diagnostics[0].message.includes(property),
        JSON.stringify(problem),
      );
    }
    assert.partialDeepStrictEqual(
      await (await request("/api/workspace/pull")).json(),
      { state, files },
    );
  });
});

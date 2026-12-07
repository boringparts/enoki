import assert from "node:assert/strict";
import { it } from "node:test";

import type { CenterLogEvent } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import {
  diagnosticsSnapshotSchema,
  lensResultsCollectionSchema,
  workspacePushResultSchema,
} from "@enoki/core";
import { readScenarioSamples } from "@enoki/test-scenarios";

import { archivedObserver, centerRequest } from "./center.ts";

void it("returns the admin diagnostics snapshot and records measured rule, ingest, and read work", async () => {
  const logs: CenterLogEvent[] = [];
  await (
    await createTestWorld({ log: (event) => logs.push(event) })
  ).run(async (world) => {
    const anonymous = await fetch(new URL("/api/diagnostics", world.url));
    assert.equal(anonymous.status, 401);
    assert.deepEqual(await anonymous.json(), { code: "unauthorized" });

    const request = centerRequest(world);
    assert.equal((await request("/api/diagnostics")).status, 200);
    const empty = diagnosticsSnapshotSchema.parse(
      await (await request("/api/diagnostics")).json(),
    );
    assert.deepEqual(empty.entries, []);

    const [sample] = readScenarioSamples("bypass-gateway", {
      observerId: "split",
      collectorId: "builtin:system",
    });
    assert.ok(sample);
    await archivedObserver(world)(sample);

    const { nodes } = await (await request("/api/nodes")).json();
    const node = nodes.find(
      ({ title }: { title: string }) => title === "Bypass client",
    );
    assert.ok(node);

    const pulled = await (await request("/api/workspace/pull")).json();
    const checkPath = "checks/diag-check.ts";
    const lensPath = "lenses/diag-lens.ts";
    const seriesPath = "lenses/diag-series.ts";
    const files = {
      ...pulled.files,
      [checkPath]: `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Diag check", source: "Bypass client", ttlSeconds: 90,
  evaluate(ctx) {
    const uptime = ctx.self.metric("sys.uptime_seconds");
    return uptime !== undefined && uptime >= 0 ? ctx.up() : ctx.down("missing");
  }
} satisfies CheckDefinition;`,
      [lensPath]: `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node", kind: "stat", id: "diag-lens", title: "Diag lens",
  project(ctx) {
    const uptime = ctx.self.metric("sys.uptime_seconds");
    return uptime === undefined ? ctx.insufficient() : ctx.stat({ value: uptime });
  }
} satisfies LensDefinition;`,
      [seriesPath]: `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node", kind: "series", id: "diag-series", title: "Diag series",
  project(ctx) {
    return ctx.series({
      bucketSeconds: 3600,
      lines: [{ label: "Uptime", node: ctx.self.id, metricKey: "sys.uptime_seconds" }],
    });
  }
} satisfies LensDefinition;`,
    };
    const preview = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files,
      dryRun: true,
    });
    assert.equal(preview.status, 200, await preview.clone().text());
    const previewChanges = workspacePushResultSchema.parse(
      await preview.json(),
    ).changes;
    for (const change of previewChanges) {
      assert.ok(change.measurement.steps > 0, change.path);
      assert.ok(change.measurement.durationMs >= 0, change.path);
    }

    const pushed = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files,
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());

    const lensResults = lensResultsCollectionSchema.parse(
      await (
        await request(`/api/lens-results?scope=node&node=${node.nodeId}`)
      ).json(),
    );
    assert.ok(lensResults.items.some(({ lensId }) => lensId === "diag-lens"));

    const snapshot = diagnosticsSnapshotSchema.parse(
      await (await request("/api/diagnostics")).json(),
    );
    const check = snapshot.entries.find(
      (entry) => entry.category === "rule" && entry.ruleId === checkPath,
    );
    assert.ok(check);
    assert.equal(check.ruleKind, "check");
    assert.ok(check.stats.calls > 0);
    assert.ok(check.stats.steps.total > 0);
    assert.ok(check.stats.dbReads > 0);
    assert.ok(check.stats.durationMs.max >= check.stats.durationMs.p95);
    assert.ok(check.stats.durationMs.max >= check.stats.durationMs.last);

    const lens = snapshot.entries.find(
      (entry) => entry.category === "rule" && entry.ruleId === lensPath,
    );
    assert.ok(lens);
    assert.equal(lens.ruleKind, "lens");
    assert.ok(lens.stats.calls > 0);
    assert.ok(lens.stats.steps.total > 0);
    assert.ok(lens.stats.dbReads > 0);

    const seriesLens = snapshot.entries.find(
      (entry) => entry.category === "rule" && entry.ruleId === seriesPath,
    );
    assert.ok(seriesLens);
    assert.equal(seriesLens.stats.dbReads, seriesLens.stats.calls * 2);

    const ingest = snapshot.entries.find(
      (entry) => entry.category === "ingest",
    );
    assert.ok(ingest);
    assert.ok(ingest.stats.calls > 0);
    assert.ok((ingest.counters.accepted ?? 0) > 0);

    for (let index = 1; index < snapshot.entries.length; index++) {
      assert.ok(
        snapshot.entries[index - 1]!.stats.durationMs.max >=
          snapshot.entries[index]!.stats.durationMs.max,
        "entries are sorted by maximum cost",
      );
    }

    const checkLog = logs.find(
      (event) =>
        event.event === "check_evaluation" && event.ruleId === checkPath,
    );
    assert.ok(checkLog && checkLog.event === "check_evaluation");
    assert.equal(checkLog.ruleKind, "check");
    assert.ok(checkLog.nodeId !== null);
    assert.ok(checkLog.steps > 0);
    assert.ok(checkLog.dbReads > 0);

    const lensLog = logs.find(
      (event) => event.event === "lens_evaluation" && event.ruleId === lensPath,
    );
    assert.ok(lensLog && lensLog.event === "lens_evaluation");
    assert.equal(lensLog.ruleKind, "lens");
    assert.ok(lensLog.nodeId !== null);
    assert.ok(lensLog.steps > 0);
  });
});

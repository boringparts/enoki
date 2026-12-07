import assert from "node:assert/strict";
import { it } from "node:test";

import { createTelemetrySink } from "../src/telemetry.ts";

void it("keeps bounded samples and ranks entries by measured cost", () => {
  const sink = createTelemetrySink();
  for (let index = 1; index <= 100; index++)
    sink.record({
      category: "rule",
      key: "check:hot",
      ruleKind: "check",
      ruleId: "checks/hot.ts",
      durationMs: index,
      steps: index * 10,
      dbReads: 1,
    });
  sink.record({
    category: "ingest",
    key: "ingest",
    durationMs: 50,
  });
  sink.increment({ category: "snapshot", key: "snapshot-cache" }, "hits", 3);
  sink.increment({ category: "snapshot", key: "snapshot-cache" }, "misses");
  sink.watermark(
    { category: "catchup", key: "catchup" },
    { depth: 12, bytes: 4_096, oldestAt: 1_000 },
  );

  const snapshot = sink.snapshot(7_000);
  assert.equal(snapshot.generatedAt, 7_000);
  assert.ok(snapshot.entries.length >= 3);
  assert.equal(snapshot.entries[0]?.key, "check:hot");
  assert.equal(snapshot.entries[0]?.stats.calls, 100);
  assert.equal(snapshot.entries[0]?.stats.durationMs.max, 100);
  assert.equal(snapshot.entries[0]?.stats.durationMs.last, 100);
  assert.equal(snapshot.entries[0]?.stats.durationMs.p95, 95);
  assert.equal(snapshot.entries[0]?.stats.steps.total, 50_500);
  assert.equal(snapshot.entries[0]?.stats.dbReads, 100);

  const snapshotCache = snapshot.entries.find(
    (entry) => entry.category === "snapshot",
  );
  assert.equal(snapshotCache?.counters.hits, 3);
  assert.equal(snapshotCache?.counters.misses, 1);
  const catchup = snapshot.entries.find(
    (entry) => entry.category === "catchup",
  );
  assert.deepEqual(catchup?.gauges, {
    depth: 12,
    bytes: 4_096,
    oldestAt: 1_000,
  });

  for (let index = 0; index < 300; index++)
    sink.record({
      category: "rule",
      key: `check:rule-${index}`,
      ruleKind: "check",
      ruleId: `checks/rule-${index}.ts`,
      durationMs: 1,
    });
  assert.ok(sink.snapshot(8_000).entries.length <= 256);
  assert.ok(
    sink
      .snapshot(8_000)
      .entries.every(
        (entry, index, entries) =>
          index === 0 ||
          entries[index - 1]!.stats.durationMs.max >=
            entry.stats.durationMs.max,
      ),
  );
});

void it("ranks diagnostics lexicographically by max, p95, total, steps.max, calls, and key, while preserving rule scope metadata", () => {
  const sink = createTelemetrySink();
  for (let index = 0; index < 2_000; index++) {
    sink.record({
      category: "rule",
      key: "check:many-fast",
      ruleKind: "check",
      ruleId: "checks/many-fast.ts",
      durationMs: 1.0,
      steps: 10,
    });
  }
  sink.record({
    category: "rule",
    key: "check:one-slower",
    ruleKind: "check",
    ruleId: "checks/one-slower.ts",
    durationMs: 1.001,
    steps: 5,
  });
  sink.record({
    category: "rule",
    key: "lens:tie-low-steps",
    ruleKind: "lens",
    ruleId: "lenses/tie-low-steps.ts",
    durationMs: 0.5,
    steps: 20,
  });
  sink.record({
    category: "rule",
    key: "lens:tie-high-steps",
    ruleKind: "lens",
    ruleId: "lenses/tie-high-steps.ts",
    durationMs: 0.5,
    steps: 200,
  });
  // Subsequent gauge/increment without ruleKind/ruleId must preserve original rule metadata.
  sink.gauge({ category: "rule", key: "check:one-slower" }, "pending", 2);
  sink.increment({ category: "rule", key: "check:one-slower" }, "retries");

  const { entries } = sink.snapshot(9_000);
  assert.deepEqual(
    entries.map((entry) => entry.key),
    [
      "check:one-slower",
      "check:many-fast",
      "lens:tie-high-steps",
      "lens:tie-low-steps",
    ],
  );
  assert.equal(entries[0]?.ruleKind, "check");
  assert.equal(entries[0]?.ruleId, "checks/one-slower.ts");
  assert.deepEqual(entries[0]?.gauges, { pending: 2 });
  assert.deepEqual(entries[0]?.counters, { retries: 1 });
});

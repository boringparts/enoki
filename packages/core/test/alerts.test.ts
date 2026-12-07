import assert from "node:assert/strict";
import { it } from "node:test";

import {
  BUILTIN_ALERTS,
  BUILTIN_ALERTS_BY_ID,
  activeAlertsResponseSchema,
  alertDefinitionResponseSchema,
  alertHeaderSchema,
  alertIdFromKey,
  alertKeyFromId,
  alertPathSchema,
  alertPreviewSchema,
  alertRevisionResponseSchema,
  alertTransitionEventSchema,
  alertVerdictSchema,
  lensUnits,
  rulePathSchema,
  workspacePushResultSchema,
} from "@enoki/core";

void it("validates five-state AlertVerdict and rejects non-programmatic payloads", () => {
  assert.deepEqual(alertVerdictSchema.parse({ state: "not_applicable" }), {
    state: "not_applicable",
  });
  assert.deepEqual(alertVerdictSchema.parse({ state: "ok" }), { state: "ok" });
  assert.deepEqual(alertVerdictSchema.parse({ state: "unknown" }), {
    state: "unknown",
  });
  assert.deepEqual(
    alertVerdictSchema.parse({
      state: "warning",
      reading: { value: 87.5, unit: lensUnits.percent },
    }),
    {
      state: "warning",
      reading: { value: 87.5, unit: { kind: "percent" } },
    },
  );
  assert.deepEqual(
    alertVerdictSchema.parse({
      state: "critical",
      reading: { value: "offline" },
    }),
    {
      state: "critical",
      reading: { value: "offline" },
    },
  );

  for (const invalidVerdict of [
    { state: "up" },
    { state: "down" },
    { state: "ok", reading: { value: 1 } },
    { state: "not_applicable", reading: { value: 1 } },
    { state: "unknown", reading: { value: 1 } },
    { state: "critical", detail: "bad" },
    { state: "warning", reading: { value: " \n " } },
  ]) {
    assert.equal(
      alertVerdictSchema.safeParse(invalidVerdict).success,
      false,
      JSON.stringify(invalidVerdict),
    );
  }
});

void it("validates AlertHeader constraints, paths, builtin metadata, and push preview shapes", () => {
  assert.equal(alertPathSchema.safeParse("alerts/high-load.ts").success, true);
  assert.equal(rulePathSchema.safeParse("alerts/high-load.ts").success, true);
  assert.equal(
    alertPathSchema.safeParse("alerts/sub/high-load.ts").success,
    false,
  );
  assert.equal(alertPathSchema.safeParse("probes/p1.ts").success, false);

  assert.deepEqual(
    alertHeaderSchema.parse({
      scope: "node",
      title: "  High load  ",
      description: " 1m load > cores ",
      debounce: 2,
      ttlSeconds: 300,
    }),
    {
      scope: "node",
      title: "High load",
      description: "1m load > cores",
      debounce: 2,
      ttlSeconds: 300,
    },
  );
  assert.deepEqual(
    alertHeaderSchema.parse({
      scope: "global",
      title: "DNS VIP outage",
      subject: "forest",
    }),
    {
      scope: "global",
      title: "DNS VIP outage",
      subject: "forest",
    },
  );

  for (const invalidHeader of [
    { scope: "node", title: "Invalid", subject: "n1" },
    { scope: "node", title: "line1\nline2" },
    { scope: "node", title: "   " },
    { scope: "node", title: "Valid", description: "a\nb" },
    { scope: "node", title: "Valid", debounce: 0 },
    { scope: "node", title: "Valid", debounce: 1.5 },
    { scope: "global", title: "Valid", ttlSeconds: -1 },
  ]) {
    assert.equal(
      alertHeaderSchema.safeParse(invalidHeader).success,
      false,
      JSON.stringify(invalidHeader),
    );
  }

  assert.equal(BUILTIN_ALERTS.length, 4);
  for (const id of [
    "builtin:node-offline",
    "builtin:topology-conflict",
    "builtin:collector-error",
    "builtin:rule-failed",
  ]) {
    const meta = BUILTIN_ALERTS_BY_ID.get(id);
    assert.ok(meta, id);
    assert.equal(alertKeyFromId(id), id);
    assert.equal(alertIdFromKey(id), id);
    assert.equal(
      /alwaysOn|offline|步数熔断/u.test(meta.description),
      false,
      `Builtin description must avoid internal identifiers: ${meta.description}`,
    );
  }
  assert.equal(alertIdFromKey("alerts/cpu-hot.ts"), "cpu-hot");
  assert.equal(alertKeyFromId("cpu-hot"), "alerts/cpu-hot.ts");

  const activeResp = activeAlertsResponseSchema.parse({
    at: 2_000,
    alerts: [
      {
        alertKey: "builtin:node-offline",
        alertId: "builtin:node-offline",
        kind: "builtin",
        scope: "node",
        title: "节点失联",
        description: "desc",
        revisionId: 0,
        severity: "critical",
        subjectNodeId: "n00000001",
        subjectTitle: "nas",
        reading: { value: "offline" },
        activeSince: 1_500,
        lastEvaluatedAt: 2_000,
      },
    ],
  });
  assert.equal(activeResp.alerts.length, 1);

  assert.equal(
    alertDefinitionResponseSchema.safeParse({
      at: 2_000,
      alertKey: "builtin:node-offline",
      alertId: "builtin:node-offline",
      kind: "builtin",
      status: "builtin",
      scope: "node",
      title: "节点失联",
      description: "desc",
    }).success,
    true,
  );
  assert.equal(
    alertDefinitionResponseSchema.safeParse({
      at: 2_000,
      alertKey: "alerts/high-load.ts",
      alertId: "high-load",
      kind: "custom",
      status: "active",
      revisionId: 2,
      activatedAt: 1_000,
      header: { scope: "node", title: "High load" },
      source: "export default {}",
      revisions: [
        { revisionId: 2, activatedAt: 1_000, source: "export default {}" },
      ],
    }).success,
    true,
  );
  assert.equal(
    alertRevisionResponseSchema.safeParse({
      alertKey: "alerts/high-load.ts",
      alertId: "high-load",
      revisionId: 2,
      activatedAt: 1_000,
      header: { scope: "node", title: "High load" },
      source: "export default {}",
      previousRevisionId: 1,
      previousSource: "export default { /* old */ }",
    }).success,
    true,
  );
  assert.equal(
    alertTransitionEventSchema.safeParse({
      kind: "transitionEvent",
      eventId: "alert-transition-10",
      observedAt: 2_000,
      alertKey: "alerts/high-load.ts",
      alertId: "high-load",
      alertKind: "custom",
      scope: "node",
      title: "High load",
      subjectNodeId: "n00000001",
      previousRevisionId: 1,
      revisionId: 2,
      fromState: "ok",
      toState: "warning",
      cause: "both",
      reading: { value: 4.5 },
      activeSince: 2_000,
      suppressedReason: "maintenance window",
    }).success,
    true,
  );

  const preview = alertPreviewSchema.parse({
    scope: "node",
    nodes: [{ nodeId: "n1", title: "router", verdict: { state: "ok" } }],
  });
  assert.equal(
    workspacePushResultSchema.safeParse({
      state: { version: 1, hashes: {} },
      at: 2_000,
      changes: [
        {
          path: "alerts/high-load.ts",
          before: null,
          after: preview,
          measurement: { steps: 12, durationMs: 0.4 },
        },
      ],
      warnings: [],
      changedWarnings: false,
    }).success,
    true,
  );
});

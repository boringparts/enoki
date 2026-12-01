import assert from "node:assert/strict";
import test from "node:test";

import {
  projectNodeSurface,
  projectRetiredNode,
  unobservedAddressNode,
  withCheckIndicators,
  type CheckState,
  type NodeSurface,
} from "@enoki/core";

void test("node indicators and coverage follow independent precedence across connectivity and checks", () => {
  const endpoint = projectNodeSurface(
    unobservedAddressNode("node", {
      address: "192.0.2.1",
      scopeKey: "global",
    }),
  );
  const cases: [
    CheckState[],
    NodeSurface["coverageState"],
    NodeSurface["nodeIndicator"][],
  ][] = [
    [[], "unchecked", ["unchecked", "asleep", "unknown"]],
    [["up"], "verified", ["healthy", "asleep", "unknown"]],
    [["unknown"], "unknown", ["unknown", "asleep", "unknown"]],
    [["up", "unknown"], "unknown", ["unknown", "asleep", "unknown"]],
    ...(
      [
        ["degraded"],
        ["degraded", "unknown"],
        ["up", "degraded"],
        ["up", "degraded", "unknown"],
      ] satisfies CheckState[][]
    ).map((states): (typeof cases)[number] => [
      states,
      "violated",
      ["warning", "warning", "warning"],
    ]),
    ...(
      [
        ["down"],
        ["down", "up"],
        ["down", "unknown"],
        ["down", "degraded"],
        ["down", "up", "unknown"],
        ["down", "up", "degraded"],
        ["down", "degraded", "unknown"],
        ["down", "up", "degraded", "unknown"],
      ] satisfies CheckState[][]
    ).map((states): (typeof cases)[number] => [
      states,
      "violated",
      ["critical", "critical", "critical"],
    ]),
  ];
  for (const [states, coverage, indicators] of cases) {
    for (const [index, healthState] of (
      ["up", "asleep", "unknown"] as const
    ).entries()) {
      const checks = states.map((state, i) => ({
        checkId: String(i),
        revisionId: 1,
        sourceId: "node",
        name: "probe",
        verdict: { state, detail: state },
      }));
      for (const conflicted of [false, true]) {
        const addressConflicts = conflicted
          ? [
              {
                address: "192.0.2.1",
                scopeKey: "global",
                nodeIds: ["node", "peer"],
              },
            ]
          : [];
        const node = withCheckIndicators(
          { ...endpoint, healthState, addressConflicts },
          checks,
        );
        assert.equal(node.coverageState, coverage);
        assert.equal(
          node.nodeIndicator,
          conflicted ? "critical" : indicators[index],
        );
      }
    }
  }
});

void test("retirement preserves the observed snapshot and clears all current check responsibility", () => {
  const endpoint = projectNodeSurface(
    unobservedAddressNode("peer", { address: "192.0.2.3", scopeKey: "global" }),
  );
  const observed = withCheckIndicators(endpoint, [
    {
      checkId: "port",
      name: "Port",
      revisionId: 1,
      sourceId: "router",
      targetId: "peer",
      verdict: { state: "down", detail: "unreachable" },
    },
  ]);
  const archived = projectRetiredNode(observed, {
    nodeId: "peer",
    title: "Old peer",
    retiredAt: 30,
  });
  assert.equal(archived.lifecycle, "retired");
  assert.equal(archived.healthState, "unknown");
  assert.equal(archived.nodeIndicator, "unknown");
  assert.equal(archived.coverageState, "unchecked");
  assert.deepEqual(archived.checks, []);
  assert.deepEqual(archived.addresses, observed.addresses);
  assert.equal(observed.nodeIndicator, "critical");
});

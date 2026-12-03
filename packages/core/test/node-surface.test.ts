import assert from "node:assert/strict";
import test from "node:test";

import {
  aggregateNodeCheckState,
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
    NodeSurface["nodeCheckState"],
    NodeSurface["nodeIndicator"][],
  ][] = [
    [[], "unchecked", ["unchecked", "asleep", "unknown", "unchecked"]],
    [["up"], "up", ["healthy", "asleep", "unknown", "healthy"]],
    [["unknown"], "unknown", ["unknown", "asleep", "unknown", "unknown"]],
    [["up", "unknown"], "unknown", ["unknown", "asleep", "unknown", "unknown"]],
    ...(
      [
        ["degraded"],
        ["degraded", "unknown"],
        ["up", "degraded"],
        ["up", "degraded", "unknown"],
      ] satisfies CheckState[][]
    ).map((states): (typeof cases)[number] => [
      states,
      "degraded",
      ["warning", "warning", "warning", "warning"],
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
      "down",
      ["critical", "critical", "critical", "critical"],
    ]),
  ];
  for (const [states, coverage, indicators] of cases) {
    for (const [index, onlineState] of (
      ["up", "asleep", "offline", "unmanaged"] as const
    ).entries()) {
      const checks = states.map((state, i) => ({
        checkId: String(i),
        revisionId: 1,
        sourceId: "node",
        name: "probe",
        verdict: { state, detail: state },
      }));
      for (const conflicted of [false, true]) {
        const topologyConflicts = conflicted
          ? [
              {
                kind: "address" as const,
                address: "192.0.2.1",
                scopeKey: "global",
                nodeIds: ["node", "peer"],
              },
            ]
          : [];
        const node = withCheckIndicators(
          { ...endpoint, onlineState, topologyConflicts },
          checks,
        );
        assert.equal(node.nodeCheckState, coverage);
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
  assert.equal(archived.onlineState, "unmanaged");
  assert.equal(archived.nodeIndicator, "unchecked");
  assert.equal(archived.nodeCheckState, "unchecked");
  assert.deepEqual(archived.checks, []);
  assert.deepEqual(archived.addresses, observed.addresses);
  assert.equal(observed.nodeIndicator, "critical");
});

void test("aggregates failed and insufficient check outcomes as unknown", () => {
  assert.equal(aggregateNodeCheckState([]), "unchecked");
  assert.equal(aggregateNodeCheckState([{ status: "failed" }]), "unknown");
  assert.equal(
    aggregateNodeCheckState([
      { status: "evaluated", verdict: { state: "up", detail: "ok" } },
      { status: "failed" },
    ]),
    "unknown",
  );
  assert.equal(
    aggregateNodeCheckState([
      { status: "failed" },
      { status: "evaluated", verdict: { state: "degraded", detail: "slow" } },
    ]),
    "degraded",
  );
  assert.equal(
    aggregateNodeCheckState([
      { status: "failed" },
      { status: "evaluated", verdict: { state: "down", detail: "dead" } },
    ]),
    "down",
  );
  assert.equal(
    aggregateNodeCheckState([{ status: "insufficient" }]),
    "unknown",
  );
});

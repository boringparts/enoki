import assert from "node:assert/strict";
import test from "node:test";

import {
  aggregateNodeCheckState,
  createBrief,
  nodeDirectoryListSchema,
  nodeDirectoryWithStatusSchema,
  nodeIndicator,
  nodeSurfaceSchema,
  projectNodeDetail,
  projectNodeDirectory,
  projectNodeDirectoryWithStatus,
  projectNodeSurface,
  projectRetiredNode,
  projectTopologyGraph,
  projectTopologyGraphWithIncludes,
  projectTopologySurface,
  topologyGraphSchema,
  topologySurfaceSchema,
  topologyWithStatusAndCheckLinksSchema,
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
        status: "evaluated" as const,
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
      status: "evaluated",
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

void test("strict wire schemas accept explicit empty arrays and reject missing fields", () => {
  const endpoint = projectNodeSurface(
    unobservedAddressNode("peer", { address: "192.0.2.3", scopeKey: "global" }),
  );
  const parsedEndpoint = nodeSurfaceSchema.parse(endpoint);
  assert.deepEqual(parsedEndpoint.checks, []);
  assert.equal("blocks" in parsedEndpoint, false);
  assert.equal("series" in parsedEndpoint, false);
  assert.equal("fallbackMetrics" in parsedEndpoint, false);
  assert.equal("metricWindows" in parsedEndpoint, false);
  const { checks: _c, ...missingChecks } = endpoint;
  assert.equal(nodeSurfaceSchema.safeParse(missingChecks).success, false);

  const validTopology = {
    at: 100,
    nodes: [endpoint],
    links: [],
    checkLinks: [],
    lanScopes: [],
  };
  assert.deepEqual(topologySurfaceSchema.parse(validTopology).checkLinks, []);
  const { checkLinks: _cl, ...missingCheckLinks } = validTopology;
  assert.equal(
    topologySurfaceSchema.safeParse(missingCheckLinks).success,
    false,
  );
});

void test("directory, topology graph, retired detail, and brief projections enforce narrowed contracts", () => {
  const endpoint = withCheckIndicators(
    {
      ...projectNodeSurface(
        unobservedAddressNode("peer", {
          address: "192.0.2.3",
          scopeKey: "global",
        }),
      ),
      onlineState: "up",
    },
    [
      {
        checkId: "probe",
        revisionId: 1,
        sourceId: "peer",
        name: "Probe",
        status: "failed",
        errorCode: "check_evaluation_failed",
        error: "boom",
      },
    ],
  );
  assert.equal(
    nodeIndicator(endpoint.onlineState, [], endpoint.nodeCheckState),
    "unknown",
  );

  const surface = {
    ...projectTopologySurface({
      at: 200,
      nodes: [],
      links: [],
      lanScopes: [{ scopeKey: "lan:0", cidrs: ["192.168.1.0/24"] }],
    }),
    nodes: [endpoint],
  };
  const directory = nodeDirectoryListSchema.parse(
    projectNodeDirectory(surface),
  );
  assert.equal("onlineState" in directory.nodes[0]!, false);
  const directoryWithStatus = nodeDirectoryWithStatusSchema.parse(
    projectNodeDirectoryWithStatus(surface),
  );
  assert.equal(directoryWithStatus.nodes[0]!.nodeIndicator, "unknown");

  const graph = topologyGraphSchema.parse(projectTopologyGraph(surface));
  assert.equal("checkLinks" in graph, false);
  const fullGraph = topologyWithStatusAndCheckLinksSchema.parse(
    projectTopologyGraphWithIncludes(surface, {
      status: true,
      checkLinks: true,
    }),
  );
  assert.deepEqual(fullGraph.checkLinks, []);

  const retired = projectRetiredNode(endpoint, {
    nodeId: "peer",
    title: "Old peer",
    retiredAt: 150,
    snapshotAt: 140,
  });
  const detail = projectNodeDetail(retired, 200, [], [], []);
  assert.equal(detail.at, 200);
  assert.equal(detail.retiredAt, 150);
  assert.equal(detail.snapshotAt, 140);
  assert.equal("metricWindows" in detail, false);

  const brief = createBrief(
    surface,
    [
      {
        caseId: "case-1",
        title: "Outage",
        verdict: "Investigating",
        verdictScope: "current",
        nodeIds: ["peer"],
        createdAt: 100,
        updatedAt: 120,
      },
    ],
    false,
  );
  assert.equal(brief.guardrailScope, "current");
  assert.equal(brief.verdictScope, "current");
  assert.equal(brief.cases[0]!.verdictScope, "current");
  assert.equal(brief.nodes[0]!.checks[0]!.status, "failed");
});

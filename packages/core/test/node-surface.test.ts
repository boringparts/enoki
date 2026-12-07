import assert from "node:assert/strict";
import test from "node:test";

import {
  createBrief,
  deriveNodeIndicator,
  highestAlertSeverity,
  nodeDirectoryListSchema,
  nodeDirectoryWithStatusSchema,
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
  topologyWithStatusSchema,
  unobservedAddressNode,
  withAlertIndicators,
  type ActiveAlert,
  type NodeSurface,
} from "@enoki/core";

function makeActiveAlert(
  severity: "warning" | "critical",
  subjectNodeId = "node",
): ActiveAlert {
  return {
    alertKey:
      severity === "critical" ? "builtin:node-offline" : "alerts/warn.ts",
    alertId: severity === "critical" ? "builtin:node-offline" : "warn",
    kind: severity === "critical" ? "builtin" : "custom",
    scope: "node",
    title: severity === "critical" ? "节点失联" : "Warn",
    revisionId: severity === "critical" ? 0 : 1,
    severity,
    subjectNodeId,
    activeSince: 100,
    lastEvaluatedAt: 200,
  };
}

void test("five-state deriveNodeIndicator obeys critical > warning > asleep > healthy > unmanaged", () => {
  const endpoint = projectNodeSurface(
    unobservedAddressNode("node", {
      address: "192.0.2.1",
      scopeKey: "global",
    }),
  );
  const warning = makeActiveAlert("warning");
  const critical = makeActiveAlert("critical");

  const alertSets: [ActiveAlert[], "critical" | "warning" | undefined][] = [
    [[], undefined],
    [[warning], "warning"],
    [[critical], "critical"],
    [[warning, critical], "critical"],
  ];

  for (const [alerts, highest] of alertSets) {
    for (const hasUpProbe of [false, true]) {
      for (const onlineState of [
        "up",
        "asleep",
        "offline",
        "unmanaged",
      ] as const) {
        const node: NodeSurface = withAlertIndicators(
          { ...endpoint, onlineState },
          alerts,
          hasUpProbe,
        );
        assert.equal(node.highestAlertSeverity, highest);
        assert.equal(highestAlertSeverity(alerts), highest);
        const expected: NodeSurface["nodeIndicator"] =
          highest === "critical"
            ? "critical"
            : highest === "warning"
              ? "warning"
              : onlineState === "asleep"
                ? "asleep"
                : onlineState === "up" || hasUpProbe
                  ? "healthy"
                  : "unmanaged";
        assert.equal(
          deriveNodeIndicator({
            onlineState,
            activeAlerts: alerts,
            hasUpProbe,
          }),
          expected,
        );
        assert.equal(node.nodeIndicator, expected);
      }
    }
  }
});

void test("retirement preserves the observed snapshot and clears all active alerts", () => {
  const endpoint = projectNodeSurface(
    unobservedAddressNode("peer", { address: "192.0.2.3", scopeKey: "global" }),
  );
  const observed = withAlertIndicators(
    {
      ...endpoint,
      onlineState: "up",
    },
    [makeActiveAlert("critical", "peer")],
  );
  const archived = projectRetiredNode(observed, {
    nodeId: "peer",
    title: "Old peer",
    retiredAt: 30,
  });
  assert.equal(archived.lifecycle, "retired");
  assert.equal(archived.onlineState, "unmanaged");
  assert.equal(archived.nodeIndicator, "unmanaged");
  assert.equal(archived.highestAlertSeverity, undefined);
  assert.deepEqual(archived.activeAlerts, []);
  assert.deepEqual(archived.addresses, observed.addresses);
  assert.equal(observed.nodeIndicator, "critical");
});

void test("strict wire schemas accept explicit empty arrays and reject missing fields", () => {
  const endpoint = projectNodeSurface(
    unobservedAddressNode("peer", { address: "192.0.2.3", scopeKey: "global" }),
  );
  const parsedEndpoint = nodeSurfaceSchema.parse(endpoint);
  assert.deepEqual(parsedEndpoint.topologyConflicts, []);
  const { topologyConflicts: _c, ...missingConflicts } = endpoint;
  assert.equal(nodeSurfaceSchema.safeParse(missingConflicts).success, false);

  const validTopology = {
    at: 100,
    nodes: [endpoint],
    links: [],
    lanScopes: [],
  };
  assert.deepEqual(topologySurfaceSchema.parse(validTopology).lanScopes, []);
  const { lanScopes: _ls, ...missingLanScopes } = validTopology;
  assert.equal(
    topologySurfaceSchema.safeParse(missingLanScopes).success,
    false,
  );
});

void test("directory, topology graph, retired detail, and brief projections enforce narrowed contracts", () => {
  const endpoint = withAlertIndicators(
    {
      ...projectNodeSurface(
        unobservedAddressNode("peer", {
          address: "192.0.2.3",
          scopeKey: "global",
        }),
      ),
      onlineState: "up",
    },
    [makeActiveAlert("warning", "peer")],
  );
  assert.equal(endpoint.nodeIndicator, "warning");
  assert.equal(endpoint.highestAlertSeverity, "warning");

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
  assert.equal(directoryWithStatus.nodes[0]!.nodeIndicator, "warning");
  assert.equal(directoryWithStatus.nodes[0]!.highestAlertSeverity, "warning");

  const graph = topologyGraphSchema.parse(projectTopologyGraph(surface));
  assert.equal("probeLinks" in graph, false);
  const fullGraph = topologyWithStatusSchema.parse(
    projectTopologyGraphWithIncludes(surface, {
      status: true,
    }),
  );
  assert.equal(fullGraph.nodes[0]!.nodeIndicator, "warning");

  const retired = projectRetiredNode(endpoint, {
    nodeId: "peer",
    title: "Old peer",
    retiredAt: 150,
    snapshotAt: 140,
  });
  const detail = projectNodeDetail(retired, 200, [], []);
  assert.equal(detail.at, 200);
  assert.equal(detail.retiredAt, 150);
  assert.equal(detail.snapshotAt, 140);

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
  assert.equal(brief.nodes[0]!.activeAlerts[0]!.severity, "warning");
});

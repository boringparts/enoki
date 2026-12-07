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
  topologyWithStatusAndCheckLinksSchema,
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

void test("retirement preserves the observed snapshot and clears all active alerts and check responsibility", () => {
  const endpoint = projectNodeSurface(
    unobservedAddressNode("peer", { address: "192.0.2.3", scopeKey: "global" }),
  );
  const observed = withAlertIndicators(
    {
      ...endpoint,
      checks: [
        {
          status: "evaluated",
          checkId: "port",
          name: "Port",
          revisionId: 1,
          sourceId: "router",
          targetId: "peer",
          verdict: { state: "down", detail: "unreachable" },
        },
      ],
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
  assert.deepEqual(archived.checks, []);
  assert.deepEqual(archived.addresses, observed.addresses);
  assert.equal(observed.nodeIndicator, "critical");
});

void test("strict wire schemas accept explicit empty arrays and reject missing fields", () => {
  const endpoint = projectNodeSurface(
    unobservedAddressNode("peer", { address: "192.0.2.3", scopeKey: "global" }),
  );
  const parsedEndpoint = nodeSurfaceSchema.parse(endpoint);
  assert.deepEqual(parsedEndpoint.checks, []);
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
  const endpoint = withAlertIndicators(
    {
      ...projectNodeSurface(
        unobservedAddressNode("peer", {
          address: "192.0.2.3",
          scopeKey: "global",
        }),
      ),
      onlineState: "up",
      checks: [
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
  assert.equal(brief.nodes[0]!.checks[0]!.status, "failed");
});

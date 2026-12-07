import {
  projectNodeDirectoryWithStatus,
  projectTopologyGraphWithIncludes,
  type LensResultsCollection,
  type NodeDirectoryWithStatus,
  type TopologySurface,
  type TopologyWithStatusAndCheckLinks,
} from "@enoki/core";

const indicators = [
  ["critical", "up", "down"],
  ["warning", "up", "degraded"],
  ["asleep", "asleep", "unknown"],
  ["healthy", "up", "up"],
  ["unmanaged", "unmanaged", undefined],
] as const;

function createNetworkSurface(sites: readonly string[]): TopologySurface {
  const at = Date.UTC(2025, 0, 1);
  const surface: TopologySurface = {
    at,
    nodes: [],
    lanScopes: [],
    links: [],
    checkLinks: [],
  };
  for (const [index, site] of sites.entries()) {
    const cidr = `10.0.${index}.0/24`;
    surface.lanScopes.push({ scopeKey: site, cidrs: [cidr] });
    for (let slot = 0; slot < 8; slot += 1) {
      const nodeId = `${site}-${slot}`;
      const [nodeIndicator, onlineState, state] =
        indicators[slot % indicators.length]!;
      const sourceId = nodeId === "south-0" ? "north-0" : nodeId;
      const check = {
        checkId: `check-${nodeId}`,
        name: `Probe ${nodeId}`,
        revisionId: 1,
        sourceId,
        ...(sourceId === nodeId ? {} : { targetId: nodeId }),
        status: "evaluated" as const,
        verdict: { state: state ?? "unknown", detail: nodeId },
      };
      const highestAlertSeverity =
        nodeIndicator === "critical"
          ? ("critical" as const)
          : nodeIndicator === "warning"
            ? ("warning" as const)
            : undefined;
      const activeAlerts =
        highestAlertSeverity === undefined
          ? []
          : [
              {
                alertKey: `alerts/fixture-${nodeId}.ts`,
                alertId: `fixture-${nodeId}`,
                kind: "custom" as const,
                scope: "node" as const,
                title: `Fixture ${nodeId}`,
                revisionId: 1,
                severity: highestAlertSeverity,
                subjectNodeId: nodeId,
                activeSince: at,
                lastEvaluatedAt: at,
              },
            ];
      surface.nodes.push({
        nodeId,
        title: nodeId,
        href: `/nodes/${nodeId}`,
        nodeIndicator,
        onlineState,
        activeAlerts,
        ...(highestAlertSeverity === undefined ? {} : { highestAlertSeverity }),
        claimAuthority: "self",
        lifecycle: onlineState === "asleep" ? "ephemeral" : "alwaysOn",
        lanScopes: [site],
        ...(slot === 2 || slot === 3 ? { parentId: `${site}-1` } : {}),
        addresses: [],
        attributes: {},
        attributeRevisions: {},
        topologyConflicts: [],
        checks: state === undefined ? [] : [check],
      });
      if (sourceId !== nodeId)
        surface.checkLinks.push({
          ...check,
          linkId: check.checkId,
          targetId: nodeId,
        });
      if (slot !== 0)
        surface.links.push({
          linkId: `gateway-${nodeId}`,
          sourceId: nodeId,
          targetId: `${site}-0`,
          kind: "gateway",
        });
    }
  }
  return surface;
}

/** Two LANs share a check link. The third remains a separate connected component. */
export function networkSurface(): TopologySurface {
  return createNetworkSurface(["north", "south", "west"]);
}

/** A dense but deterministic canvas fixture for layout and route stress tests. */
export function largeNetworkSurface(): TopologySurface {
  return createNetworkSurface([
    "north",
    "south",
    "west",
    "east",
    "north-west",
    "south-east",
  ]);
}

export function directoryWithStatus(
  surface: TopologySurface,
): NodeDirectoryWithStatus {
  return projectNodeDirectoryWithStatus(surface);
}

export function topologyWithStatus(
  surface: TopologySurface,
): TopologyWithStatusAndCheckLinks {
  return projectTopologyGraphWithIncludes(surface, {
    status: true,
    checkLinks: true,
  }) as TopologyWithStatusAndCheckLinks;
}

export function emptyNodeLensResults(at: number): LensResultsCollection {
  return { at, scope: "node", versionScope: "current", items: [] };
}

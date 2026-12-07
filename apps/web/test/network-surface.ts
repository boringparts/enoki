import {
  projectNodeDirectoryWithStatus,
  projectTopologyGraphWithIncludes,
  type ActiveAlertsResponse,
  type LensResultsCollection,
  type NodeDirectoryWithStatus,
  type ProbeResultCollectionItem,
  type ProbeResultsCollection,
  type TopologySurface,
  type TopologyWithStatusAndProbeLinks,
} from "@enoki/core";

const indicators = [
  ["critical", "up", "down"],
  ["warning", "up", "up"],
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
    probeLinks: [],
  };
  for (const [index, site] of sites.entries()) {
    const cidr = `10.0.${index}.0/24`;
    surface.lanScopes.push({ scopeKey: site, cidrs: [cidr] });
    for (let slot = 0; slot < 8; slot += 1) {
      const nodeId = `${site}-${slot}`;
      const [nodeIndicator, onlineState, state] =
        indicators[slot % indicators.length]!;
      const sourceId = nodeId === "south-0" ? "north-0" : nodeId;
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
        checks: [],
      });
      if (sourceId !== nodeId && state !== undefined)
        surface.probeLinks!.push({
          kind: "probe",
          linkId: `probe:${nodeId}`,
          probeId: `probe-${nodeId}`,
          name: `Probe ${nodeId}`,
          sourceId,
          targetId: nodeId,
          status: "evaluated",
          verdict: { state },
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

/** Two LANs share a probe link. The third remains a separate connected component. */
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
): TopologyWithStatusAndProbeLinks {
  return projectTopologyGraphWithIncludes(surface, {
    status: true,
    checkLinks: false,
    probeLinks: true,
  }) as TopologyWithStatusAndProbeLinks;
}

export function emptyActiveAlerts(at: number): ActiveAlertsResponse {
  return { at, alerts: [] };
}

export function emptyProbeResults(at: number): ProbeResultsCollection {
  return { at, items: [] };
}

export function probeResultsFromSurface(
  surface: TopologySurface,
  nodeId?: string,
): ProbeResultsCollection {
  const items: ProbeResultCollectionItem[] = (surface.probeLinks ?? [])
    .filter(
      (link) =>
        nodeId === undefined ||
        link.sourceId === nodeId ||
        link.targetId === nodeId,
    )
    .map((link) => ({
      probeId: link.probeId,
      revisionId: 1,
      name: link.name,
      sourceId: link.sourceId,
      targetId: link.targetId,
      ownerNodeId: link.sourceId,
      ...(link.status === "evaluated"
        ? { status: "evaluated" as const, verdict: link.verdict }
        : link.status === "failed"
          ? {
              status: "failed" as const,
              errorCode: link.errorCode,
              error: link.error,
            }
          : { status: "insufficient" as const, coverage: link.coverage }),
    }));
  return { at: surface.at, items };
}

export function emptyNodeLensResults(at: number): LensResultsCollection {
  return { at, scope: "node", versionScope: "current", items: [] };
}

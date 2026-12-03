import {
  projectNodeDirectoryWithStatus,
  projectTopologyGraphWithIncludes,
  type LensResultsCollection,
  type NodeDirectoryWithStatus,
  type TopologySurface,
  type TopologyWithStatusAndCheckLinks,
} from "@enoki/core";

const indicators = [
  ["critical", "up", "down", "down"],
  ["warning", "up", "degraded", "degraded"],
  ["asleep", "asleep", "unknown", "unknown"],
  ["unknown", "offline", "unknown", "unknown"],
  ["healthy", "up", "up", "up"],
  ["unchecked", "up", "unchecked", undefined],
] as const;

/** Two LANs share a check link. The third remains a separate connected component. */
export function networkSurface(): TopologySurface {
  const surface: TopologySurface = {
    at: Date.UTC(2025, 0, 1),
    nodes: [],
    lanScopes: [],
    links: [],
    checkLinks: [],
  };
  for (const [index, site] of ["north", "south", "west"].entries()) {
    const cidr = `10.0.${index}.0/24`;
    surface.lanScopes.push({ scopeKey: site, cidrs: [cidr] });
    for (let slot = 0; slot < 8; slot += 1) {
      const nodeId = `${site}-${slot}`;
      const [nodeIndicator, onlineState, nodeCheckState, state] =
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
      surface.nodes.push({
        nodeId,
        title: nodeId,
        href: `/nodes/${nodeId}`,
        nodeIndicator,
        onlineState,
        nodeCheckState,
        claimAuthority: "self",
        lifecycle: onlineState === "asleep" ? "ephemeral" : "alwaysOn",
        lanScopes: [site],
        ...(slot === 2 || slot === 3 ? { parentId: `${site}-1` } : {}),
        addresses: [],
        attributes: {},
        attributeRevisions: {},
        topologyConflicts: [],
        blocks: [],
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

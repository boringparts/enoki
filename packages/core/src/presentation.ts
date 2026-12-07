import type { ActiveAlert } from "./alerts.ts";
import type { CaseIndex, CaseNodeSummary } from "./knowledge.ts";
import type { LensBlockOutcome } from "./lenses.ts";
import type { MetricCatalogEntry } from "./metrics.ts";
import {
  type NodeDirectoryEntry,
  type NodeDirectoryList,
  type NodeDirectoryStatusEntry,
  type NodeDirectoryWithStatus,
  type NodeSurface,
  type TopologyGraph,
  type TopologySurface,
  type TopologyWithProbeLinks,
  type TopologyWithStatus,
  type TopologyWithStatusAndProbeLinks,
  type BriefSurface,
} from "./surfaces.ts";

/** Pairs filtered case items with lightweight node link summaries for the referenced nodes. */
export function projectCaseSurface<T extends CaseIndex>(
  cases: readonly T[],
  titles: ReadonlyMap<string, string>,
): { cases: T[]; nodes: CaseNodeSummary[] } {
  const ids = new Set(cases.flatMap((file) => file.nodeIds));
  return {
    cases: [...cases],
    nodes: [...ids].sort().map((id) => ({
      nodeId: id,
      title: titles.get(id) ?? id,
      href: `/nodes/${encodeURIComponent(id)}`,
    })),
  };
}

/** Attaches evaluated single-track lens outcomes to node and global surfaces. */
export function projectLensSurface(
  topology: TopologySurface,
  projections: readonly {
    nodeId?: string;
    outcomes: LensBlockOutcome[];
  }[],
) {
  const globalOutcomes: LensBlockOutcome[] = [];
  let hasGlobalOutcomes = false;
  const byNodeOutcomes = new Map<string, LensBlockOutcome[]>();
  for (const projection of projections) {
    if (projection.nodeId === undefined) {
      hasGlobalOutcomes = true;
      globalOutcomes.push(...projection.outcomes);
    } else {
      const outcomes = byNodeOutcomes.get(projection.nodeId) ?? [];
      outcomes.push(...projection.outcomes);
      byNodeOutcomes.set(projection.nodeId, outcomes);
    }
  }
  return {
    topology: {
      ...topology,
      nodes: topology.nodes.map((node) => {
        const outcomes = byNodeOutcomes.get(node.nodeId);
        return {
          ...node,
          ...(outcomes === undefined ? {} : { lensOutcomes: outcomes }),
        };
      }),
    },
    ...(hasGlobalOutcomes ? { globalOutcomes } : {}),
  };
}

function openCaseCount(files: readonly CaseIndex[], nodeId?: string) {
  const count = files.filter(
    (file) =>
      file.archivedAt === undefined &&
      (nodeId === undefined || file.nodeIds.includes(nodeId)),
  ).length;
  return count === 0 ? {} : { openCaseCount: count };
}
function toNodeDirectoryEntry(node: NodeSurface): NodeDirectoryEntry {
  const {
    nodeId,
    href,
    title,
    role,
    claimAuthority,
    lifecycle,
    lanScopes,
    parentId,
  } = node;
  return {
    nodeId,
    href,
    title,
    ...(role === undefined ? {} : { role }),
    claimAuthority,
    lifecycle,
    lanScopes,
    ...(parentId === undefined ? {} : { parentId }),
  };
}

function toNodeDirectoryStatusEntry(
  node: NodeSurface,
): NodeDirectoryStatusEntry {
  return {
    ...toNodeDirectoryEntry(node),
    onlineState: node.onlineState,
    topologyConflicts: node.topologyConflicts,
    nodeIndicator: node.nodeIndicator,
    ...(node.highestAlertSeverity === undefined
      ? {}
      : { highestAlertSeverity: node.highestAlertSeverity }),
  };
}

/** Projects a lightweight node directory without embedded alerts, lenses, or attribute payloads. */
export function projectNodeDirectory(
  topology: TopologySurface,
): NodeDirectoryList {
  return {
    at: topology.at,
    nodes: topology.nodes.map(toNodeDirectoryEntry),
  };
}

/** Projects a node directory annotated with online, alert, conflict, and indicator status. */
export function projectNodeDirectoryWithStatus(
  topology: TopologySurface,
): NodeDirectoryWithStatus {
  return {
    at: topology.at,
    nodes: topology.nodes.map(toNodeDirectoryStatusEntry),
  };
}

/** Projects a lightweight topology graph without embedded layout coordinates, lenses, or status. */
export function projectTopologyGraph(topology: TopologySurface): TopologyGraph {
  return {
    at: topology.at,
    nodes: topology.nodes.map(toNodeDirectoryEntry),
    links: topology.links,
    lanScopes: topology.lanScopes,
  };
}

/** Projects a topology graph with optional node status and probe links. */
export function projectTopologyGraphWithIncludes(
  topology: TopologySurface,
  includes: { status: boolean; probeLinks?: boolean },
):
  | TopologyGraph
  | TopologyWithStatus
  | TopologyWithProbeLinks
  | TopologyWithStatusAndProbeLinks {
  return {
    at: topology.at,
    nodes: topology.nodes.map((node) =>
      includes.status
        ? toNodeDirectoryStatusEntry(node)
        : toNodeDirectoryEntry(node),
    ),
    links: topology.links,
    lanScopes: topology.lanScopes,
    ...(includes.probeLinks ? { probeLinks: topology.probeLinks ?? [] } : {}),
  };
}

export function projectNodeDetail(
  node: NodeSurface,
  detailAt: number,
  cases: readonly CaseIndex[],
  metrics: MetricCatalogEntry[],
) {
  return {
    ...node,
    at: detailAt,
    ...openCaseCount(cases, node.nodeId),
    ...(metrics.length ? { metrics } : {}),
  };
}

const recentArchiveWindowMs = 7 * 86_400_000;
const recentArchiveLimit = 5;

/** Projects one cold-start brief without resolving chart series or fetching any secondary surfaces. */
export function createBrief(
  topology: TopologySurface,
  caseIndex: readonly CaseIndex[],
  includeHost: boolean,
  activeAlerts: readonly ActiveAlert[] = topology.nodes.flatMap(
    (node) => node.activeAlerts,
  ),
): BriefSurface {
  const { at, lanScopes, probeLinks } = topology;
  const witnessed = new Set(topology.links.map((link) => link.targetId));
  const open = caseIndex.filter(({ archivedAt }) => archivedAt === undefined);
  const recent = caseIndex
    .filter(
      ({ archivedAt }) =>
        archivedAt !== undefined &&
        archivedAt <= at &&
        at - archivedAt <= recentArchiveWindowMs,
    )
    .slice(0, recentArchiveLimit);
  return {
    at,
    lanScopes,
    ...(probeLinks === undefined ? {} : { probeLinks }),
    guardrailScope: "current",
    verdictScope: "current",
    activeAlerts: [...activeAlerts],
    nodes: topology.nodes.map((node) => {
      const {
        nodeId,
        title,
        role,
        onlineState,
        claimAuthority,
        nodeIndicator,
        activeAlerts,
        highestAlertSeverity,
        lanScopes,
        addresses,
        lastSeenAt,
        guardrail,
      } = node;
      const openCases = open
        .filter(({ nodeIds }) => nodeIds.includes(nodeId))
        .map(({ caseId, title, verdict, verdictScope }) => ({
          caseId,
          title,
          verdict,
          verdictScope,
        }));
      return {
        nodeId,
        title,
        role,
        onlineState,
        claimAuthority,
        nodeIndicator,
        activeAlerts,
        ...(highestAlertSeverity === undefined ? {} : { highestAlertSeverity }),
        lanScopes,
        lastSeenAt,
        guardrail,
        ...(guardrail === undefined
          ? {}
          : { guardrailScope: "current" as const }),
        ...(node.topologyConflicts.length
          ? { topologyConflicts: node.topologyConflicts }
          : {}),
        ...(node.collectorErrors
          ? { collectorErrors: node.collectorErrors }
          : {}),
        addresses: addresses
          .filter(
            ({ addressRole, scope }) =>
              addressRole === "owned" && (includeHost || scope !== "host"),
          )
          .map(({ address, scope, scopeKey }) => ({
            address,
            scope,
            ...(scope === "lan" && lanScopes.length > 1 ? { scopeKey } : {}),
          })),
        ...(lastSeenAt !== undefined &&
        onlineState !== "up" &&
        (onlineState !== "unmanaged" ||
          !witnessed.has(nodeId) ||
          node.attributes["overlay.tailnet.online"] === false)
          ? { offlineForMs: Math.max(0, at - lastSeenAt) }
          : {}),
        ...(openCases.length === 0 ? {} : { openCases }),
      };
    }),
    cases: [...open, ...recent].map(
      ({ caseId, title, verdict, verdictScope, nodeIds, archivedAt }) => ({
        caseId,
        title,
        verdict,
        verdictScope,
        nodeIds,
        archivedAt,
      }),
    ),
  };
}

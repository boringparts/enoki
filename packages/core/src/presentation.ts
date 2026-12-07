import type { CheckLink, CheckSurface } from "./checks.ts";
import type { CaseIndex, CaseNodeSummary, Guardrail } from "./knowledge.ts";
import type { LensBlockOutcome } from "./lenses.ts";
import type { MetricCatalogEntry } from "./metrics.ts";
import {
  projectNodeSurface,
  withGuardrail,
  type NodeDirectoryEntry,
  type NodeDirectoryList,
  type NodeDirectoryStatusEntry,
  type NodeDirectoryWithStatus,
  type NodeSurface,
  type TopologyGraph,
  type TopologySurface,
  type TopologyWithAllLinks,
  type TopologyWithCheckLinks,
  type TopologyWithProbeLinks,
  type TopologyWithStatus,
  type TopologyWithStatusAndAllLinks,
  type TopologyWithStatusAndCheckLinks,
  type TopologyWithStatusAndProbeLinks,
  type BriefSurface,
} from "./surfaces.ts";
import { unobservedAddressNode } from "./topology.ts";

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

/** Projects a lightweight node directory without embedded checks, lenses, or attribute payloads. */
export function projectNodeDirectory(
  topology: TopologySurface,
): NodeDirectoryList {
  return {
    at: topology.at,
    nodes: topology.nodes.map(toNodeDirectoryEntry),
  };
}

/** Projects a node directory annotated with online, check, conflict, and indicator status. */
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

/** Projects a topology graph with optional node status, cross-node check links, and probe links. */
export function projectTopologyGraphWithIncludes(
  topology: TopologySurface,
  includes: { status: boolean; checkLinks: boolean; probeLinks?: boolean },
):
  | TopologyGraph
  | TopologyWithStatus
  | TopologyWithCheckLinks
  | TopologyWithStatusAndCheckLinks
  | TopologyWithProbeLinks
  | TopologyWithStatusAndProbeLinks
  | TopologyWithAllLinks
  | TopologyWithStatusAndAllLinks {
  return {
    at: topology.at,
    nodes: topology.nodes.map((node) =>
      includes.status
        ? toNodeDirectoryStatusEntry(node)
        : toNodeDirectoryEntry(node),
    ),
    links: topology.links,
    lanScopes: topology.lanScopes,
    ...(includes.checkLinks ? { checkLinks: topology.checkLinks } : {}),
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

function toCheckLink(check: CheckSurface, targetId: string): CheckLink {
  const identity = {
    linkId: `check:${check.checkId}`,
    checkId: check.checkId,
    name: check.name,
    sourceId: check.sourceId,
    targetId,
  };
  if (check.status === "evaluated") {
    return { ...identity, status: "evaluated", verdict: check.verdict };
  }
  if (check.status === "insufficient") {
    return { ...identity, status: "insufficient", coverage: check.coverage };
  }
  return {
    ...identity,
    status: "failed",
    errorCode: check.errorCode,
    error: check.error,
    ...(check.lastConfirmed === undefined
      ? {}
      : { lastConfirmed: check.lastConfirmed }),
  };
}

export function projectCheckTopology(
  topology: TopologySurface,
  summaries: readonly {
    check: CheckSurface;
    targetAddress?: { address: string; scopeKey: string };
  }[],
  guardrails: ReadonlyMap<string, Guardrail>,
): TopologySurface {
  const nodes = new Map(topology.nodes.map((node) => [node.nodeId, node]));
  const checks = new Map<string, CheckSurface[]>();
  const checkLinks: TopologySurface["checkLinks"] = [];
  for (const { check, targetAddress } of summaries) {
    const { targetId, sourceId } = check;
    const owner = targetId ?? sourceId;
    const assigned = checks.get(owner) ?? [];
    assigned.push(check);
    checks.set(owner, assigned);
    if (targetId === undefined || targetId === sourceId) continue;
    checkLinks.push(toCheckLink(check, targetId));
    if (targetAddress !== undefined && !nodes.has(targetId))
      nodes.set(
        targetId,
        withGuardrail(
          projectNodeSurface(unobservedAddressNode(targetId, targetAddress)),
          guardrails.get(targetId),
        ),
      );
  }
  return {
    ...topology,
    nodes: [...nodes.values()].map((node) => ({
      ...node,
      checks: checks.get(node.nodeId) ?? [],
    })),
    checkLinks,
  };
}
const recentArchiveWindowMs = 7 * 86_400_000;
const recentArchiveLimit = 5;

/** Projects one cold-start brief without resolving chart series or fetching any secondary surfaces. */
export function createBrief(
  topology: TopologySurface,
  caseIndex: readonly CaseIndex[],
  includeHost: boolean,
): BriefSurface {
  const { at, lanScopes, checkLinks, probeLinks } = topology;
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
    checkLinks,
    ...(probeLinks === undefined ? {} : { probeLinks }),
    guardrailScope: "current",
    verdictScope: "current",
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
        checks,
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
        checks: checks.filter(
          (check) =>
            check.status !== "evaluated" || check.verdict.state !== "up",
        ),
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

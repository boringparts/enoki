import type { CheckLink, CheckSurface, CheckUptime } from "./checks.ts";
import type { CaseIndex, CaseNodeSummary, Guardrail } from "./knowledge.ts";
import type { LensCardOutcome, ViewBlock } from "./lenses.ts";
import { counterWindowStart, type MetricDescriptor } from "./metrics.ts";
import type { projectCharts } from "./series-surface.ts";
import {
  projectNodeSurface,
  withCheckIndicators,
  withGuardrail,
  type NodeDirectoryEntry,
  type NodeDirectoryList,
  type NodeDirectoryStatusEntry,
  type NodeDirectoryWithStatus,
  type NodeSurface,
  type TopologyGraph,
  type TopologySurface,
  type TopologyWithCheckLinks,
  type TopologyWithStatus,
  type TopologyWithStatusAndCheckLinks,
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

/** Records only reads from successful projections, keeping equal keys on different nodes distinct. */
export function projectLensSurface(
  topology: TopologySurface,
  projections: readonly {
    nodeId?: string;
    blocks: ViewBlock[];
    outcomes?: LensCardOutcome[];
    consumed: readonly { nodeId: string; key: string }[];
  }[],
) {
  const consumed = new Map<string, Set<string>>();
  const globalBlocks: ViewBlock[] = [];
  const globalOutcomes: LensCardOutcome[] = [];
  let hasGlobalOutcomes = false;
  const byNode = new Map<string, ViewBlock[]>();
  const byNodeOutcomes = new Map<string, LensCardOutcome[]>();
  for (const projection of projections) {
    for (const { nodeId, key } of projection.consumed) {
      const used = consumed.get(nodeId) ?? new Set<string>();
      used.add(key);
      consumed.set(nodeId, used);
    }
    if (projection.nodeId === undefined) {
      globalBlocks.push(...projection.blocks);
      if (projection.outcomes !== undefined) {
        hasGlobalOutcomes = true;
        globalOutcomes.push(...projection.outcomes);
      }
    } else {
      const blocks = byNode.get(projection.nodeId) ?? [];
      blocks.push(...projection.blocks);
      byNode.set(projection.nodeId, blocks);
      if (projection.outcomes !== undefined) {
        const outcomes = byNodeOutcomes.get(projection.nodeId) ?? [];
        outcomes.push(...projection.outcomes);
        byNodeOutcomes.set(projection.nodeId, outcomes);
      }
    }
  }
  return {
    topology: {
      ...topology,
      nodes: topology.nodes.map((node) => {
        const outcomes = byNodeOutcomes.get(node.nodeId);
        return {
          ...node,
          blocks: byNode.get(node.nodeId) ?? [],
          ...(outcomes === undefined ? {} : { lensOutcomes: outcomes }),
        };
      }),
    },
    globalBlocks,
    ...(hasGlobalOutcomes ? { globalOutcomes } : {}),
    consumed,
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
    nodeCheckState: node.nodeCheckState,
    topologyConflicts: node.topologyConflicts,
    nodeIndicator: node.nodeIndicator,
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

/** Projects a topology graph with optional node status and cross-node check links. */
export function projectTopologyGraphWithIncludes(
  topology: TopologySurface,
  includes: { status: boolean; checkLinks: boolean },
):
  | TopologyGraph
  | TopologyWithStatus
  | TopologyWithCheckLinks
  | TopologyWithStatusAndCheckLinks {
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
  };
}

export function projectNodeDetail(
  node: NodeSurface,
  at: number,
  cases: readonly CaseIndex[],
  metrics: MetricDescriptor[],
  consumed: ReadonlySet<string> | undefined,
  uptime: CheckUptime[],
  charts: ReturnType<typeof projectCharts>,
  detailAt = at,
) {
  return {
    ...node,
    at: detailAt,
    ...openCaseCount(cases, node.nodeId),
    ...charts,
    metricWindows: {
      metrics: metrics.filter((metric) => !consumed?.has(metric.key)),
      billingAvailable:
        counterWindowStart(
          at,
          { monthlyResetDayAttr: "billing.reset_day" },
          node.attributes["billing.reset_day"],
        ) !== undefined,
    },
    ...(metrics.length ? { metrics } : {}),
    ...(uptime.length ? { uptime } : {}),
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
    nodes: [...nodes.values()].map((node) =>
      withCheckIndicators(node, checks.get(node.nodeId) ?? []),
    ),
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
  const { at, lanScopes, checkLinks } = topology;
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
    guardrailScope: "current",
    verdictScope: "current",
    nodes: topology.nodes.map((node) => {
      const {
        nodeId,
        title,
        role,
        onlineState,
        nodeCheckState,
        claimAuthority,
        nodeIndicator,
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
        nodeCheckState,
        claimAuthority,
        nodeIndicator,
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

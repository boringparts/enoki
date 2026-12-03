import type { CheckSurface, CheckUptime } from "./checks.ts";
import type { CaseFile, CaseIndex, Guardrail } from "./knowledge.ts";
import type { LensCardOutcome, ViewBlock } from "./lenses.ts";
import { counterWindowStart, type MetricDescriptor } from "./metrics.ts";
import type { projectCharts } from "./series-surface.ts";
import {
  projectNodeSurface,
  withCheckIndicators,
  withGuardrail,
  type NodeSurface,
  type TopologySurface,
  type BriefSurface,
} from "./surfaces.ts";
import { unobservedAddressNode } from "./topology.ts";

export function projectCaseSurface(
  all: CaseFile[],
  nodeId: string | undefined,
  nodes: readonly NodeSurface[],
  archivedTitles: ReadonlyMap<string, string>,
  guardrails: ReadonlyMap<string, Guardrail>,
) {
  const cases =
    nodeId === undefined
      ? all
      : all.filter((file) => file.nodeIds.includes(nodeId));
  const titles = new Map(nodes.map(({ nodeId, title }) => [nodeId, title]));
  const ids = new Set(cases.flatMap((file) => file.nodeIds));
  return {
    cases,
    nodes: [...ids].sort().map((id) => ({
      nodeId: id,
      title:
        titles.get(id) ??
        archivedTitles.get(id) ??
        guardrails.get(id)?.name ??
        id,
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
export function projectFleetSurface(topology: TopologySurface) {
  return { at: topology.at, nodes: topology.nodes, uptime: topology.uptime };
}
export function projectGlobalSurface(
  topology: TopologySurface,
  cases: readonly CaseIndex[],
  blocks: ViewBlock[],
  charts: ReturnType<typeof projectCharts>,
  lensOutcomes?: LensCardOutcome[],
) {
  return {
    ...projectFleetSurface(topology),
    ...openCaseCount(cases),
    blocks,
    ...(lensOutcomes === undefined ? {} : { lensOutcomes }),
    ...charts,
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
) {
  return {
    ...node,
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

export function projectCheckTopology(
  topology: TopologySurface,
  summaries: readonly {
    check: CheckSurface;
    targetAddress?: { address: string; scopeKey: string };
  }[],
  guardrails: ReadonlyMap<string, Guardrail>,
  uptime?: CheckUptime[],
): TopologySurface {
  const nodes = new Map(topology.nodes.map((node) => [node.nodeId, node]));
  const checks = new Map<string, CheckSurface[]>();
  const checkLinks: TopologySurface["checkLinks"] = [];
  for (const { check, targetAddress } of summaries) {
    const { targetId, sourceId, checkId, name, verdict } = check;
    const owner = targetId ?? sourceId;
    const assigned = checks.get(owner) ?? [];
    assigned.push(check);
    checks.set(owner, assigned);
    if (targetId === undefined || targetId === sourceId) continue;
    checkLinks.push({
      linkId: `check:${checkId}`,
      checkId,
      name,
      sourceId,
      targetId,
      verdict,
    });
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
    ...(uptime === undefined ? {} : { uptime }),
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
        .map(({ caseId, title, verdict }) => ({ caseId, title, verdict }));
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
        checks: checks.filter(({ verdict }) => verdict.state !== "up"),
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
      ({ caseId, title, verdict, nodeIds, archivedAt }) => ({
        caseId,
        title,
        verdict,
        nodeIds,
        archivedAt,
      }),
    ),
  };
}

import {
  guardrailSchema,
  type BriefSurface,
  type CaseEntryInput,
  type CaseIndex,
  type CaseResolution,
  type NodeSurface,
  type Retirement,
  type TopologySurface,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";

type CaseChange =
  | CaseEntryInput
  | { verdict: string }
  | (CaseResolution & { verdict: string });

/** Serializes the open-state check with its mutation and any check reference validation. */
export function changeCase(
  database: CenterDatabase,
  caseId: string,
  at: number,
  input: CaseChange,
) {
  return database.transact(() => {
    const file = database.readCase(caseId);
    if (file === undefined)
      return { status: 404, code: "case_not_found" } as const;
    if (file.archivedAt !== undefined)
      return { status: 409, code: "case_archived" } as const;
    if ("kind" in input) database.appendCaseEntry(caseId, input, at);
    else if ("checkIds" in input || "exemption" in input) {
      if (file.verdict === input.verdict)
        return { status: 422, code: "final_verdict_required" } as const;
      let resolution: CaseResolution;
      if ("checkIds" in input) {
        const activeChecks = new Set(
          database
            .readRules()
            .filter(({ binding }) => binding.kind === "check")
            .map(({ path }) => path),
        );
        if (!input.checkIds.every((id) => activeChecks.has(`checks/${id}.ts`)))
          return { status: 422, code: "guarding_check_not_found" } as const;
        resolution = { checkIds: [...new Set(input.checkIds)] };
      } else {
        resolution = { exemption: input.exemption };
      }
      database.archiveCase(caseId, input.verdict, resolution, at);
    } else database.writeCaseVerdict(caseId, input.verdict, at);
    return database.readCase(caseId)!;
  });
}

export function caseNodesFor(
  database: CenterDatabase,
  at: number,
  files: readonly CaseIndex[],
  nodes: readonly NodeSurface[],
) {
  const titles = new Map(nodes.map(({ nodeId, title }) => [nodeId, title]));
  const ids = new Set(files.flatMap(({ nodeIds }) => nodeIds));
  return [...ids].sort().map((nodeId) => ({
    nodeId,
    title:
      titles.get(nodeId) ??
      database.readRetirement(nodeId, at)?.title ??
      database.readGuardrail(nodeId)?.name ??
      nodeId,
    href: `/nodes/${encodeURIComponent(nodeId)}`,
  }));
}

/** Archives the node's observation reference and moves knowledge in the same transaction. */
export function retireNode(
  database: CenterDatabase,
  requestedId: string,
  requestedTarget: string | undefined,
  now: number,
  topologyAt: (at: number) => TopologySurface,
): Retirement | { status: 404 | 409 | 422; code: string } {
  return database.transact(() => {
    const nodeId = database.resolveNodeId(requestedId);
    const rebindTo =
      requestedTarget === undefined
        ? undefined
        : database.resolveNodeId(requestedTarget);
    const previous = database.readRetirement(nodeId, now);
    if (previous !== undefined && previous.rebindTo !== rebindTo)
      return { status: 409, code: "node_already_retired" } as const;
    if (previous !== undefined) {
      const { retiredAt } = previous;
      return {
        nodeId,
        retiredAt,
        ...(rebindTo === undefined ? {} : { rebindTo }),
      };
    }

    const active = topologyAt(now);
    let node = active.nodes.find((entry) => entry.nodeId === nodeId);
    let snapshotAt = now;
    if (node === undefined) {
      const lastAt = database.lastObservedAt(nodeId, now);
      if (lastAt !== undefined) {
        snapshotAt = lastAt;
        node = topologyAt(lastAt).nodes.find(
          (entry) => entry.nodeId === nodeId,
        );
      }
    }
    if (node === undefined)
      return { status: 404, code: "node_not_found" } as const;

    if (rebindTo !== undefined) {
      if (
        nodeId === rebindTo ||
        !active.nodes.some(
          (entry) => entry.nodeId === rebindTo && entry.lifecycle !== "retired",
        )
      )
        return { status: 422, code: "invalid_rebind_target" } as const;
      const source = database.readGuardrail(nodeId);
      const target = database.readGuardrail(rebindTo);
      const guardrail =
        source === undefined
          ? target
          : guardrailSchema.safeParse({
              ...source,
              ...target,
              pointer: [
                ...new Set([...(target?.pointer ?? []), ...source.pointer]),
              ],
              taboo: [...new Set([...(target?.taboo ?? []), ...source.taboo])],
            }).data;
      if (source !== undefined && guardrail === undefined)
        return { status: 409, code: "guardrail_rebind_limit" } as const;
      database.moveNodeKnowledge(rebindTo, nodeId, guardrail, now);
    }
    const result = {
      nodeId,
      retiredAt: now,
      ...(rebindTo === undefined ? {} : { rebindTo }),
    };
    database.writeRetirement({ ...result, title: node.title, snapshotAt });
    return result;
  });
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
        healthState,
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
        healthState,
        nodeIndicator,
        lanScopes,
        lastSeenAt,
        guardrail,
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
        ...(healthState !== "up" && lastSeenAt !== undefined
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

import {
  addressOfGatewayNode,
  BUILTIN_ALERTS_BY_ID,
  guardrailSchema,
  type AttributeValue,
  type CaseEntryAppendResponse,
  type CaseEntryInput,
  type CaseRecord,
  type CaseResolution,
  type Retirement,
  type TopologySurface,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";

import {
  observationFrame,
  resolveRuleTarget,
  ruleTargetsRetired,
} from "./rule-data.ts";

type CaseChange =
  | CaseEntryInput
  | { verdict: string }
  | (CaseResolution & { verdict: string });

function nonEmptyString(value: AttributeValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function dnsShortName(value: AttributeValue | undefined): string | undefined {
  const name = nonEmptyString(value)?.split(".")[0];
  return name === undefined || name === "" ? undefined : name;
}

/** Resolves a node identifier or merged alias via lightweight DB queries without running rule sandboxes. */
export function resolveKnownKnowledgeNode(
  database: CenterDatabase,
  requestedId: string,
  at: number,
): string | undefined {
  const id = database.resolveNodeId(requestedId);
  if (
    database.readRetirement(id, at) !== undefined ||
    database.hasObservedNodeAt(id, at) ||
    database.hasGuardrailAt(id, at) ||
    database.hasCaseReferenceToNode(id, at)
  ) {
    return id;
  }
  if (database.hasRuleReferenceToNode(id, at)) {
    // Address targets are shadowed once a self-attested node owns that scoped address.
    if (!id.startsWith("address-")) return id;
    const frame = observationFrame(database, at);
    return database
      .readRulesReferencingNode(id, at)
      .some(
        (rule) =>
          !ruleTargetsRetired(rule, frame, database) &&
          resolveRuleTarget(rule, frame, database).nodeId === id,
      )
      ? id
      : undefined;
  }
  const gateway = addressOfGatewayNode(id);
  if (gateway !== undefined) {
    for (const _time of database.sharedGatewayObservationTimes(
      gateway.address,
      at,
    )) {
      return observationFrame(database, at).nodes.has(id) ? id : undefined;
    }
  }
  return undefined;
}

/** Resolves one referenced node's display title at `at` without building the observation graph or running rules. */
export function resolveCaseNodeTitle(
  database: CenterDatabase,
  nodeId: string,
  at: number,
): string {
  const retirement = database.readRetirement(nodeId, at);
  if (retirement !== undefined) return retirement.title;
  const guardrail = database.readGuardrail(nodeId);
  const selfClaim = database.hasSelfObservationAt(nodeId, at);
  if (selfClaim) {
    return (
      nonEmptyString(
        database.readNodeAttributeAt(nodeId, "sys.name", at, "self")?.value,
      ) ??
      nonEmptyString(
        database.readNodeAttributeAt(nodeId, "sys.hostname", at, "self")?.value,
      ) ??
      dnsShortName(
        database.readNodeAttributeAt(nodeId, "overlay.dns_name", at)?.value,
      ) ??
      guardrail?.name ??
      nodeId
    );
  }
  return (
    guardrail?.name ??
    dnsShortName(
      database.readNodeAttributeAt(nodeId, "overlay.dns_name", at)?.value,
    ) ??
    addressOfGatewayNode(nodeId)?.address ??
    (nodeId.startsWith("address-")
      ? database.readAddressTarget(nodeId, at)?.binding.targetAddress?.address
      : undefined) ??
    nodeId
  );
}

/** Serializes the open-state check with its mutation and any guarding rule validation. */
export function changeCase(
  database: CenterDatabase,
  caseId: string,
  at: number,
  input: CaseChange,
):
  | CaseRecord
  | CaseEntryAppendResponse
  | { status: 404 | 409 | 422; code: string } {
  return database.transact(() => {
    const file = database.readCase(caseId);
    if (file === undefined)
      return { status: 404, code: "case_not_found" } as const;
    if (file.archivedAt !== undefined)
      return { status: 409, code: "case_archived" } as const;
    let entryId: string | undefined;
    if ("kind" in input) entryId = database.appendCaseEntry(caseId, input, at);
    else if ("ruleIds" in input || "exemption" in input) {
      if (file.verdict === input.verdict)
        return { status: 422, code: "final_verdict_required" } as const;
      let resolution: CaseResolution;
      if ("ruleIds" in input) {
        const activeRules = database.readRules();
        const activeProbes = new Set(
          activeRules
            .filter(({ binding }) => binding.kind === "probe")
            .map(({ path }) => path.slice("probes/".length, -".ts".length)),
        );
        const activeAlerts = new Set(
          activeRules
            .filter(({ binding }) => binding.kind === "alert")
            .map(({ path }) => path.slice("alerts/".length, -".ts".length)),
        );
        const isKnownActiveRule = (rawId: string): boolean => {
          if (BUILTIN_ALERTS_BY_ID.has(rawId)) return true;
          if (rawId.startsWith("alerts/")) {
            const trimmed = rawId.slice("alerts/".length);
            const id = trimmed.endsWith(".ts")
              ? trimmed.slice(0, -".ts".length)
              : trimmed;
            return activeAlerts.has(id);
          }
          if (rawId.startsWith("probes/")) {
            const trimmed = rawId.slice("probes/".length);
            const id = trimmed.endsWith(".ts")
              ? trimmed.slice(0, -".ts".length)
              : trimmed;
            return activeProbes.has(id);
          }
          return activeProbes.has(rawId) || activeAlerts.has(rawId);
        };
        if (!input.ruleIds.every(isKnownActiveRule))
          return { status: 422, code: "guarding_rule_not_found" } as const;
        resolution = { ruleIds: [...new Set(input.ruleIds)] };
      } else {
        resolution = { exemption: input.exemption };
      }
      database.archiveCase(caseId, input.verdict, resolution, at);
    } else database.writeCaseVerdict(caseId, input.verdict, at);
    const updated = database.readCase(caseId)!;
    return entryId === undefined ? updated : { ...updated, entryId };
  });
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
    database.freezeRetirementSnapshot(nodeId, {
      ...node,
      ...database.readNodeBlame(nodeId, snapshotAt),
    });
    return result;
  });
}

import { z } from "zod";

import {
  attributeRevisionSchema,
  claimAuthoritySchema,
  isCollectorErrorAttributeKey,
  type AttributeRevision,
} from "./attributes.ts";
import {
  checkLinkSchema,
  checkResultCollectionItemSchema,
  checkSurfaceSchema,
  checkUptimeSchema,
  type CheckState,
  type CheckSurface,
  type CheckVerdict,
} from "./checks.ts";
import {
  caseIndexSchema,
  guardrailSchema,
  type Guardrail,
} from "./knowledge.ts";
import {
  fallbackMetricGroupSchema,
  lensCardOutcomeSchema,
  seriesSurfaceSchema,
  viewBlockSchema,
} from "./lenses.ts";
import { metricDescriptorSchema } from "./metrics.ts";
import {
  attributeValueSchema,
  disconnectionRecordSchema,
  provenanceSchema,
  type Provenance,
} from "./observation-envelope.ts";
import {
  stringAttribute,
  type ObservationGraph,
  type ObservedNode,
} from "./topology.ts";

export {
  attributeRevisionSchema,
  claimAuthoritySchema,
  isCollectorErrorAttributeKey,
  provenanceSchema,
  type AttributeRevision,
  type Provenance,
};

export const scopedAddressSchema = z.object({
  address: z.string(),
  scope: z.enum(["global", "lan", "host"]),
  scopeKey: z.string(),
  addressRole: z.enum(["owned", "egress"]),
  claimAuthority: claimAuthoritySchema,
});
export type ScopedAddress = z.infer<typeof scopedAddressSchema>;

export const topologyConflictSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("address"),
    address: z.string(),
    scopeKey: z.string(),
    nodeIds: z.array(z.string()),
  }),
  z.object({
    kind: z.literal("anchor"),
    anchor: z.string(),
    nodeIds: z.array(z.string()),
  }),
  z.object({
    kind: z.literal("parent"),
    reason: z.enum(["multipleMacOwners", "multipleHosts", "cycle"]),
    mac: z.string().optional(),
    nodeIds: z.array(z.string()),
  }),
]);
export type TopologyConflict = z.infer<typeof topologyConflictSchema>;

const onlineStateFieldSchema = z.enum(["up", "asleep", "offline", "unmanaged"]);

export const nodeCheckStateSchema = z.enum([
  "up",
  "degraded",
  "down",
  "unknown",
  "unchecked",
]);
export type NodeCheckState = z.infer<typeof nodeCheckStateSchema>;

export const nodeIndicatorSchema = z.enum([
  "critical",
  "warning",
  "asleep",
  "unknown",
  "healthy",
  "unchecked",
]);
export type NodeIndicator = z.infer<typeof nodeIndicatorSchema>;

const lifecycleFieldSchema = z.enum(["alwaysOn", "ephemeral", "retired"]);

export const nodeSurfaceSchema = z.object({
  at: z.number().optional(),
  nodeId: z.string(),
  href: z.string(),
  title: z.string(),
  role: z.string().optional(),
  guardrail: guardrailSchema.optional(),
  openCaseCount: z.number().int().positive().optional(),
  retiredAt: z.number().optional(),
  snapshotAt: z.number().optional(),
  onlineState: onlineStateFieldSchema,
  nodeCheckState: nodeCheckStateSchema,
  nodeIndicator: nodeIndicatorSchema,
  claimAuthority: claimAuthoritySchema,
  lifecycle: lifecycleFieldSchema,
  lanScopes: z.array(z.string()),
  parentId: z.string().optional(),
  addresses: z.array(scopedAddressSchema),
  attributes: z.record(z.string(), attributeValueSchema),
  attributeRevisions: z.record(z.string(), attributeRevisionSchema),
  attributeHistory: z
    .record(z.string(), z.array(attributeRevisionSchema))
    .optional(),
  disconnectionRecords: z.array(disconnectionRecordSchema).optional(),
  topologyConflicts: z.array(topologyConflictSchema),
  collectorErrors: z.record(z.string(), z.string()).optional(),
  lastSelfAt: z.number().optional(),
  lastSeenAt: z.number().optional(),
  metrics: z.array(metricDescriptorSchema).optional(),
  metricWindows: z
    .object({
      metrics: z.array(metricDescriptorSchema),
      billingAvailable: z.boolean(),
    })
    .optional(),
  blocks: z.array(viewBlockSchema),
  lensOutcomes: z.array(lensCardOutcomeSchema).optional(),
  series: z.array(seriesSurfaceSchema).optional(),
  fallbackMetrics: z.array(fallbackMetricGroupSchema).optional(),
  checks: z.array(checkSurfaceSchema),
  uptime: z.array(checkUptimeSchema).optional(),
});
export type NodeSurface = z.infer<typeof nodeSurfaceSchema>;

export const lanScopeSchema = z.object({
  scopeKey: z.string(),
  cidrs: z.array(z.string()),
});
export type LanScope = z.infer<typeof lanScopeSchema>;

export const topologyLinkSchema = z.object({
  linkId: z.string(),
  sourceId: z.string(),
  targetId: z.string(),
  kind: z.enum(["gateway", "neighbor"]),
});
export type TopologyLink = z.infer<typeof topologyLinkSchema>;

export const fleetSurfaceSchema = z.object({
  at: z.number(),
  nodes: z.array(nodeSurfaceSchema),
  uptime: z.array(checkUptimeSchema).optional(),
});
export type FleetSurface = z.infer<typeof fleetSurfaceSchema>;

export const globalSurfaceSchema = fleetSurfaceSchema.extend({
  openCaseCount: z.number().int().positive().optional(),
  blocks: z.array(viewBlockSchema).default([]),
  lensOutcomes: z.array(lensCardOutcomeSchema).optional(),
  series: z.array(seriesSurfaceSchema).optional(),
  fallbackMetrics: z.array(fallbackMetricGroupSchema).optional(),
});
export type GlobalSurface = z.infer<typeof globalSurfaceSchema>;

export const topologySurfaceSchema = fleetSurfaceSchema.extend({
  links: z.array(topologyLinkSchema),
  checkLinks: z.array(checkLinkSchema),
  lanScopes: z.array(lanScopeSchema),
});
export type TopologySurface = z.infer<typeof topologySurfaceSchema>;

export const nodeStatusFieldsSchema = z.object({
  onlineState: onlineStateFieldSchema,
  nodeCheckState: nodeCheckStateSchema,
  topologyConflicts: z.array(topologyConflictSchema),
  nodeIndicator: nodeIndicatorSchema,
});
export type NodeStatusFields = z.infer<typeof nodeStatusFieldsSchema>;

export const nodeDirectoryEntrySchema = nodeSurfaceSchema.pick({
  nodeId: true,
  href: true,
  title: true,
  role: true,
  claimAuthority: true,
  lifecycle: true,
  lanScopes: true,
  parentId: true,
});
export type NodeDirectoryEntry = z.infer<typeof nodeDirectoryEntrySchema>;

export const nodeDirectoryStatusEntrySchema = nodeDirectoryEntrySchema.extend(
  nodeStatusFieldsSchema.shape,
);
export type NodeDirectoryStatusEntry = z.infer<
  typeof nodeDirectoryStatusEntrySchema
>;

export const nodeDirectoryListSchema = z.object({
  at: z.number(),
  nodes: z.array(nodeDirectoryEntrySchema),
});
export type NodeDirectoryList = z.infer<typeof nodeDirectoryListSchema>;

export const nodeDirectoryWithStatusSchema = z.object({
  at: z.number(),
  nodes: z.array(nodeDirectoryStatusEntrySchema),
});
export type NodeDirectoryWithStatus = z.infer<
  typeof nodeDirectoryWithStatusSchema
>;

export const topologyNodeRefSchema = nodeDirectoryEntrySchema;
export type TopologyNodeRef = z.infer<typeof topologyNodeRefSchema>;

export const topologyNodeWithStatusSchema = nodeDirectoryStatusEntrySchema;
export type TopologyNodeWithStatus = z.infer<
  typeof topologyNodeWithStatusSchema
>;

export const topologyGraphSchema = z.object({
  at: z.number(),
  nodes: z.array(topologyNodeRefSchema),
  links: z.array(topologyLinkSchema),
  lanScopes: z.array(lanScopeSchema),
});
export type TopologyGraph = z.infer<typeof topologyGraphSchema>;

export const topologyWithStatusSchema = topologyGraphSchema.extend({
  nodes: z.array(topologyNodeWithStatusSchema),
});
export type TopologyWithStatus = z.infer<typeof topologyWithStatusSchema>;

export const topologyWithCheckLinksSchema = topologyGraphSchema.extend({
  checkLinks: z.array(checkLinkSchema),
});
export type TopologyWithCheckLinks = z.infer<
  typeof topologyWithCheckLinksSchema
>;

export const topologyWithStatusAndCheckLinksSchema =
  topologyWithStatusSchema.extend({
    checkLinks: z.array(checkLinkSchema),
  });
export type TopologyWithStatusAndCheckLinks = z.infer<
  typeof topologyWithStatusAndCheckLinksSchema
>;

export const nodeStatusPartSchema = z.enum([
  "online",
  "checks",
  "conflicts",
  "indicator",
]);
export type NodeStatusPart = z.infer<typeof nodeStatusPartSchema>;

const nodeStatusBaseSchema = z.object({
  at: z.number(),
  nodeId: z.string(),
  lifecycle: lifecycleFieldSchema,
  retiredAt: z.number().optional(),
  snapshotAt: z.number().optional(),
});

export const nodeStatusOnlineSchema = nodeStatusBaseSchema.extend({
  onlineState: onlineStateFieldSchema,
  lastSelfAt: z.number().optional(),
  lastSeenAt: z.number().optional(),
  collectorErrors: nodeSurfaceSchema.shape.collectorErrors,
});
export type NodeStatusOnline = z.infer<typeof nodeStatusOnlineSchema>;

export const nodeStatusChecksSchema = nodeStatusBaseSchema.extend({
  nodeCheckState: nodeCheckStateSchema,
  checks: z.array(checkResultCollectionItemSchema),
});
export type NodeStatusChecks = z.infer<typeof nodeStatusChecksSchema>;

export const nodeStatusConflictsSchema = nodeStatusBaseSchema.extend({
  topologyConflicts: z.array(topologyConflictSchema),
});
export type NodeStatusConflicts = z.infer<typeof nodeStatusConflictsSchema>;

export const nodeStatusIndicatorSchema = nodeStatusBaseSchema.extend({
  nodeIndicator: nodeIndicatorSchema,
});
export type NodeStatusIndicator = z.infer<typeof nodeStatusIndicatorSchema>;

export const nodeStatusFullSchema = nodeStatusBaseSchema.extend({
  onlineState: onlineStateFieldSchema,
  nodeCheckState: nodeCheckStateSchema,
  topologyConflicts: z.array(topologyConflictSchema),
  nodeIndicator: nodeIndicatorSchema,
  lastSelfAt: z.number().optional(),
  lastSeenAt: z.number().optional(),
  collectorErrors: nodeSurfaceSchema.shape.collectorErrors,
});
export type NodeStatusFull = z.infer<typeof nodeStatusFullSchema>;

/** Reserved for server-side filtering and ordering across presentation surfaces. */
export type SurfaceQuery = Readonly<Record<string, never>>;

/** A successful collector clears its previous diagnostic by confirming null. */
export function collectorErrors(
  attributes: NodeSurface["attributes"],
): Pick<NodeSurface, "collectorErrors"> {
  const entries = Object.entries(attributes).filter(
    (entry): entry is [string, string] =>
      isCollectorErrorAttributeKey(entry[0]) &&
      typeof entry[1] === "string" &&
      entry[1].trim() !== "",
  );
  return entries.length ? { collectorErrors: Object.fromEntries(entries) } : {};
}

/** Shares one presentation policy with the Web and CLI. */
export function projectNodeSurface(
  { observerId, identityAnchor, ...node }: ObservedNode,
  _query?: SurfaceQuery,
): NodeSurface {
  const {
    nodeId,
    addresses,
    attributeRevisions,
    claimAuthority,
    onlineState,
    topologyConflicts,
  } = node;
  const protocolName =
    stringAttribute(attributeRevisions, "overlay.dns_name")?.split(".")[0] ||
    undefined;
  const address = addresses.find(
    (entry) => entry.addressRole === "owned" && entry.scope !== "host",
  )?.address;
  const selfName =
    claimAuthority === "self"
      ? (stringAttribute(attributeRevisions, "sys.name", "self") ??
        stringAttribute(attributeRevisions, "sys.hostname", "self"))
      : undefined;
  const attributes = Object.fromEntries(
    Object.entries(attributeRevisions).map(([key, revision]) => [
      key,
      revision.value,
    ]),
  );
  const role = stringAttribute(attributeRevisions, "sys.role", "self");
  return {
    ...node,
    href: `/nodes/${encodeURIComponent(nodeId)}`,
    title:
      selfName ??
      protocolName ??
      address ??
      observerId ??
      identityAnchor ??
      nodeId,
    ...(role === undefined ? {} : { role }),
    nodeCheckState: "unchecked",
    nodeIndicator: nodeIndicator(onlineState, topologyConflicts, "unchecked"),
    checks: [],
    blocks: [],
    attributes,
    ...collectorErrors(attributes),
  };
}

export function projectTopologySurface(
  graph: ObservationGraph,
  query?: SurfaceQuery,
  guardrails?: ReadonlyMap<string, Guardrail>,
): TopologySurface {
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      const surface = projectNodeSurface(node, query);
      return withGuardrail(surface, guardrails?.get(node.nodeId));
    }),
    checkLinks: [],
  };
}

/** Manual names and roles describe neighbor-observed nodes until they attest their own identity. */
export function withGuardrail(
  node: NodeSurface,
  guardrail: Guardrail | undefined,
): NodeSurface {
  if (guardrail === undefined) return node;
  return {
    ...node,
    guardrail,
    ...(node.claimAuthority === "neighbor" && guardrail.name !== undefined
      ? { title: guardrail.name }
      : {}),
    ...(node.claimAuthority === "neighbor" && guardrail.role !== undefined
      ? { role: guardrail.role }
      : {}),
  };
}

export type CheckIndicatorInput =
  | { verdict: CheckVerdict }
  | { status: "evaluated"; verdict: CheckVerdict }
  | { status: "failed" | "insufficient" };

/** Aggregates check outcomes into a node check state, treating execution failures and gaps as unknown. */
export function aggregateNodeCheckState(
  checks: readonly CheckIndicatorInput[],
): NodeSurface["nodeCheckState"] {
  const states = new Set<CheckState>(
    checks.map((check) =>
      "status" in check
        ? check.status === "evaluated"
          ? check.verdict.state
          : "unknown"
        : check.verdict.state,
    ),
  );
  return (
    (["down", "degraded", "unknown", "up"] as const).find((state) =>
      states.has(state),
    ) ?? "unchecked"
  );
}

/** Check responsibility follows the link's target, or its source for a self-check. */
export function withCheckIndicators(
  node: NodeSurface,
  checks: CheckSurface[],
): NodeSurface {
  const nodeCheckState = aggregateNodeCheckState(checks);
  return {
    ...node,
    checks,
    nodeCheckState,
    nodeIndicator: nodeIndicator(
      node.onlineState,
      node.topologyConflicts,
      nodeCheckState,
    ),
  };
}

/** Derives the unified six-state node indicator dot from connectivity, conflicts, and checks. */
export function nodeIndicator(
  onlineState: NodeSurface["onlineState"],
  conflicts: readonly TopologyConflict[],
  nodeCheckState: NodeSurface["nodeCheckState"],
): NodeSurface["nodeIndicator"] {
  if (conflicts.length > 0 || nodeCheckState === "down") return "critical";
  if (nodeCheckState === "degraded") return "warning";
  if (onlineState === "asleep") return "asleep";
  if (onlineState === "offline" || nodeCheckState === "unknown")
    return "unknown";
  return nodeCheckState === "up" ? "healthy" : "unchecked";
}

/** Retirement preserves observation evidence and ends current check responsibility. */
export function projectRetiredNode(
  node: NodeSurface,
  retirement: {
    nodeId: string;
    title: string;
    retiredAt: number;
    snapshotAt?: number;
  },
  guardrail?: Guardrail,
): NodeSurface {
  const { nodeId, title, retiredAt, snapshotAt } = retirement;
  const {
    guardrail: oldGuardrail,
    uptime: _uptime,
    role,
    ...observations
  } = node;
  const onlineState = node.claimAuthority === "self" ? "offline" : "unmanaged";
  const archivedRole =
    node.claimAuthority === "neighbor" && oldGuardrail?.role !== undefined
      ? guardrail?.role
      : role;
  return {
    ...observations,
    ...(archivedRole === undefined ? {} : { role: archivedRole }),
    ...(guardrail === undefined ? {} : { guardrail }),
    nodeId,
    href: `/nodes/${encodeURIComponent(nodeId)}`,
    title,
    retiredAt,
    ...(snapshotAt === undefined ? {} : { snapshotAt }),
    lifecycle: "retired",
    onlineState,
    nodeCheckState: "unchecked",
    nodeIndicator: nodeIndicator(
      onlineState,
      node.topologyConflicts,
      "unchecked",
    ),
    checks: [],
  };
}

const briefCaseSchema = caseIndexSchema.pick({
  caseId: true,
  title: true,
  verdict: true,
  verdictScope: true,
});

export const briefNodeSchema = nodeSurfaceSchema
  .pick({
    nodeId: true,
    title: true,
    role: true,
    onlineState: true,
    nodeCheckState: true,
    claimAuthority: true,
    nodeIndicator: true,
    lanScopes: true,
    lastSeenAt: true,
    guardrail: true,
    checks: true,
  })
  .extend({
    guardrailScope: z.literal("current").optional(),
    addresses: z.array(
      scopedAddressSchema.pick({ address: true, scope: true }).extend({
        scopeKey: scopedAddressSchema.shape.scopeKey
          .optional()
          .describe("LAN domain for a multi-LAN node"),
      }),
    ),

    topologyConflicts: nodeSurfaceSchema.shape.topologyConflicts.optional(),
    collectorErrors: nodeSurfaceSchema.shape.collectorErrors,
    offlineForMs: z.number().nonnegative().optional(),
    openCases: z.array(briefCaseSchema).optional(),
  });

export const briefSurfaceSchema = topologySurfaceSchema
  .pick({ at: true, lanScopes: true, checkLinks: true })
  .extend({
    guardrailScope: z.literal("current"),
    verdictScope: z.literal("current"),
    nodes: z.array(briefNodeSchema),
    cases: z.array(
      briefCaseSchema.extend({
        nodeIds: z.array(z.string()),
        archivedAt: z.number().optional(),
      }),
    ),
  });

export type BriefSurface = z.infer<typeof briefSurfaceSchema>;

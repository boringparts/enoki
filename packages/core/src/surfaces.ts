import { z } from "zod";

import {
  activeAlertSchema,
  alertSeveritySchema,
  type ActiveAlert,
  type AlertSeverity,
} from "./alerts.ts";
import {
  attributeRevisionSchema,
  claimAuthoritySchema,
  isCollectorErrorAttributeKey,
  type AttributeRevision,
} from "./attributes.ts";
import {
  checkAvailabilitySchema,
  checkLinkSchema,
  checkResultCollectionItemSchema,
} from "./checks.ts";
import {
  caseIndexSchema,
  guardrailSchema,
  type Guardrail,
} from "./knowledge.ts";
import { lensBlockOutcomeSchema } from "./lenses.ts";
import { metricCatalogEntrySchema } from "./metrics.ts";
import {
  attributeValueSchema,
  disconnectionRecordSummarySchema,
  provenanceSchema,
  type Provenance,
} from "./observation-envelope.ts";
import { probeLinkSchema } from "./probes.ts";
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

export const nodeIndicatorSchema = z.enum([
  "critical",
  "warning",
  "asleep",
  "healthy",
  "unmanaged",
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
  nodeIndicator: nodeIndicatorSchema,
  activeAlerts: z.array(activeAlertSchema),
  highestAlertSeverity: alertSeveritySchema.optional(),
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
  disconnectionRecords: z.array(disconnectionRecordSummarySchema).optional(),
  topologyConflicts: z.array(topologyConflictSchema),
  collectorErrors: z.record(z.string(), z.string()).optional(),
  lastSelfAt: z.number().optional(),
  lastSeenAt: z.number().optional(),
  metrics: z.array(metricCatalogEntrySchema).optional(),
  lensOutcomes: z.array(lensBlockOutcomeSchema).optional(),
  checks: z.array(checkAvailabilitySchema),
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

export const topologySurfaceSchema = z.object({
  at: z.number(),
  nodes: z.array(nodeSurfaceSchema),
  links: z.array(topologyLinkSchema),
  checkLinks: z.array(checkLinkSchema),
  probeLinks: z.array(probeLinkSchema).optional(),
  lanScopes: z.array(lanScopeSchema),
});
export type TopologySurface = z.infer<typeof topologySurfaceSchema>;

export const nodeStatusFieldsSchema = z.object({
  onlineState: onlineStateFieldSchema,
  topologyConflicts: z.array(topologyConflictSchema),
  nodeIndicator: nodeIndicatorSchema,
  highestAlertSeverity: alertSeveritySchema.optional(),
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

export const topologyWithProbeLinksSchema = topologyGraphSchema.extend({
  probeLinks: z.array(probeLinkSchema),
});
export type TopologyWithProbeLinks = z.infer<
  typeof topologyWithProbeLinksSchema
>;

export const topologyWithStatusAndProbeLinksSchema =
  topologyWithStatusSchema.extend({
    probeLinks: z.array(probeLinkSchema),
  });
export type TopologyWithStatusAndProbeLinks = z.infer<
  typeof topologyWithStatusAndProbeLinksSchema
>;

export const topologyWithAllLinksSchema = topologyWithCheckLinksSchema.extend({
  probeLinks: z.array(probeLinkSchema),
});
export type TopologyWithAllLinks = z.infer<typeof topologyWithAllLinksSchema>;

export const topologyWithStatusAndAllLinksSchema =
  topologyWithStatusAndCheckLinksSchema.extend({
    probeLinks: z.array(probeLinkSchema),
  });
export type TopologyWithStatusAndAllLinks = z.infer<
  typeof topologyWithStatusAndAllLinksSchema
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
  checks: z.array(checkResultCollectionItemSchema),
});
export type NodeStatusChecks = z.infer<typeof nodeStatusChecksSchema>;

export const nodeStatusConflictsSchema = nodeStatusBaseSchema.extend({
  topologyConflicts: z.array(topologyConflictSchema),
});
export type NodeStatusConflicts = z.infer<typeof nodeStatusConflictsSchema>;

export const nodeStatusIndicatorSchema = nodeStatusBaseSchema.extend({
  nodeIndicator: nodeIndicatorSchema,
  activeAlerts: z.array(activeAlertSchema),
  highestAlertSeverity: alertSeveritySchema.optional(),
});
export type NodeStatusIndicator = z.infer<typeof nodeStatusIndicatorSchema>;

export const nodeStatusFullSchema = nodeStatusBaseSchema.extend({
  onlineState: onlineStateFieldSchema,
  topologyConflicts: z.array(topologyConflictSchema),
  nodeIndicator: nodeIndicatorSchema,
  activeAlerts: z.array(activeAlertSchema),
  highestAlertSeverity: alertSeveritySchema.optional(),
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
  const { nodeId, addresses, attributeRevisions, claimAuthority, onlineState } =
    node;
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
    activeAlerts: [],
    nodeIndicator: deriveNodeIndicator({ onlineState, activeAlerts: [] }),
    checks: [],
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

export type DeriveNodeIndicatorInput = {
  onlineState: NodeSurface["onlineState"];
  activeAlerts: readonly Pick<ActiveAlert, "severity">[];
  hasUpProbe?: boolean;
};

/** Returns the highest severity present across `activeAlerts`, if any. */
export function highestAlertSeverity(
  activeAlerts: readonly Pick<ActiveAlert, "severity">[],
): AlertSeverity | undefined {
  if (activeAlerts.some((alert) => alert.severity === "critical"))
    return "critical";
  if (activeAlerts.some((alert) => alert.severity === "warning"))
    return "warning";
  return undefined;
}

/**
 * Derives the alert-driven five-state node indicator dot following `critical > warning > asleep > healthy > unmanaged`.
 */
export function deriveNodeIndicator({
  onlineState,
  activeAlerts,
  hasUpProbe = false,
}: DeriveNodeIndicatorInput): NodeIndicator {
  const severity = highestAlertSeverity(activeAlerts);
  if (severity !== undefined) return severity;
  if (onlineState === "asleep") return "asleep";
  if (onlineState === "up" || hasUpProbe) return "healthy";
  return "unmanaged";
}

/** Attaches evaluated active alerts and recomputes `highestAlertSeverity` + five-state `nodeIndicator`. */
export function withAlertIndicators(
  node: NodeSurface,
  activeAlerts: readonly ActiveAlert[],
  hasUpProbe = false,
): NodeSurface {
  const { highestAlertSeverity: _prevSeverity, ...rest } = node;
  const severity = highestAlertSeverity(activeAlerts);
  return {
    ...rest,
    activeAlerts: [...activeAlerts],
    ...(severity === undefined ? {} : { highestAlertSeverity: severity }),
    nodeIndicator: deriveNodeIndicator({
      onlineState: node.onlineState,
      activeAlerts,
      hasUpProbe,
    }),
  };
}

/** Retirement preserves observation evidence and clears all active alerts and check responsibility. */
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
    role,
    highestAlertSeverity: _prevSeverity,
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
    activeAlerts: [],
    nodeIndicator: deriveNodeIndicator({ onlineState, activeAlerts: [] }),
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
    claimAuthority: true,
    nodeIndicator: true,
    activeAlerts: true,
    highestAlertSeverity: true,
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
  .pick({ at: true, lanScopes: true, checkLinks: true, probeLinks: true })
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

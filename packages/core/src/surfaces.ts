import { z } from "zod";

import {
  checkLinkSchema,
  checkSurfaceSchema,
  checkUptimeSchema,
  type CheckSurface,
} from "./checks.ts";
import {
  fallbackMetricGroupSchema,
  seriesSurfaceSchema,
  viewBlockSchema,
} from "./lenses.ts";
import { metricDescriptorSchema } from "./metrics.ts";
import { attributeValueSchema } from "./observation-envelope.ts";
import {
  stringAttribute,
  type ObservationGraph,
  type ObservedNode,
} from "./topology.ts";

export const provenanceSchema = z.object({
  observerId: z.string(),
  collectorId: z.string(),
  collectorVersion: z.string(),
  observedAt: z.number(),
});
export type Provenance = z.infer<typeof provenanceSchema>;

export const claimAuthoritySchema = z.enum(["self", "neighbor"]);
export const attributeRevisionSchema = z.object({
  value: attributeValueSchema,
  previousValue: attributeValueSchema.optional(),
  firstMs: z.number(),
  lastConfirmedMs: z.number(),
  authority: claimAuthoritySchema,
  provenance: provenanceSchema,
});
export type AttributeRevision = z.infer<typeof attributeRevisionSchema>;

export const scopedAddressSchema = z.object({
  address: z.string(),
  scope: z.enum(["global", "lan", "host"]),
  scopeKey: z.string(),
  addressRole: z.enum(["owned", "egress"]),
  claimAuthority: claimAuthoritySchema,
});
export type ScopedAddress = z.infer<typeof scopedAddressSchema>;

export const addressConflictSchema = z.object({
  address: z.string(),
  scopeKey: z.string(),
  nodeIds: z.array(z.string()),
});
export type AddressConflict = z.infer<typeof addressConflictSchema>;

export const nodeSurfaceSchema = z.object({
  nodeId: z.string(),
  href: z.string(),
  title: z.string(),
  role: z.string().optional(),
  healthState: z.enum(["up", "asleep", "unknown"]),
  nodeIndicator: z.enum([
    "critical",
    "warning",
    "asleep",
    "unknown",
    "healthy",
    "unchecked",
  ]),
  authority: claimAuthoritySchema,
  lifecycle: z.enum(["alwaysOn", "ephemeral", "retired"]),
  lanScopes: z.array(z.string()),
  parentId: z.string().optional(),
  addresses: z.array(scopedAddressSchema),
  attributes: z.record(z.string(), attributeValueSchema),
  attributeRevisions: z.record(z.string(), attributeRevisionSchema),
  addressConflicts: z.array(addressConflictSchema),
  lastSelfAt: z.number().optional(),
  metrics: z.array(metricDescriptorSchema).optional(),
  metricWindows: z
    .object({
      metrics: z.array(metricDescriptorSchema),
      billingAvailable: z.boolean(),
    })
    .optional(),
  blocks: z.array(viewBlockSchema).default([]),
  series: z.array(seriesSurfaceSchema).optional(),
  fallbackMetrics: z.array(fallbackMetricGroupSchema).optional(),
  checks: z.array(checkSurfaceSchema).default([]),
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
  blocks: z.array(viewBlockSchema).default([]),
  series: z.array(seriesSurfaceSchema).optional(),
  fallbackMetrics: z.array(fallbackMetricGroupSchema).optional(),
});
export type GlobalSurface = z.infer<typeof globalSurfaceSchema>;

export const topologySurfaceSchema = fleetSurfaceSchema.extend({
  links: z.array(topologyLinkSchema),
  checkLinks: z.array(checkLinkSchema).default([]),
  lanScopes: z.array(lanScopeSchema),
});
export type TopologySurface = z.infer<typeof topologySurfaceSchema>;

/** Reserved for server-side filtering and ordering across presentation surfaces. */
export type SurfaceQuery = Readonly<Record<string, never>>;

/** Shares one presentation policy with the Web and CLI. */
export function projectNodeSurface(
  { observerId, identityAnchor, ...node }: ObservedNode,
  _query?: SurfaceQuery,
): NodeSurface {
  const {
    nodeId,
    addresses,
    attributeRevisions,
    authority,
    healthState,
    addressConflicts,
  } = node;
  const protocolName =
    stringAttribute(attributeRevisions, "overlay.dns_name")?.split(".")[0] ||
    undefined;
  const address = addresses.find(
    (entry) => entry.addressRole === "owned" && entry.scope !== "host",
  )?.address;
  const selfName =
    authority === "self"
      ? (stringAttribute(attributeRevisions, "sys.name", "self") ??
        stringAttribute(attributeRevisions, "sys.hostname", "self"))
      : undefined;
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
    nodeIndicator: nodeIndicator(healthState, addressConflicts, []),
    checks: [],
    blocks: [],
    attributes: Object.fromEntries(
      Object.entries(attributeRevisions).map(([key, revision]) => [
        key,
        revision.value,
      ]),
    ),
  };
}

export function projectTopologySurface(
  graph: ObservationGraph,
  query?: SurfaceQuery,
): TopologySurface {
  return {
    ...graph,
    nodes: graph.nodes.map((node) => projectNodeSurface(node, query)),
    checkLinks: [],
  };
}

/** Check responsibility follows the link's target, or its source for a self-check. */
export function withCheckIndicators(
  node: NodeSurface,
  checks: CheckSurface[],
): NodeSurface {
  return {
    ...node,
    checks,
    nodeIndicator: nodeIndicator(
      node.healthState,
      node.addressConflicts,
      checks,
    ),
  };
}

function nodeIndicator(
  healthState: NodeSurface["healthState"],
  conflicts: readonly AddressConflict[],
  checks: readonly CheckSurface[],
): NodeSurface["nodeIndicator"] {
  if (
    conflicts.length > 0 ||
    checks.some(({ verdict }) => verdict.state === "down")
  )
    return "critical";
  if (checks.some(({ verdict }) => verdict.state === "degraded"))
    return "warning";
  if (healthState === "asleep") return "asleep";
  if (
    healthState === "unknown" ||
    checks.some(({ verdict }) => verdict.state === "unknown")
  )
    return "unknown";
  return checks.length > 0 ? "healthy" : "unchecked";
}

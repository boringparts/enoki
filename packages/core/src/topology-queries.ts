import { z } from "zod";

import { checkVerdictSchema, lastConfirmedVerdictSchema } from "./checks.ts";
import {
  provenanceSchema,
  topologyOutputSchema,
} from "./observation-envelope.ts";
import { probeLinkSchema } from "./probes.ts";
import { claimAuthoritySchema, scopedAddressSchema } from "./surfaces.ts";

export const addressScopeSchema = z.enum(["global", "lan", "host"]);
export type AddressScope = z.infer<typeof addressScopeSchema>;

export const addressRoleSchema = z.enum(["owned", "egress"]);
export type AddressRole = z.infer<typeof addressRoleSchema>;

export const nodeLifecycleSchema = z.enum(["alwaysOn", "ephemeral", "retired"]);
export type NodeLifecycle = z.infer<typeof nodeLifecycleSchema>;

export const onlineStateSchema = z.enum([
  "up",
  "asleep",
  "offline",
  "unmanaged",
]);
export type OnlineState = z.infer<typeof onlineStateSchema>;

export const addressTopologyConflictSchema = z.object({
  kind: z.literal("address"),
  address: z.string(),
  scopeKey: z.string(),
  nodeIds: z.array(z.string()),
});
export type AddressTopologyConflict = z.infer<
  typeof addressTopologyConflictSchema
>;

/** Stable identity, ownership, and lifecycle metadata for a single node at `at`. */
export const nodeIdentityResponseSchema = z.object({
  at: z.number(),
  nodeId: z.string(),
  requestedId: z.string(),
  href: z.string(),
  title: z.string(),
  role: z.string().optional(),
  claimAuthority: claimAuthoritySchema,
  lifecycle: nodeLifecycleSchema,
  observerId: z.string().optional(),
  identityAnchor: z.string().optional(),
  lanScopes: z.array(z.string()),
  parentId: z.string().optional(),
  retiredAt: z.number().optional(),
  snapshotAt: z.number().optional(),
  guardrailScope: z.literal("current").optional(),
});
export type NodeIdentityResponse = z.infer<typeof nodeIdentityResponseSchema>;

/** Scoped addresses held by a node at `at` (or frozen at `snapshotAt` when retired). */
export const nodeAddressesResponseSchema = z.object({
  at: z.number(),
  nodeId: z.string(),
  retiredAt: z.number().optional(),
  snapshotAt: z.number().optional(),
  addresses: z.array(scopedAddressSchema),
});
export type NodeAddressesResponse = z.infer<typeof nodeAddressesResponseSchema>;

export const topologyScopeSummarySchema = z.object({
  scopeKey: z.string(),
  scope: addressScopeSchema,
  cidrs: z.array(z.string()),
  nodeIds: z.array(z.string()),
});
export type TopologyScopeSummary = z.infer<typeof topologyScopeSummarySchema>;

export const topologyScopesResponseSchema = z.object({
  at: z.number(),
  scopes: z.array(topologyScopeSummarySchema),
});
export type TopologyScopesResponse = z.infer<
  typeof topologyScopesResponseSchema
>;

export const topologyScopeDetailSchema = z.object({
  at: z.number(),
  scopeKey: z.string(),
  scope: addressScopeSchema,
  cidrs: z.array(z.string()),
  nodes: z.array(
    z.object({
      nodeId: z.string(),
      title: z.string(),
      addresses: z.array(scopedAddressSchema),
    }),
  ),
  conflicts: z.array(addressTopologyConflictSchema),
});
export type TopologyScopeDetail = z.infer<typeof topologyScopeDetailSchema>;

export const checkTopologyLinkItemSchema = z.object({
  kind: z.literal("check"),
  linkId: z.string(),
  checkId: z.string(),
  name: z.string(),
  sourceId: z.string(),
  targetId: z.string(),
  status: z.enum(["evaluated", "failed", "insufficient"]),
  verdict: checkVerdictSchema.optional(),
  errorCode: z.literal("check_evaluation_failed").optional(),
  error: z.string().optional(),
  lastConfirmed: lastConfirmedVerdictSchema.optional(),
  coverage: z.object({ retainedFrom: z.number() }).optional(),
});
export type CheckTopologyLinkItem = z.infer<typeof checkTopologyLinkItemSchema>;

export const topologyLinkItemSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("gateway"),
    linkId: z.string(),
    sourceId: z.string(),
    targetId: z.string(),
  }),
  z.object({
    kind: z.literal("neighbor"),
    linkId: z.string(),
    sourceId: z.string(),
    targetId: z.string(),
  }),
  checkTopologyLinkItemSchema,
  probeLinkSchema,
]);
export type TopologyLinkItem = z.infer<typeof topologyLinkItemSchema>;

export const topologyLinksResponseSchema = z.object({
  at: z.number(),
  links: z.array(topologyLinkItemSchema),
});
export type TopologyLinksResponse = z.infer<typeof topologyLinksResponseSchema>;

export const topologyLinkDetailResponseSchema = z.object({
  at: z.number(),
  link: topologyLinkItemSchema,
});
export type TopologyLinkDetailResponse = z.infer<
  typeof topologyLinkDetailResponseSchema
>;

export const addressOwnerEntrySchema = z.object({
  nodeId: z.string(),
  title: z.string(),
  onlineState: onlineStateSchema,
  claimAuthority: claimAuthoritySchema,
});
export type AddressOwnerEntry = z.infer<typeof addressOwnerEntrySchema>;

export const addressOwnerResponseSchema = z.object({
  at: z.number(),
  scopeKey: z.string(),
  address: z.string(),
  status: z.enum(["owned", "conflict", "unowned"]),
  owners: z.array(addressOwnerEntrySchema),
  conflict: addressTopologyConflictSchema.optional(),
});
export type AddressOwnerResponse = z.infer<typeof addressOwnerResponseSchema>;

export const topologyClaimSchema = z.object({
  observerId: z.string(),
  nodeId: z.string().optional(),
  collectorId: z.string(),
  collectorVersion: z.string(),
  envelopeId: z.string(),
  validFrom: z.number(),
  validTo: z.number(),
  provenance: provenanceSchema,
  topology: topologyOutputSchema,
});
export type TopologyClaim = z.infer<typeof topologyClaimSchema>;

export const topologyClaimsResponseSchema = z.object({
  at: z.number(),
  claims: z.array(topologyClaimSchema),
});
export type TopologyClaimsResponse = z.infer<
  typeof topologyClaimsResponseSchema
>;

import assert from "node:assert/strict";
import { it } from "node:test";

import {
  addressOwnerResponseSchema,
  nodeAddressesResponseSchema,
  nodeIdentityResponseSchema,
  topologyClaimsResponseSchema,
  topologyLinkDetailResponseSchema,
  topologyLinksResponseSchema,
  topologyScopeDetailSchema,
  topologyScopesResponseSchema,
} from "@enoki/core";

void it("validates topology query response schemas for nodes, scopes, links, owners, and claims", () => {
  assert.equal(
    nodeIdentityResponseSchema.safeParse({
      at: 1000,
      nodeId: "n00000001",
      requestedId: "nas",
      href: "/nodes/n00000001",
      title: "nas",
      role: "storage",
      claimAuthority: "self",
      lifecycle: "retired",
      observerId: "nas",
      identityAnchor: "tailscale:nas",
      lanScopes: ['lan:["n00000001","lan0","192.168.10.0/24"]'],
      parentId: "n00000002",
      retiredAt: 950,
      snapshotAt: 900,
      guardrailScope: "current",
    }).success,
    true,
  );

  assert.equal(
    nodeAddressesResponseSchema.safeParse({
      at: 1000,
      nodeId: "n00000001",
      addresses: [
        {
          address: "192.168.10.20",
          scope: "lan",
          scopeKey: 'lan:["n00000001","lan0","192.168.10.0/24"]',
          addressRole: "owned",
          claimAuthority: "self",
        },
      ],
    }).success,
    true,
  );

  assert.equal(
    topologyScopesResponseSchema.safeParse({
      at: 1000,
      scopes: [
        {
          scopeKey: "global",
          scope: "global",
          cidrs: [],
          nodeIds: ["n00000001"],
        },
      ],
    }).success,
    true,
  );

  assert.equal(
    topologyScopeDetailSchema.safeParse({
      at: 1000,
      scopeKey: 'lan:["n00000001","lan0","192.168.2.0/24"]',
      scope: "lan",
      cidrs: ["192.168.2.0/24"],
      nodes: [
        {
          nodeId: "n00000001",
          title: "Primary router",
          addresses: [
            {
              address: "192.168.2.254",
              scope: "lan",
              scopeKey: 'lan:["n00000001","lan0","192.168.2.0/24"]',
              addressRole: "owned",
              claimAuthority: "self",
            },
          ],
        },
      ],
      conflicts: [
        {
          kind: "address",
          address: "192.168.2.254",
          scopeKey: 'lan:["n00000001","lan0","192.168.2.0/24"]',
          nodeIds: ["n00000001", "n00000002"],
        },
      ],
    }).success,
    true,
  );

  const probeLink = {
    kind: "probe" as const,
    linkId: "probe:vip",
    probeId: "vip",
    name: "VIP",
    sourceId: "n00000001",
    targetId: "n00000002",
    status: "evaluated" as const,
    revisionId: 1,
    ttlSeconds: 60,
    evaluatedAt: 1000,
    verdict: { state: "up" as const, reading: { value: "reachable" } },
  };
  assert.equal(
    topologyLinksResponseSchema.safeParse({
      at: 1000,
      links: [
        {
          kind: "gateway",
          linkId: '["gateway","n00000001","n00000002"]',
          sourceId: "n00000001",
          targetId: "n00000002",
        },
        probeLink,
      ],
    }).success,
    true,
  );
  assert.equal(
    topologyLinkDetailResponseSchema.safeParse({ at: 1000, link: probeLink })
      .success,
    true,
  );

  assert.equal(
    addressOwnerResponseSchema.safeParse({
      at: 1000,
      scopeKey: "global",
      address: "203.0.113.8",
      status: "owned",
      owners: [
        {
          nodeId: "n00000001",
          title: "proxy-2",
          onlineState: "up",
          claimAuthority: "self",
        },
      ],
    }).success,
    true,
  );

  assert.equal(
    topologyClaimsResponseSchema.safeParse({
      at: 1000,
      claims: [
        {
          observerId: "nas",
          nodeId: "n00000001",
          collectorId: "builtin:network",
          collectorVersion: "0.2.0",
          envelopeId: "env-1",
          validFrom: 900,
          validTo: 1200,
          provenance: {
            observerId: "nas",
            collectorId: "builtin:network",
            collectorVersion: "0.2.0",
            observedAt: 900,
          },
          topology: {
            anchors: ["mac:02:00:00:00:00:01"],
          },
        },
      ],
    }).success,
    true,
  );

  assert.equal(
    nodeIdentityResponseSchema.safeParse({
      at: 1000,
      nodeId: "n00000001",
      requestedId: "nas",
      href: "/nodes/n00000001",
      title: "nas",
      claimAuthority: "self",
      lifecycle: "alwaysOn",
      lanScopes: [],
      guardrailScope: "historical",
    }).success,
    false,
  );
});

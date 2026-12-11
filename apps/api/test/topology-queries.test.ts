import assert from "node:assert/strict";
import { it } from "node:test";

import type { CenterLogEvent } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import {
  addressOwnerResponseSchema,
  nodeAddressesResponseSchema,
  nodeAttributesCatalogSchema,
  nodeDirectoryListSchema,
  nodeIdentityResponseSchema,
  nodeMetricsResponseSchema,
  nodeStatusFullSchema,
  nodeStatusOnlineSchema,
  nodeSurfaceSchema,
  topologyClaimsResponseSchema,
  topologyGraphSchema,
  topologyLinkDetailResponseSchema,
  topologyLinksResponseSchema,
  topologyScopeDetailSchema,
  topologyScopesResponseSchema,
  topologyWithStatusAndProbeLinksSchema,
  type ObservationEnvelope,
} from "@enoki/core";
import { rawRetentionMs } from "@enoki/db";
import {
  loadHighCardinalityNetwork,
  loadNetworkScenario,
  loadScenarioContent,
  readScenarioSamples,
} from "@enoki/test-scenarios";

import { archivedObserver, centerRequest } from "./center.ts";

function assertNoLayoutCoords(payload: unknown): void {
  const forbidden = new Set([
    "x",
    "y",
    "width",
    "height",
    "position",
    "layout",
  ]);
  function visit(value: unknown): void {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        assert.equal(forbidden.has(k), false, `Unexpected layout key ${k}`);
        visit(v);
      }
    }
  }
  visit(payload);
}

void it("isolates interface memberships with a shared gateway witness during a rolling upgrade", async () => {
  const now = Date.now();
  await (
    await createTestWorld({ now })
  ).run(async (world) => {
    const send = archivedObserver(world);
    const request = centerRequest(world);
    const members = [
      "first",
      "second",
      "legacy-one",
      "legacy-two",
      "peer",
      "unproven",
    ];
    const graph = async (at: number) =>
      topologyWithStatusAndProbeLinksSchema.parse(
        await (
          await request(`/api/topology?include=status,probeLinks&at=${at}`)
        ).json(),
      );
    for (const [index, observerId] of members.entries()) {
      await send({
        observerId,
        envelopeId: "before",
        collectorId: "network",
        collectorVersion: "1",
        observedAt: now,
        leaseMs: 60_000,
        output: {
          attributes: { "sys.name": observerId },
          topology: {
            anchors: [`overlay:${observerId}`],
            ...(index === 0
              ? { neighbors: [{ anchors: ["overlay:second"] }] }
              : {}),
            lanInterfaces: [
              {
                interface: "eth0",
                address: `10.0.0.${index + 10}`,
                cidr: "10.0.0.0/24",
                gatewayIp: "10.0.0.1",
                neighbors: [
                  [
                    "10.0.0.1",
                    index === 5 ? "02:00:00:00:00:02" : "02:00:00:00:00:01",
                  ],
                ],
              },
            ],
          },
        },
      });
    }
    const before = await graph(now);
    for (const [index, id] of [
      [0, "alpha"],
      [1, "beta"],
      [4, "alpha"],
      [5, "alpha"],
    ] as const) {
      const observerId = members[index]!;
      const port = {
        interface: "eth0",
        address: `10.0.0.${index + 10}`,
        cidr: "10.0.0.0/24",
        gatewayIp: "10.0.0.1",
        neighbors: [
          ["10.0.0.1", index === 5 ? "02:00:00:00:00:02" : "02:00:00:00:00:01"],
        ] as [string, string][],
        networkMembership: { namespace: "example", id },
      };
      await send({
        observerId,
        envelopeId: "after",
        collectorId: "network",
        collectorVersion: "2",
        observedAt: now + 1000,
        leaseMs: 60_000,
        output: {
          attributes: { "sys.name": observerId },
          topology: {
            anchors: [`overlay:${observerId}`],
            ...(index === 0
              ? { neighbors: [{ anchors: ["overlay:second"] }] }
              : {}),
            lanInterfaces: [port],
          },
        },
      });
    }
    const after = await graph(now + 1000);
    function member(graph: typeof before, title: string) {
      const node = graph.nodes.find((entry) => entry.title === title);
      assert.ok(node, title);
      assert.equal(node.lanScopes.length, 1, title);
      return node;
    }
    assert.equal(
      member(before, "first").lanScopes[0],
      member(before, "second").lanScopes[0],
    );
    const first = member(after, "first");
    const second = member(after, "second");
    const legacy = member(after, "legacy-one");
    assert.equal(first.nodeId, member(before, "first").nodeId);
    assert.equal(first.lanScopes[0], member(after, "peer").lanScopes[0]);
    assert.equal(legacy.lanScopes[0], member(after, "legacy-two").lanScopes[0]);
    assert.equal(
      new Set(
        [first, second, legacy, member(after, "unproven")].map(
          (node) => node.lanScopes[0],
        ),
      ).size,
      4,
    );
    assert.ok(
      after.links.some(
        (link) =>
          link.kind === "neighbor" &&
          link.sourceId === first.nodeId &&
          link.targetId === second.nodeId,
      ),
    );
    await send({
      observerId: "first",
      envelopeId: "late",
      collectorId: "network",
      collectorVersion: "1",
      observedAt: now + 500,
      leaseMs: 60_000,
      output: {
        attributes: { "sys.name": "first" },
        topology: {
          anchors: ["overlay:first"],
          neighbors: [{ anchors: ["overlay:second"] }],
          lanInterfaces: [
            {
              interface: "eth0",
              address: "10.0.0.10",
              cidr: "10.0.0.0/24",
              gatewayIp: "10.0.0.1",
              neighbors: [["10.0.0.1", "02:00:00:00:00:01"]],
            },
          ],
        },
      },
    });
    const middle = await graph(now + 500);
    assert.equal(
      member(middle, "first").lanScopes[0],
      member(middle, "second").lanScopes[0],
    );
    assert.deepEqual(await graph(now + 1000), after);
    assert.deepEqual(await graph(now), before);
  });
});

void it("validates query parameters after authentication on identity, addresses, and claims endpoints", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    for (const [path, status, code] of [
      ["/api/nodes/n00000001/identity?typo=1", 400, "invalid_query"],
      ["/api/nodes/n00000001/identity?at=0&at=1", 400, "invalid_query"],
      ["/api/nodes/n00000001/identity?at=bad", 400, "invalid_observation_time"],
      ["/api/nodes/absent/identity?at=0", 404, "node_not_found"],
      ["/api/nodes/n00000001/addresses?typo=1", 400, "invalid_query"],
      ["/api/nodes/n00000001/addresses?scope=vpn", 400, "invalid_query"],
      ["/api/nodes/n00000001/addresses?role=peer", 400, "invalid_query"],
      [
        "/api/nodes/n00000001/addresses?at=1.5",
        400,
        "invalid_observation_time",
      ],
      ["/api/nodes/absent/addresses?at=0", 404, "node_not_found"],
      ["/api/topology/claims?typo=1", 400, "invalid_query"],
      ["/api/topology/claims?observer=", 400, "invalid_query"],
      ["/api/topology/claims?collector=", 400, "invalid_query"],
      ["/api/topology/claims?envelopeId=", 400, "invalid_query"],
      ["/api/topology/claims?at=bad", 400, "invalid_observation_time"],
    ] as const) {
      const anonymous = await fetch(new URL(path, world.url));
      assert.equal(anonymous.status, 401, path);
      assert.deepEqual(await anonymous.json(), { code: "unauthorized" });

      const response = await request(path);
      assert.equal(response.status, status, path);
      assert.deepEqual(await response.json(), { code });
    }
  });
});

void it("queries topology claims by observer, collector, envelopeId, and observation time", async () => {
  const [net1, net2] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:network",
  });
  const ts1 = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:tailscale",
  }).find(
    (s) =>
      s.observedAt > net1!.observedAt &&
      s.observedAt < net1!.observedAt + net1!.leaseMs,
  );
  assert.ok(net1 && net2 && ts1);

  await (
    await createTestWorld({ now: net1.observedAt })
  ).run(async (world) => {
    const send = archivedObserver(world);
    await send(net1);
    await send(ts1);
    const request = centerRequest(world);

    const nasIdentity = nodeIdentityResponseSchema.parse(
      await (await request("/api/nodes/nas/identity")).json(),
    );

    const activeClaims = topologyClaimsResponseSchema.parse(
      await (await request(`/api/topology/claims?at=${ts1.observedAt}`)).json(),
    );
    assert.equal(activeClaims.claims.length, 2);
    assertNoLayoutCoords(activeClaims);

    const netClaim = activeClaims.claims.find(
      (c) => c.collectorId === "builtin:network",
    );
    assert.deepEqual(netClaim, {
      observerId: "nas",
      nodeId: nasIdentity.nodeId,
      collectorId: "builtin:network",
      collectorVersion: net1.collectorVersion,
      envelopeId: net1.envelopeId,
      validFrom: net1.observedAt,
      validTo: net1.observedAt + net1.leaseMs,
      provenance: {
        observerId: "nas",
        collectorId: "builtin:network",
        collectorVersion: net1.collectorVersion,
        observedAt: net1.observedAt,
      },
      topology: net1.output.topology,
    });

    // Supersede net1 with net2 before net1's original lease expires.
    const replaceAt = ts1.observedAt + 100;
    const replacement: ObservationEnvelope = {
      ...structuredClone(net2),
      observedAt: replaceAt,
      envelopeId: "net-replacement",
    };
    await send(replacement);

    const afterSupersede = topologyClaimsResponseSchema.parse(
      await (
        await request(
          `/api/topology/claims?at=${replaceAt}&observer=nas&collector=builtin:network`,
        )
      ).json(),
    );
    assert.deepEqual(
      afterSupersede.claims.map((c) => c.envelopeId),
      ["net-replacement"],
    );

    // Querying net1 by envelopeId alone still returns its shortened lease [net1.observedAt, replaceAt].
    const oldByEnvelope = topologyClaimsResponseSchema.parse(
      await (
        await request(
          `/api/topology/claims?envelopeId=${encodeURIComponent(net1.envelopeId)}`,
        )
      ).json(),
    );
    assert.equal(oldByEnvelope.claims.length, 1);
    assert.equal(oldByEnvelope.claims[0]?.validFrom, net1.observedAt);
    assert.equal(oldByEnvelope.claims[0]?.validTo, replaceAt);
    assert.equal(
      oldByEnvelope.claims[0]?.provenance.collectorVersion,
      net1.collectorVersion,
    );

    // Past all leases: active claims are empty, while envelope lookup still resolves.
    const expiredAt =
      Math.max(ts1.observedAt + ts1.leaseMs, replaceAt + replacement.leaseMs) +
      1;
    const expired = topologyClaimsResponseSchema.parse(
      await (await request(`/api/topology/claims?at=${expiredAt}`)).json(),
    );
    assert.deepEqual(expired, { at: expiredAt, claims: [] });

    const missingEnvelope = topologyClaimsResponseSchema.parse(
      await (
        await request("/api/topology/claims?envelopeId=unknown-envelope")
      ).json(),
    );
    assert.deepEqual(missingEnvelope.claims, []);
    await world.restart();
    const persisted = topologyClaimsResponseSchema.parse(
      await (
        await centerRequest(world)(
          `/api/topology/claims?envelopeId=${net1.envelopeId}`,
        )
      ).json(),
    );
    assert.equal(persisted.claims[0]?.collectorVersion, net1.collectorVersion);
  });
});

void it("resolves node identity aliases, addresses, lifecycles, and retirement snapshots without running probes, alerts, or lenses", async () => {
  const logs: CenterLogEvent[] = [];
  const [nasNet] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:network",
  });
  const [nasTs] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:tailscale",
  });
  const [laptopSys] = readScenarioSamples("hybrid-home", {
    observerId: "laptop",
    collectorId: "builtin:system",
  });
  const [laptopTs] = readScenarioSamples("hybrid-home", {
    observerId: "laptop",
    collectorId: "builtin:tailscale",
  });
  const [routerSys] = readScenarioSamples("hybrid-home", {
    observerId: "router",
    collectorId: "builtin:system",
  });
  const [proxy2Egress] = readScenarioSamples("hybrid-home", {
    observerId: "proxy-2",
    collectorId: "cloud-egress",
  });
  const [proxy2Net] = readScenarioSamples("hybrid-home", {
    observerId: "proxy-2",
    collectorId: "builtin:network",
  });
  assert.ok(
    nasNet &&
      nasTs &&
      laptopSys &&
      laptopTs &&
      routerSys &&
      proxy2Egress &&
      proxy2Net,
  );

  const t0 = Math.min(
    nasTs.observedAt,
    nasNet.observedAt,
    routerSys.observedAt,
    proxy2Egress.observedAt,
  );
  await (
    await createTestWorld({
      now: t0,
      log: (event) => logs.push(event),
    })
  ).run(async (world) => {
    const send = archivedObserver(world);
    const request = centerRequest(world);

    // 1. Discover laptop as neighbor via nasTs, then enroll laptop first with system (no anchors),
    //    and finally promote laptopTs (merged alias!).
    await send(nasTs);
    await send(nasNet);
    const beforeEnrol = await (await request("/api/nodes")).json();
    const laptopNeighbor = beforeEnrol.nodes.find(
      (n: { title: string }) => n.title === "laptop",
    );
    assert.ok(laptopNeighbor);
    assert.equal(laptopNeighbor.claimAuthority, "neighbor");

    await send(laptopSys);
    const sysOnly = await (await request("/api/nodes")).json();
    const tempLaptop = sysOnly.nodes.find(
      (n: { nodeId: string; claimAuthority: string }) =>
        !beforeEnrol.nodes.some(
          (prev: { nodeId: string }) => prev.nodeId === n.nodeId,
        ) && n.claimAuthority === "self",
    );
    assert.ok(tempLaptop, "System-only enrollment creates a temporary node ID");

    // Promote laptopTs -> merges tempLaptop.nodeId as alias_of laptopNeighbor.nodeId.
    await send(laptopTs);
    await send(routerSys);
    await send(proxy2Net);
    await send(proxy2Egress);

    // Install throwing probe and throwing lens to prove identity & address endpoints run 0 sandboxes.
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const push = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "probes/boom.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Boom",
  source: "nas",
  ttlSeconds: 60,
  evaluate(ctx) {
    if (Date.parse(ctx.at) > ${world.clock.now()}) throw new Error("probe must not run");
    return ctx.up();
  },
} satisfies ProbeDefinition;`,
        "lenses/boom.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "boom",
  title: "Boom",
  project(ctx) {
    if (Date.parse(ctx.at) > ${world.clock.now()}) throw new Error("lens must not run");
    return ctx.notApplicable();
  },
} satisfies LensDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());
    world.clock.advance(50);
    const evalsBefore = logs.filter(
      (e) => e.event === "probe_evaluation",
    ).length;
    const lensErrsBefore = logs.filter(
      (e) =>
        e.event === "internal_error" &&
        e.errorCode === "lens_projection_failed",
    ).length;

    // Resolve by canonical ID, merged n0000000X alias, observerId, title, and identityAnchor.
    const laptopAnchor = laptopTs.output.topology!.anchors![0]!;
    for (const alias of [
      laptopNeighbor.nodeId,
      tempLaptop.nodeId,
      "laptop",
      laptopAnchor,
    ]) {
      const identity = nodeIdentityResponseSchema.parse(
        await (
          await request(`/api/nodes/${encodeURIComponent(alias)}/identity`)
        ).json(),
      );
      assert.equal(identity.nodeId, laptopNeighbor.nodeId);
      assert.equal(identity.requestedId, alias);
      assert.equal(identity.lifecycle, "ephemeral");
      assert.equal(identity.claimAuthority, "self");
      assert.equal(identity.observerId, "laptop");
      assert.equal(identity.identityAnchor, laptopAnchor);
      assert.equal(identity.retiredAt, undefined);
      assert.equal(identity.snapshotAt, undefined);
      assertNoLayoutCoords(identity);
    }

    // Addresses filtering by scope & role on proxy-2 (owned global/lan + egress global).
    const allProxy2 = nodeAddressesResponseSchema.parse(
      await (await request("/api/nodes/proxy-2/addresses")).json(),
    );
    assert.ok(
      allProxy2.addresses.some(
        (a) => a.address === "198.51.100.11" && a.addressRole === "egress",
      ),
    );
    const egressOnly = nodeAddressesResponseSchema.parse(
      await (await request("/api/nodes/proxy-2/addresses?role=egress")).json(),
    );
    assert.deepEqual(
      egressOnly.addresses.map((a) => a.address),
      ["198.51.100.11"],
    );
    const lanOwned = nodeAddressesResponseSchema.parse(
      await (
        await request("/api/nodes/proxy-2/addresses?scope=lan&role=owned")
      ).json(),
    );
    assert.deepEqual(
      lanOwned.addresses.map((a) => a.address),
      ["10.12.0.11"],
    );

    // Zero probes and zero lenses ran during identity & address queries.
    assert.equal(
      logs.filter((e) => e.event === "probe_evaluation").length,
      evalsBefore,
    );
    assert.equal(
      logs.filter(
        (e) =>
          e.event === "internal_error" &&
          e.errorCode === "lens_projection_failed",
      ).length,
      lensErrsBefore,
    );

    // Put guardrail on an unmanaged neighbor (switch or phone) and retire it after lease expiry
    // to verify distinct snapshotAt < retiredAt < at and rebindTo transaction!
    const preRetire = world.clock.now();
    const { nodes: liveNodes } = await (await request("/api/nodes")).json();
    const nasNode = liveNodes.find((n: { title: string }) => n.title === "nas");
    const unmanagedPeer = liveNodes.find(
      (n: { claimAuthority: string }) => n.claimAuthority === "neighbor",
    );
    assert.ok(nasNode && unmanagedPeer);

    const peerGuardrail = {
      name: "Edge Switch",
      role: "L2 switch",
      pointer: ["Check port 1"],
      taboo: ["Do not reset VLANs"],
    };
    assert.equal(
      (
        await request(
          `/api/nodes/${unmanagedPeer.nodeId}/guardrail`,
          "PUT",
          peerGuardrail,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await request("/api/cases", "POST", {
          caseId: "retire-case",
          title: "Switch flap",
          verdict: "Tracing port",
          nodeIds: [unmanagedPeer.nodeId],
        })
      ).status,
      201,
    );

    const peerIdentityLive = nodeIdentityResponseSchema.parse(
      await (
        await request(`/api/nodes/${unmanagedPeer.nodeId}/identity`)
      ).json(),
    );
    assert.equal(peerIdentityLive.guardrailScope, "current");
    assert.equal(peerIdentityLive.title, "Edge Switch");
    assert.equal(peerIdentityLive.role, "L2 switch");

    // Expire laptop (ephemeral) and retire unmanagedPeer with rebindTo = nasNode.nodeId.
    world.clock.advance(100);
    const retiredAt = world.clock.now();
    const retireRes = await request(
      `/api/nodes/${unmanagedPeer.nodeId}/retire`,
      "POST",
      { rebindTo: nasNode.nodeId },
    );
    assert.equal(retireRes.status, 200);
    assert.deepEqual(await retireRes.json(), {
      nodeId: unmanagedPeer.nodeId,
      retiredAt,
      rebindTo: nasNode.nodeId,
    });

    const evalsBeforeRetiredRead = logs.filter(
      (e) => e.event === "probe_evaluation",
    ).length;
    const lensErrsBeforeRetiredRead = logs.filter(
      (e) =>
        e.event === "internal_error" &&
        e.errorCode === "lens_projection_failed",
    ).length;

    const queryAfterRetire = world.clock.advance(250);
    const retiredIdentity = nodeIdentityResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${unmanagedPeer.nodeId}/identity?at=${queryAfterRetire}`,
        )
      ).json(),
    );
    assert.equal(retiredIdentity.at, queryAfterRetire);
    assert.equal(retiredIdentity.retiredAt, retiredAt);
    assert.equal(retiredIdentity.snapshotAt, retiredAt);
    assert.equal(retiredIdentity.lifecycle, "retired");
    assert.equal(retiredIdentity.title, "Edge Switch");
    assert.equal(retiredIdentity.guardrailScope, undefined);

    // Historical query before retirement shows active pre-retirement identity without retiredAt/snapshotAt.
    const beforeRetireIdentity = nodeIdentityResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${unmanagedPeer.nodeId}/identity?at=${preRetire}`,
        )
      ).json(),
    );
    assert.equal(beforeRetireIdentity.at, preRetire);
    assert.equal(beforeRetireIdentity.lifecycle, "alwaysOn");
    assert.equal(beforeRetireIdentity.retiredAt, undefined);
    assert.equal(beforeRetireIdentity.snapshotAt, undefined);

    // Rebound guardrail and case moved to nasNode.
    assert.deepEqual(
      await (await request(`/api/nodes/${nasNode.nodeId}/guardrail`)).json(),
      peerGuardrail,
    );
    assert.deepEqual(
      (await (await request("/api/cases/retire-case")).json()).nodeIds,
      [nasNode.nodeId],
    );

    // Zero probes and zero lenses ran during retired and historical identity queries.
    assert.equal(
      logs.filter((e) => e.event === "probe_evaluation").length,
      evalsBeforeRetiredRead,
    );
    assert.equal(
      logs.filter(
        (e) =>
          e.event === "internal_error" &&
          e.errorCode === "lens_projection_failed",
      ).length,
      lensErrsBeforeRetiredRead,
    );
  });
});

void it("distinguishes snapshotAt, retiredAt, and at when retiring an expired unreferenced neighbor", async () => {
  const [nasTs] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:tailscale",
  });
  assert.ok(nasTs?.leaseMs);
  await (
    await createTestWorld({ now: nasTs.observedAt })
  ).run(async (world) => {
    await archivedObserver(world)(nasTs);
    const request = centerRequest(world);
    const { nodes } = await (await request("/api/nodes")).json();
    const peer = nodes.find(
      (n: { claimAuthority: string }) => n.claimAuthority === "neighbor",
    );
    assert.ok(peer);
    const peerAddrsBefore = nodeAddressesResponseSchema.parse(
      await (await request(`/api/nodes/${peer.nodeId}/addresses`)).json(),
    );

    // Let nasTs lease expire without referencing peer, then retire later.
    world.clock.advance(nasTs.leaseMs + 100);
    const retiredAt = world.clock.now();
    assert.equal(
      (await request(`/api/nodes/${peer.nodeId}/retire`, "POST", {})).status,
      200,
    );
    const at = world.clock.advance(500);

    const idRes = nodeIdentityResponseSchema.parse(
      await (
        await request(`/api/nodes/${peer.nodeId}/identity?at=${at}`)
      ).json(),
    );
    assert.equal(idRes.at, at);
    assert.equal(idRes.retiredAt, retiredAt);
    assert.equal(idRes.snapshotAt, nasTs.observedAt);
    assert.equal(idRes.lifecycle, "retired");
    assert.ok(idRes.snapshotAt < idRes.retiredAt && idRes.retiredAt < idRes.at);

    const addrRes = nodeAddressesResponseSchema.parse(
      await (
        await request(`/api/nodes/${peer.nodeId}/addresses?at=${at}`)
      ).json(),
    );
    assert.equal(addrRes.at, at);
    assert.equal(addrRes.retiredAt, retiredAt);
    assert.equal(addrRes.snapshotAt, nasTs.observedAt);
    assert.deepEqual(addrRes.addresses, peerAddrsBefore.addresses);

    // Retired node disappears from active directory while historical query before expiry stays active.
    assert.equal(
      (await (await request("/api/nodes")).json()).nodes.some(
        (n: { nodeId: string }) => n.nodeId === peer.nodeId,
      ),
      false,
    );
    const activeBeforeExpiry = nodeIdentityResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${peer.nodeId}/identity?at=${nasTs.observedAt}`,
        )
      ).json(),
    );
    assert.equal(activeBeforeExpiry.lifecycle, "alwaysOn");
    assert.equal(activeBeforeExpiry.retiredAt, undefined);
  });
});

void it("exposes parentId in node identity on all-in-one host-guest topology", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    await loadNetworkScenario(world, "all-in-one");
    const request = centerRequest(world);
    const host = nodeIdentityResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${encodeURIComponent("Virtualization host")}/identity`,
        )
      ).json(),
    );
    const router = nodeIdentityResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${encodeURIComponent("Virtual router")}/identity`,
        )
      ).json(),
    );
    assert.equal(router.parentId, host.nodeId);
  });
});

void it("validates scopes and address-owner queries after authentication", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    for (const [path, status, code] of [
      ["/api/topology/scopes?typo=1", 400, "invalid_query"],
      ["/api/topology/scopes?at=bad", 400, "invalid_observation_time"],
      ["/api/topology/scopes/global?typo=1", 400, "invalid_query"],
      ["/api/topology/scopes/global?at=bad", 400, "invalid_observation_time"],
      ["/api/topology/scopes/global?at=0", 404, "scope_not_found"],
      ["/api/topology/address-owner?scopeKey=global", 400, "invalid_query"],
      ["/api/topology/address-owner?address=192.0.2.1", 400, "invalid_query"],
      [
        "/api/topology/address-owner?scopeKey=&address=192.0.2.1",
        400,
        "invalid_query",
      ],
      [
        "/api/topology/address-owner?scopeKey=global&address=not%20an%20ip",
        400,
        "invalid_address",
      ],
      [
        "/api/topology/address-owner?scopeKey=global&address=192.0.2.1&at=bad",
        400,
        "invalid_observation_time",
      ],
    ] as const) {
      const anonymous = await fetch(new URL(path, world.url));
      assert.equal(anonymous.status, 401, path);
      assert.deepEqual(await anonymous.json(), { code: "unauthorized" });

      const response = await request(path);
      assert.equal(response.status, status, path);
      assert.deepEqual(await response.json(), { code });
    }
  });
});

void it("reads global, lan, and host scopes and isolates identical addresses across separate domains", async () => {
  const logs: CenterLogEvent[] = [];
  await (
    await createTestWorld({ log: (e) => logs.push(e) })
  ).run(async (world) => {
    const at = await loadHighCardinalityNetwork(world);
    const request = centerRequest(world);
    const evalsBefore = logs.filter(
      (e) => e.event === "probe_evaluation",
    ).length;

    const scopesRes = topologyScopesResponseSchema.parse(
      await (await request(`/api/topology/scopes?at=${at}`)).json(),
    );
    assertNoLayoutCoords(scopesRes);
    const globalScope = scopesRes.scopes.find((s) => s.scope === "global");
    const lanScopes = scopesRes.scopes.filter((s) => s.scope === "lan");
    const hostScopes = scopesRes.scopes.filter((s) => s.scope === "host");
    assert.ok(globalScope && lanScopes.length >= 2 && hostScopes.length >= 1);

    const globalDetail = topologyScopeDetailSchema.parse(
      await (await request(`/api/topology/scopes/global?at=${at}`)).json(),
    );
    assert.equal(globalDetail.scope, "global");
    assert.ok(globalDetail.nodes.length >= 1);
    assert.ok(
      globalDetail.nodes.every((n) =>
        n.addresses.every((a) => a.scopeKey === "global"),
      ),
    );
    // High-cardinality network includes nas-duplicate colliding with nas-1 on global Tailscale addresses.
    assert.ok(
      globalDetail.conflicts.some(
        (c) => c.kind === "address" && c.address === "100.64.16.1",
      ),
    );

    // Same 192.168.10.0/24 site pattern cloned across sites 1 and 2 has distinct LAN scopeKeys and distinct owners.
    const site1Nas = nodeIdentityResponseSchema.parse(
      await (await request(`/api/nodes/nas-1/identity?at=${at}`)).json(),
    );
    const site2Nas = nodeIdentityResponseSchema.parse(
      await (await request(`/api/nodes/nas-2/identity?at=${at}`)).json(),
    );
    const site1Addrs = nodeAddressesResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${site1Nas.nodeId}/addresses?at=${at}&scope=lan`,
        )
      ).json(),
    );
    const site2Addrs = nodeAddressesResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${site2Nas.nodeId}/addresses?at=${at}&scope=lan`,
        )
      ).json(),
    );
    const s1Lan = site1Addrs.addresses[0]!;
    const s2Lan = site2Addrs.addresses[0]!;
    assert.notEqual(s1Lan.scopeKey, s2Lan.scopeKey);

    const owner1 = addressOwnerResponseSchema.parse(
      await (
        await request(
          `/api/topology/address-owner?at=${at}&scopeKey=${encodeURIComponent(s1Lan.scopeKey)}&address=${encodeURIComponent(s1Lan.address)}`,
        )
      ).json(),
    );
    assert.equal(owner1.status, "owned");
    assert.deepEqual(
      owner1.owners.map((o) => o.nodeId),
      [site1Nas.nodeId],
    );

    // Querying site1's address in site2's scopeKey is unowned (disjoint broadcast domains).
    const crossScope = addressOwnerResponseSchema.parse(
      await (
        await request(
          `/api/topology/address-owner?at=${at}&scopeKey=${encodeURIComponent(s2Lan.scopeKey)}&address=${encodeURIComponent(s1Lan.address)}`,
        )
      ).json(),
    );
    assert.equal(crossScope.status, "unowned");
    assert.deepEqual(crossScope.owners, []);

    // Host scope lookup returns its single owner without leaking LAN addresses.
    const hostDetail = topologyScopeDetailSchema.parse(
      await (
        await request(
          `/api/topology/scopes/${encodeURIComponent(hostScopes[0]!.scopeKey)}?at=${at}`,
        )
      ).json(),
    );
    assert.equal(hostDetail.scope, "host");
    assert.equal(hostDetail.nodes.length, 1);

    // Zero probe sandboxes ran during scopes and address-owner queries.
    assert.equal(
      logs.filter((e) => e.event === "probe_evaluation").length,
      evalsBefore,
    );

    // All three topology conflict kinds (address, anchor, parent) are separately visible across nodes and claims.
    const topoAll = await (
      await request(`/api/topology?at=${at}&include=status,probeLinks`)
    ).json();
    const conflictKinds = new Set(
      topoAll.nodes.flatMap((n: { topologyConflicts: { kind: string }[] }) =>
        n.topologyConflicts.map((c) => c.kind),
      ),
    );
    assert.deepEqual(conflictKinds, new Set(["address", "anchor", "parent"]));

    const anchorConflictNodes = topoAll.nodes.filter(
      (n: { topologyConflicts: { kind: string }[] }) =>
        n.topologyConflicts.some((c) => c.kind === "anchor"),
    );
    assert.equal(anchorConflictNodes.length, 2);
    const parentConflictNodes = topoAll.nodes.filter(
      (n: { topologyConflicts: { kind: string }[] }) =>
        n.topologyConflicts.some((c) => c.kind === "parent"),
    );
    assert.ok(parentConflictNodes.length >= 2);
    for (const n of parentConflictNodes) {
      const id = nodeIdentityResponseSchema.parse(
        await (
          await request(`/api/nodes/${n.nodeId}/identity?at=${at}`)
        ).json(),
      );
      assert.equal(id.parentId, undefined);
    }

    // Links endpoints on high-cardinality: kind=network runs 0 probes; single probe:<id> runs only 1 probe!
    const evalsBeforeNetLinks = logs.filter(
      (e) => e.event === "probe_evaluation",
    ).length;
    const networkLinks = topologyLinksResponseSchema.parse(
      await (await request(`/api/topology/links?at=${at}&kind=network`)).json(),
    );
    assert.ok(
      networkLinks.links.some((l) => l.kind === "gateway") &&
        networkLinks.links.some((l) => l.kind === "neighbor"),
    );
    assert.equal(
      networkLinks.links.some((l) => l.kind === "probe"),
      false,
    );
    assert.equal(
      logs.filter((e) => e.event === "probe_evaluation").length,
      evalsBeforeNetLinks,
    );

    const firstCross = topoAll.probeLinks[0];
    assert.ok(firstCross);
    const singleProbeLink = topologyLinkDetailResponseSchema.parse(
      await (
        await request(
          `/api/topology/links/${encodeURIComponent(firstCross.linkId)}?at=${at}`,
        )
      ).json(),
    );
    assert.equal(singleProbeLink.link.kind, "probe");
    assert.equal(singleProbeLink.link.linkId, firstCross.linkId);
    // Reused from SnapshotCache populated by /api/topology?include=status,probeLinks at the same timestamp.
    assert.equal(
      logs.filter((e) => e.event === "probe_evaluation").length,
      evalsBeforeNetLinks,
    );
  });
});

void it("validates topology links query parameters and 404 semantics after authentication", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    for (const [path, status, code] of [
      ["/api/topology/links?typo=1", 400, "invalid_query"],
      ["/api/topology/links?kind=invalid", 400, "invalid_query"],
      ["/api/topology/links?kind=", 400, "invalid_query"],
      ["/api/topology/links?node=", 400, "invalid_query"],
      ["/api/topology/links?at=bad", 400, "invalid_observation_time"],
      ["/api/topology/links/absent?typo=1", 400, "invalid_query"],
      ["/api/topology/links/absent?at=bad", 400, "invalid_observation_time"],
      ["/api/topology/links/absent?at=0", 404, "link_not_found"],
      ["/api/topology/links/probe%3Aabsent?at=0", 404, "link_not_found"],
      ["/api/topology/links/probe%3A..%2Fbad?at=0", 404, "link_not_found"],
    ] as const) {
      const anonymous = await fetch(new URL(path, world.url));
      assert.equal(anonymous.status, 401, path);
      assert.deepEqual(await anonymous.json(), { code: "unauthorized" });

      const response = await request(path);
      assert.equal(response.status, status, path);
      assert.deepEqual(await response.json(), { code });
    }
  });
});

void it("distinguishes gateway, neighbor, and probe links including evaluated, failed, and insufficient single-link reads", async () => {
  const logs: CenterLogEvent[] = [];
  const [proxy1Net] = readScenarioSamples("hybrid-home", {
    observerId: "proxy-1",
    collectorId: "builtin:network",
  });
  const [proxy1Ts] = readScenarioSamples("hybrid-home", {
    observerId: "proxy-1",
    collectorId: "builtin:tailscale",
  });
  const [proxy2Net] = readScenarioSamples("hybrid-home", {
    observerId: "proxy-2",
    collectorId: "builtin:network",
  });
  const [proxy2Sys] = readScenarioSamples("hybrid-home", {
    observerId: "proxy-2",
    collectorId: "builtin:system",
  });
  const [nasTs] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:tailscale",
  });
  const [nasSys] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:system",
  });
  assert.ok(proxy1Net && proxy1Ts && proxy2Net && proxy2Sys && nasTs && nasSys);
  const startAt = Math.min(
    proxy1Net.observedAt,
    proxy1Ts.observedAt,
    proxy2Net.observedAt,
    proxy2Sys.observedAt,
    nasTs.observedAt,
    nasSys.observedAt,
  );

  await (
    await createTestWorld({ now: startAt, log: (e) => logs.push(e) })
  ).run(async (world) => {
    const send = archivedObserver(world);
    for (const s of [
      proxy1Net,
      proxy1Ts,
      proxy2Net,
      proxy2Sys,
      nasTs,
      nasSys,
    ].sort((a, b) => a.observedAt - b.observedAt)) {
      await send(s);
    }
    const request = centerRequest(world);

    // Advance past failAt while leases are still valid.
    const activeAt = world.clock.advance(10);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    // Push at pre-fail time first so cross-fail passes preview during push.
    const push = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "probes/self-only.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Self only",
  source: "nas",
  ttlSeconds: 600,
  evaluate(ctx) {
    if (Date.parse(ctx.at) > ${activeAt}) throw new Error("self probe must not run for network or single link");
    return ctx.up();
  },
} satisfies ProbeDefinition;`,
        "probes/cross-ok.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Cross OK",
  source: "proxy-1",
  target: { node: "proxy-2" },
  ttlSeconds: 600,
  evaluate(ctx) { return ctx.up({ value: "ok" }); },
} satisfies ProbeDefinition;`,
        "probes/cross-metric.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Cross Metric",
  source: "nas",
  target: { node: "proxy-2" },
  ttlSeconds: 600,
  evaluate(ctx) {
    return ctx.self.metric("sys.uptime_seconds") >= 0 ? ctx.up({ value: "metric-ok" }) : ctx.down({ value: "bad" });
  },
} satisfies ProbeDefinition;`,
        "probes/cross-fail.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Cross Fail",
  source: "proxy-2",
  target: { node: "nas" },
  ttlSeconds: 600,
  evaluate(ctx) {
    if (Date.parse(ctx.at) > ${activeAt}) throw new Error("cross probe boom");
    return ctx.up({ value: "ok-before" });
  },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    const failQueryAt = world.clock.advance(50);
    const evalsBefore = logs.filter(
      (e) => e.event === "probe_evaluation",
    ).length;

    // kind=gateway, neighbor, network must execute 0 probe sandboxes.
    const gwLinks = topologyLinksResponseSchema.parse(
      await (
        await request(`/api/topology/links?at=${failQueryAt}&kind=gateway`)
      ).json(),
    );
    assert.equal(gwLinks.links.length, 2);
    assert.ok(gwLinks.links.every((l) => l.kind === "gateway"));

    const nbLinks = topologyLinksResponseSchema.parse(
      await (
        await request(`/api/topology/links?at=${failQueryAt}&kind=neighbor`)
      ).json(),
    );
    assert.ok(nbLinks.links.length >= 1);
    assert.ok(nbLinks.links.every((l) => l.kind === "neighbor"));

    const netLinks = topologyLinksResponseSchema.parse(
      await (
        await request(`/api/topology/links?at=${failQueryAt}&kind=network`)
      ).json(),
    );
    assert.equal(
      netLinks.links.length,
      gwLinks.links.length + nbLinks.links.length,
    );

    // Single network link lookup also executes 0 probe sandboxes.
    const singleGw = topologyLinkDetailResponseSchema.parse(
      await (
        await request(
          `/api/topology/links/${encodeURIComponent(gwLinks.links[0]!.linkId)}?at=${failQueryAt}`,
        )
      ).json(),
    );
    assert.deepEqual(singleGw.link, gwLinks.links[0]);
    assert.equal(
      logs.filter((e) => e.event === "probe_evaluation").length,
      evalsBefore,
    );

    // Self-only probe is NOT a cross-node link; evaluating the probe bundle for probe: links caches all 4 probes at failQueryAt.
    const selfLink = await request(
      `/api/topology/links/${encodeURIComponent("probe:self-only")}?at=${failQueryAt}`,
    );
    assert.equal(selfLink.status, 404);
    assert.deepEqual(await selfLink.json(), { code: "link_not_found" });
    assert.equal(
      logs.filter((e) => e.event === "probe_evaluation").length,
      evalsBefore + 4,
    );

    // Subsequent single probe:<id> and ?node= lookups reuse the cached bundle with 0 additional probe runs.
    const okLink = topologyLinkDetailResponseSchema.parse(
      await (
        await request(
          `/api/topology/links/${encodeURIComponent("probe:cross-ok")}?at=${failQueryAt}`,
        )
      ).json(),
    );
    assert.equal(okLink.link.kind, "probe");
    if (okLink.link.kind === "probe") {
      assert.equal(okLink.link.status, "evaluated");
      assert.deepEqual(okLink.link.verdict, {
        state: "up",
        reading: { value: "ok" },
      });
    }
    assert.equal(
      logs.filter((e) => e.event === "probe_evaluation").length,
      evalsBefore + 4,
    );

    const failLink = topologyLinkDetailResponseSchema.parse(
      await (
        await request(
          `/api/topology/links/${encodeURIComponent("probe:cross-fail")}?at=${failQueryAt}`,
        )
      ).json(),
    );
    assert.equal(failLink.link.kind, "probe");
    if (failLink.link.kind === "probe") {
      assert.equal(failLink.link.status, "failed");
      assert.equal(failLink.link.errorCode, "probe_evaluation_failed");
      assert.equal(failLink.link.error, "cross probe boom");
    }
    assert.equal(
      logs.filter((e) => e.event === "probe_evaluation").length,
      evalsBefore + 4,
    );

    // Filter links by node=proxy-1 (excludes cross-metric & cross-fail between nas and proxy-2).
    const evalsBeforeProxy1 = logs.filter(
      (e) => e.event === "probe_evaluation",
    ).length;
    const proxy1Links = topologyLinksResponseSchema.parse(
      await (
        await request(
          `/api/topology/links?at=${failQueryAt}&node=${encodeURIComponent("proxy-1")}`,
        )
      ).json(),
    );
    assertNoLayoutCoords(proxy1Links);
    assert.deepEqual(
      proxy1Links.links.filter((l) => l.kind === "probe").map((l) => l.linkId),
      ["probe:cross-ok"],
    );
    assert.ok(proxy1Links.links.some((l) => l.kind === "gateway"));
    assert.equal(
      logs.filter((e) => e.event === "probe_evaluation").length,
      evalsBeforeProxy1,
    );

    // Unknown node filter returns empty links without running probe sandboxes.
    const absentLinks = topologyLinksResponseSchema.parse(
      await (
        await request(`/api/topology/links?at=${failQueryAt}&node=absent`)
      ).json(),
    );
    assert.deepEqual(absentLinks, { at: failQueryAt, links: [] });
    assert.equal(
      logs.filter((e) => e.event === "probe_evaluation").length,
      evalsBeforeProxy1,
    );

    // Advance past 365-day metric retention boundary -> querying cross-metric at activeAt returns insufficient.
    world.clock.advance(rawRetentionMs + 1000);
    const oldMetricLink = topologyLinkDetailResponseSchema.parse(
      await (
        await request(
          `/api/topology/links/${encodeURIComponent("probe:cross-metric")}?at=${activeAt}`,
        )
      ).json(),
    );
    assert.equal(oldMetricLink.link.kind, "probe");
    if (oldMetricLink.link.kind === "probe") {
      assert.equal(oldMetricLink.link.status, "insufficient");
      assert.equal(
        oldMetricLink.link.coverage?.retainedFrom,
        world.clock.now() - rawRetentionMs,
      );
    }
  });
});

void it("tracks VIP handover and split-brain conflicts in bypass-gateway across scope detail and address-owner", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const scenario = await loadNetworkScenario(world, "bypass-gateway");
    const request = centerRequest(world);
    const primary = nodeIdentityResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${encodeURIComponent("Primary router")}/identity`,
        )
      ).json(),
    );
    const bypass = nodeIdentityResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${encodeURIComponent("Bypass router")}/identity`,
        )
      ).json(),
    );
    const scopeKey = primary.lanScopes[0]!;
    assert.ok(scopeKey);

    const tInitial = world.clock.now();
    const initialOwner = addressOwnerResponseSchema.parse(
      await (
        await request(
          `/api/topology/address-owner?at=${tInitial}&scopeKey=${encodeURIComponent(scopeKey)}&address=192.168.2.254`,
        )
      ).json(),
    );
    assert.equal(initialOwner.status, "owned");
    assert.deepEqual(
      initialOwner.owners.map((o) => o.nodeId),
      [primary.nodeId],
    );

    // Phase 2: handoff to Bypass router.
    await scenario.advance();
    const tHandoff = world.clock.now();
    const handoffOwner = addressOwnerResponseSchema.parse(
      await (
        await request(
          `/api/topology/address-owner?at=${tHandoff}&scopeKey=${encodeURIComponent(scopeKey)}&address=192.168.2.254`,
        )
      ).json(),
    );
    assert.equal(handoffOwner.status, "owned");
    assert.deepEqual(
      handoffOwner.owners.map((o) => o.nodeId),
      [bypass.nodeId],
    );

    // Phase 3: conflict (split brain — both routers self-claim 192.168.2.254).
    await scenario.advance();
    const tConflict = world.clock.now();
    const conflictOwner = addressOwnerResponseSchema.parse(
      await (
        await request(
          `/api/topology/address-owner?at=${tConflict}&scopeKey=${encodeURIComponent(scopeKey)}&address=192.168.2.254`,
        )
      ).json(),
    );
    assert.equal(conflictOwner.status, "conflict");
    assert.deepEqual(
      conflictOwner.owners.map((o) => o.nodeId).sort(),
      [primary.nodeId, bypass.nodeId].sort(),
    );
    assert.deepEqual(conflictOwner.conflict, {
      kind: "address",
      address: "192.168.2.254",
      scopeKey,
      nodeIds: [primary.nodeId, bypass.nodeId].sort(),
    });

    const scopeConflict = topologyScopeDetailSchema.parse(
      await (
        await request(
          `/api/topology/scopes/${encodeURIComponent(scopeKey)}?at=${tConflict}`,
        )
      ).json(),
    );
    assert.deepEqual(scopeConflict.conflicts, [conflictOwner.conflict]);

    // Historical replay at tInitial still shows Primary router as sole owner.
    const replayInitial = addressOwnerResponseSchema.parse(
      await (
        await request(
          `/api/topology/address-owner?at=${tInitial}&scopeKey=${encodeURIComponent(scopeKey)}&address=192.168.2.254`,
        )
      ).json(),
    );
    assert.equal(replayInitial.status, "owned");
    assert.deepEqual(
      replayInitial.owners.map((o) => o.nodeId),
      [primary.nodeId],
    );
  });
});

void it("exposes the synthetic address-* VIP target across all node and topology endpoints during a split-brain conflict and shadows it under unique ownership", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const scenario = await loadNetworkScenario(world, "bypass-gateway");
    await loadScenarioContent(world, "bypass-gateway");
    const request = centerRequest(world);

    const primary = nodeIdentityResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${encodeURIComponent("Primary router")}/identity`,
        )
      ).json(),
    );
    const bypass = nodeIdentityResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${encodeURIComponent("Bypass router")}/identity`,
        )
      ).json(),
    );
    const scopeKey = primary.lanScopes[0]!;
    assert.ok(scopeKey);

    const tInitial = world.clock.now();
    await scenario.advance();
    const tHandoff = world.clock.now();
    await scenario.advance();
    const tConflict = world.clock.now();

    // At tConflict, both routers claim 192.168.2.254 so gateway-vip falls back to the synthetic address-* node.
    const conflictExpanded = topologyWithStatusAndProbeLinksSchema.parse(
      await (
        await request(`/api/topology?at=${tConflict}&include=status,probeLinks`)
      ).json(),
    );
    const vipProbeLink = conflictExpanded.probeLinks.find(
      (link) => link.probeId === "gateway-vip",
    );
    assert.ok(vipProbeLink);
    const addressId = vipProbeLink.targetId;
    assert.match(addressId, /^address-/u);
    assert.ok(
      conflictExpanded.nodes.some((node) => node.nodeId === addressId),
      "expected synthetic address-* node in expanded topology during VIP conflict",
    );

    const conflictGraph = topologyGraphSchema.parse(
      await (await request(`/api/topology?at=${tConflict}`)).json(),
    );
    assert.ok(
      conflictGraph.nodes.some((node) => node.nodeId === addressId),
      "expected synthetic address-* node in default topology during VIP conflict",
    );

    const conflictDirectory = nodeDirectoryListSchema.parse(
      await (await request(`/api/nodes?at=${tConflict}`)).json(),
    );
    assert.ok(
      conflictDirectory.nodes.some((node) => node.nodeId === addressId),
      "expected synthetic address-* node in default /api/nodes during VIP conflict",
    );

    // Every single-node endpoint for the synthetic address-* node returns 200 OK at tConflict.
    const detailRes = await request(`/api/nodes/${addressId}?at=${tConflict}`);
    assert.equal(detailRes.status, 200);
    const detail = nodeSurfaceSchema.parse(await detailRes.json());
    assert.equal(detail.nodeId, addressId);

    const statusRes = await request(
      `/api/nodes/${addressId}/status?at=${tConflict}`,
    );
    assert.equal(statusRes.status, 200);
    const status = nodeStatusFullSchema.parse(await statusRes.json());
    assert.equal(status.nodeId, addressId);
    assert.equal(status.onlineState, "unmanaged");
    assert.equal(status.nodeIndicator, "unmanaged");
    assert.deepEqual(status.topologyConflicts, []);

    const guardrailRes = await request(
      `/api/nodes/${addressId}/guardrail?at=${tConflict}`,
    );
    assert.equal(guardrailRes.status, 200);
    assert.deepEqual(await guardrailRes.json(), { pointer: [], taboo: [] });

    const onlineRes = await request(
      `/api/nodes/${addressId}/status?part=online&at=${tConflict}`,
    );
    assert.equal(onlineRes.status, 200);
    const online = nodeStatusOnlineSchema.parse(await onlineRes.json());
    assert.equal(online.nodeId, addressId);
    assert.equal(online.onlineState, "unmanaged");

    const identityRes = await request(
      `/api/nodes/${addressId}/identity?at=${tConflict}`,
    );
    assert.equal(identityRes.status, 200);
    const identity = nodeIdentityResponseSchema.parse(await identityRes.json());
    assert.equal(identity.nodeId, addressId);

    const addressesRes = await request(
      `/api/nodes/${addressId}/addresses?at=${tConflict}`,
    );
    assert.equal(addressesRes.status, 200);
    const addresses = nodeAddressesResponseSchema.parse(
      await addressesRes.json(),
    );
    assert.deepEqual(
      addresses.addresses.map((entry) => ({
        address: entry.address,
        scopeKey: entry.scopeKey,
      })),
      [{ address: "192.168.2.254", scopeKey }],
    );

    const metricsRes = await request(
      `/api/nodes/${addressId}/metrics?at=${tConflict}`,
    );
    assert.equal(metricsRes.status, 200);
    const metrics = nodeMetricsResponseSchema.parse(await metricsRes.json());
    assert.equal(metrics.nodeId, addressId);

    const attrsRes = await request(
      `/api/nodes/${addressId}/attributes?at=${tConflict}`,
    );
    assert.equal(attrsRes.status, 200);
    const attrs = nodeAttributesCatalogSchema.parse(await attrsRes.json());
    assert.equal(attrs.nodeId, addressId);

    // address-owner and scope conflicts must NOT be polluted by the synthetic address-* node.
    const conflictOwner = addressOwnerResponseSchema.parse(
      await (
        await request(
          `/api/topology/address-owner?at=${tConflict}&scopeKey=${encodeURIComponent(scopeKey)}&address=192.168.2.254`,
        )
      ).json(),
    );
    assert.equal(conflictOwner.status, "conflict");
    assert.deepEqual(
      conflictOwner.owners.map((o) => o.nodeId).sort(),
      [primary.nodeId, bypass.nodeId].sort(),
    );
    assert.deepEqual(conflictOwner.conflict, {
      kind: "address",
      address: "192.168.2.254",
      scopeKey,
      nodeIds: [primary.nodeId, bypass.nodeId].sort(),
    });

    const scopeConflict = topologyScopeDetailSchema.parse(
      await (
        await request(
          `/api/topology/scopes/${encodeURIComponent(scopeKey)}?at=${tConflict}`,
        )
      ).json(),
    );
    assert.deepEqual(scopeConflict.conflicts, [conflictOwner.conflict]);

    // At tInitial and tHandoff (unique owner), the synthetic address-* node is shadowed.
    for (const [at, expectedOwnerId] of [
      [tInitial, primary.nodeId],
      [tHandoff, bypass.nodeId],
    ] as const) {
      const expanded = topologyWithStatusAndProbeLinksSchema.parse(
        await (
          await request(`/api/topology?at=${at}&include=status,probeLinks`)
        ).json(),
      );
      assert.equal(
        expanded.probeLinks.find((link) => link.probeId === "gateway-vip")
          ?.targetId,
        expectedOwnerId,
      );
      assert.equal(
        expanded.nodes.some((node) => node.nodeId === addressId),
        false,
      );

      const narrowTopo = topologyGraphSchema.parse(
        await (await request(`/api/topology?at=${at}`)).json(),
      );
      assert.equal(
        narrowTopo.nodes.some((node) => node.nodeId === addressId),
        false,
      );

      const narrowDir = nodeDirectoryListSchema.parse(
        await (await request(`/api/nodes?at=${at}`)).json(),
      );
      assert.equal(
        narrowDir.nodes.some((node) => node.nodeId === addressId),
        false,
      );

      const shadowedDetail = await request(`/api/nodes/${addressId}?at=${at}`);
      assert.equal(shadowedDetail.status, 404);
      assert.deepEqual(await shadowedDetail.json(), { code: "node_not_found" });

      const shadowedGuardrail = await request(
        `/api/nodes/${addressId}/guardrail?at=${at}`,
      );
      assert.equal(shadowedGuardrail.status, 404);
      assert.deepEqual(await shadowedGuardrail.json(), {
        code: "node_not_found",
      });
    }
  });
});

void it("hides an unreferenced address-* VIP target once its probe source is retired", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const scenario = await loadNetworkScenario(world, "bypass-gateway");
    await loadScenarioContent(world, "bypass-gateway");
    const request = centerRequest(world);

    const primary = nodeIdentityResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${encodeURIComponent("Primary router")}/identity`,
        )
      ).json(),
    );
    const client = nodeIdentityResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${encodeURIComponent("Primary client")}/identity`,
        )
      ).json(),
    );
    const scopeKey = primary.lanScopes[0]!;

    await scenario.advance();
    await scenario.advance();
    const tConflict = world.clock.now();

    const conflictExpanded = topologyWithStatusAndProbeLinksSchema.parse(
      await (
        await request(`/api/topology?at=${tConflict}&include=status,probeLinks`)
      ).json(),
    );
    const addressId = conflictExpanded.probeLinks.find(
      (link) => link.probeId === "gateway-vip",
    )?.targetId;
    assert.ok(addressId?.startsWith("address-"));

    // Retire the probe's source node while the VIP conflict is still active.
    const tSourceRetired = world.clock.advance(10);
    const retireSourceRes = await request(
      `/api/nodes/${client.nodeId}/retire`,
      "POST",
      {},
    );
    assert.equal(retireSourceRes.status, 200);

    const conflictStillActive = addressOwnerResponseSchema.parse(
      await (
        await request(
          `/api/topology/address-owner?at=${tSourceRetired}&scopeKey=${encodeURIComponent(scopeKey)}&address=192.168.2.254`,
        )
      ).json(),
    );
    assert.equal(conflictStillActive.status, "conflict");

    const afterSourceRetiredExpanded =
      topologyWithStatusAndProbeLinksSchema.parse(
        await (
          await request(
            `/api/topology?at=${tSourceRetired}&include=status,probeLinks`,
          )
        ).json(),
      );
    assert.equal(
      afterSourceRetiredExpanded.probeLinks.some(
        (link) => link.probeId === "gateway-vip",
      ),
      false,
    );
    assert.equal(
      afterSourceRetiredExpanded.nodes.some(
        (node) => node.nodeId === addressId,
      ),
      false,
    );

    const afterSourceRetiredGraph = topologyGraphSchema.parse(
      await (await request(`/api/topology?at=${tSourceRetired}`)).json(),
    );
    assert.equal(
      afterSourceRetiredGraph.nodes.some((node) => node.nodeId === addressId),
      false,
    );

    const afterSourceRetiredDir = nodeDirectoryListSchema.parse(
      await (await request(`/api/nodes?at=${tSourceRetired}`)).json(),
    );
    assert.equal(
      afterSourceRetiredDir.nodes.some((node) => node.nodeId === addressId),
      false,
    );

    const missingDetail = await request(
      `/api/nodes/${addressId}?at=${tSourceRetired}`,
    );
    assert.equal(missingDetail.status, 404);
    assert.deepEqual(await missingDetail.json(), { code: "node_not_found" });

    const missingGuardrailRead = await request(
      `/api/nodes/${addressId}/guardrail?at=${tSourceRetired}`,
    );
    assert.equal(missingGuardrailRead.status, 404);
    assert.deepEqual(await missingGuardrailRead.json(), {
      code: "node_not_found",
    });

    const missingGuardrail = await request(
      `/api/nodes/${addressId}/guardrail`,
      "PUT",
      { pointer: ["Should not attach to retired probe target"], taboo: [] },
    );
    assert.equal(missingGuardrail.status, 404);
    assert.deepEqual(await missingGuardrail.json(), { code: "node_not_found" });

    const missingCase = await request("/api/cases", "POST", {
      caseId: "retired-source-address-case",
      title: "Retired source probe target",
      verdict: "Should be rejected",
      nodeIds: [addressId],
    });
    assert.equal(missingCase.status, 404);
    assert.deepEqual(await missingCase.json(), { code: "node_not_found" });

    // Replay before source retirement still exposes the active address-* target.
    const replayDetail = await request(
      `/api/nodes/${addressId}?at=${tConflict}`,
    );
    assert.equal(replayDetail.status, 200);
  });
});

void it("retires an active address-* VIP target cleanly and preserves its retirement snapshot", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const scenario = await loadNetworkScenario(world, "bypass-gateway");
    await loadScenarioContent(world, "bypass-gateway");
    const request = centerRequest(world);

    await scenario.advance();
    await scenario.advance();
    const tConflict = world.clock.now();

    const conflictExpanded = topologyWithStatusAndProbeLinksSchema.parse(
      await (
        await request(`/api/topology?at=${tConflict}&include=status,probeLinks`)
      ).json(),
    );
    const addressId = conflictExpanded.probeLinks.find(
      (link) => link.probeId === "gateway-vip",
    )?.targetId;
    assert.ok(addressId?.startsWith("address-"));

    const tTargetRetired = world.clock.advance(10);
    const retireTargetRes = await request(
      `/api/nodes/${addressId}/retire`,
      "POST",
      {},
    );
    assert.equal(retireTargetRes.status, 200);

    const afterRetireExpanded = topologyWithStatusAndProbeLinksSchema.parse(
      await (
        await request(
          `/api/topology?at=${tTargetRetired}&include=status,probeLinks`,
        )
      ).json(),
    );
    assert.equal(
      afterRetireExpanded.probeLinks.some(
        (link) => link.probeId === "gateway-vip",
      ),
      false,
    );
    assert.equal(
      afterRetireExpanded.nodes.some((node) => node.nodeId === addressId),
      false,
    );

    const afterRetireDir = nodeDirectoryListSchema.parse(
      await (await request(`/api/nodes?at=${tTargetRetired}`)).json(),
    );
    assert.equal(
      afterRetireDir.nodes.some((node) => node.nodeId === addressId),
      false,
    );

    const retiredDetail = nodeSurfaceSchema.parse(
      await (
        await request(`/api/nodes/${addressId}?at=${tTargetRetired}`)
      ).json(),
    );
    assert.equal(retiredDetail.lifecycle, "retired");
    assert.equal(retiredDetail.retiredAt, tTargetRetired);

    const retiredIdentity = nodeIdentityResponseSchema.parse(
      await (
        await request(`/api/nodes/${addressId}/identity?at=${tTargetRetired}`)
      ).json(),
    );
    assert.equal(retiredIdentity.lifecycle, "retired");
    assert.equal(retiredIdentity.retiredAt, tTargetRetired);

    const preRetireIdentity = nodeIdentityResponseSchema.parse(
      await (
        await request(`/api/nodes/${addressId}/identity?at=${tConflict}`)
      ).json(),
    );
    assert.equal(preRetireIdentity.lifecycle, "alwaysOn");
    assert.equal(preRetireIdentity.retiredAt, undefined);
  });
});

void it("normalizes a historical LAN port alias scopeKey in address-owner when the representative expires", async () => {
  const sample = (id: string) =>
    readScenarioSamples("all-in-one", {
      observerId: id,
      collectorId: "builtin:network",
    })[0]!;
  const guest = sample("router");
  const host = sample("hypervisor");
  const at = host.observedAt;
  const port = (s: typeof host) =>
    s.output.topology!.lanInterfaces!.find((p) => p.cidr === "10.8.10.0/24")!;
  const guestPort = port(guest);
  const hostPort = { ...port(host) };
  delete hostPort.gatewayIp;

  await (
    await createTestWorld({ now: at })
  ).run(async (world) => {
    const send = archivedObserver(world);
    const request = centerRequest(world);
    await send({
      ...guest,
      observedAt: at,
      leaseMs: 10,
      output: { topology: { lanInterfaces: [guestPort] } },
    });
    await send({
      ...host,
      observedAt: at + 1,
      leaseMs: 100,
      output: { topology: { lanInterfaces: [hostPort] } },
    });

    const guestId = nodeIdentityResponseSchema.parse(
      await (await request("/api/nodes/router/identity")).json(),
    );
    const hostId = nodeIdentityResponseSchema.parse(
      await (await request("/api/nodes/hypervisor/identity")).json(),
    );
    const historicalScopeKey = guestId.lanScopes[0]!;
    assert.ok(historicalScopeKey.includes(guestId.nodeId));

    // Expire guest's lease so only host survives on the shared bridge.
    const afterExpiry = world.clock.advance(20);
    // Keep bridge in LAN scope via a case reference on a new address endpoint or guardrail on host's bridge address:
    // Notice hostPort is a bridge without gatewayIp; install a probe targeting 10.8.10.24 so the bridge remains a LAN scope!
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const pushed = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "probes/appliance.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Appliance",
  source: "hypervisor",
  target: { address: "10.8.10.24" },
  ttlSeconds: 90,
  evaluate(ctx) { return ctx.up(); },
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(pushed.status, 200, await pushed.clone().text());

    const currentHostId = nodeIdentityResponseSchema.parse(
      await (
        await request(`/api/nodes/${hostId.nodeId}/identity?at=${afterExpiry}`)
      ).json(),
    );
    const survivingScopeKey = currentHostId.lanScopes[0]!;
    assert.notEqual(survivingScopeKey, historicalScopeKey);

    const resolvedOwner = addressOwnerResponseSchema.parse(
      await (
        await request(
          `/api/topology/address-owner?at=${afterExpiry}&scopeKey=${encodeURIComponent(historicalScopeKey)}&address=${encodeURIComponent(hostPort.address)}`,
        )
      ).json(),
    );
    assert.equal(resolvedOwner.scopeKey, survivingScopeKey);
    assert.equal(resolvedOwner.status, "owned");
    assert.deepEqual(
      resolvedOwner.owners.map((o) => o.nodeId),
      [hostId.nodeId],
    );
  });
});

void it("exposes unobserved address-* probe targets without guardrails or cases across all identity, address, attribute, metric, link, and scope queries", async () => {
  const [nasSys] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:system",
  });
  assert.ok(nasSys);
  await (
    await createTestWorld({ now: nasSys.observedAt })
  ).run(async (world) => {
    await archivedObserver(world)(nasSys);
    const request = centerRequest(world);
    const pull = await (await request("/api/workspace/pull")).json();
    const push = await request("/api/workspace/push", "POST", {
      state: pull.state,
      files: {
        ...pull.files,
        "probes/blackbox.ts": `import type { ProbeDefinition } from "@enoki/sdk";
export default {
  name: "Blackbox",
  source: "nas",
  target: { address: "203.0.113.99" },
  ttlSeconds: 300,
  evaluate(ctx) { return ctx.up({ value: "reachable" }); }
} satisfies ProbeDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    const topo = await (
      await request("/api/topology?include=status,probeLinks")
    ).json();
    const blackbox = topo.nodes.find((n: { nodeId: string }) =>
      n.nodeId.startsWith("address-"),
    );
    assert.ok(blackbox, "expected address-* target node on /api/topology");

    const identity = nodeIdentityResponseSchema.parse(
      await (await request(`/api/nodes/${blackbox.nodeId}/identity`)).json(),
    );
    assert.equal(identity.nodeId, blackbox.nodeId);

    const addresses = nodeAddressesResponseSchema.parse(
      await (await request(`/api/nodes/${blackbox.nodeId}/addresses`)).json(),
    );
    assert.deepEqual(
      addresses.addresses.map((a) => ({ address: a.address, scope: a.scope })),
      [{ address: "203.0.113.99", scope: "global" }],
    );

    const attrs = nodeAttributesCatalogSchema.parse(
      await (await request(`/api/nodes/${blackbox.nodeId}/attributes`)).json(),
    );
    assert.equal(attrs.nodeId, blackbox.nodeId);
    assert.deepEqual(attrs.keys, []);

    const metrics = nodeMetricsResponseSchema.parse(
      await (await request(`/api/nodes/${blackbox.nodeId}/metrics`)).json(),
    );
    assert.equal(metrics.nodeId, blackbox.nodeId);
    assert.deepEqual(metrics.metrics, []);

    const links = topologyLinksResponseSchema.parse(
      await (
        await request(`/api/topology/links?node=${blackbox.nodeId}`)
      ).json(),
    );
    assert.ok(
      links.links.some(
        (l) => l.kind === "probe" && l.targetId === blackbox.nodeId,
      ),
    );

    const scopes = topologyScopesResponseSchema.parse(
      await (await request("/api/topology/scopes")).json(),
    );
    const globalScope = scopes.scopes.find((s) => s.scopeKey === "global");
    assert.ok(globalScope?.nodeIds.includes(blackbox.nodeId));
  });
});

import assert from "node:assert/strict";
import { it } from "node:test";

import {
  buildObservationGraph,
  projectTopologySurface,
  planIdentityPromotion,
} from "@enoki/core";

void it("accepts only active lifecycle declarations and prefers self-attested names", () => {
  for (const [declared, lifecycle] of [
    ["retired", "alwaysOn"],
    ["unrecognized", "alwaysOn"],
    ["ephemeral", "ephemeral"],
    ["alwaysOn", "alwaysOn"],
  ] as const) {
    const provenance = {
      observerId: "host",
      collectorId: "sys",
      collectorVersion: "v1",
      observedAt: 10,
    };
    const graph = buildObservationGraph(11, {
      identities: new Map([["observer:host", "n1"]]),
      intervals: [
        { observerId: "host", observedAt: 10, validTo: 20, topology: {} },
      ],
      observations: [{ observerId: "host", lastSelfAt: 10 }],
      attributeRevisions: [
        {
          nodeId: "n1",
          key: "sys.lifecycle",
          revision: {
            value: declared,
            firstMs: 10,
            lastConfirmedMs: 10,
            claimAuthority: "self",
            provenance,
          },
        },
        {
          nodeId: "n1",
          key: "sys.name",
          revision: {
            value: "Storage",
            firstMs: 10,
            lastConfirmedMs: 10,
            claimAuthority: "self",
            provenance,
          },
        },
      ],
    });
    const node = projectTopologySurface(
      graph,
      undefined,
      new Map([["n1", { name: "Manual", pointer: [], taboo: [] }]]),
    ).nodes[0]!;
    assert.equal(node.claimAuthority, "self");
    assert.equal(node.title, "Storage");
    assert.equal(node.lifecycle, lifecycle);
    assert.equal(node.healthState, "up");
  }
});

void it("promotes provisional observers to the earliest published matching anchor", () => {
  assert.deepEqual(planIdentityPromotion([9, 4, 9], 1), {
    nodeId: 4,
    aliases: [1, 9],
  });
  assert.deepEqual(planIdentityPromotion([], 7), { nodeId: 7, aliases: [] });
  assert.deepEqual(planIdentityPromotion([7], 7), { nodeId: 7, aliases: [] });
  assert.deepEqual(planIdentityPromotion([], undefined), {
    nodeId: undefined,
    aliases: [],
  });
});

void it("stitches transitive witnesses while isolating a remote identical CIDR and its link-local neighbors", () => {
  const relays: [string, string, [string, string][]][] = [
    ["a", "10.0.0.1", [["10.0.0.19", "02:00:00:00:00:19"]]],
    [
      "b",
      "10.0.0.2",
      [
        ["10.0.0.19", "02:00:00:00:00:19"],
        ["10.0.0.20", "02:00:00:00:00:20"],
      ],
    ],
    ["c", "10.0.0.3", [["10.0.0.20", "02:00:00:00:00:20"]]],
    ["d", "10.0.0.1", [["10.0.0.19", "02:00:00:00:01:19"]]],
  ];
  for (const entries of [relays, [...relays].reverse()]) {
    const graph = buildObservationGraph(10, {
      identities: new Map(entries.map(([id]) => [`observer:${id}`, id])),
      intervals: entries.map(([id, address, witnesses]) => ({
        observerId: id,
        observedAt: 9,
        validTo: 20,
        topology: {
          lanInterfaces: [
            {
              interface: "br-lan",
              address,
              cidr: "10.0.0.0/24",
              neighbors: [...witnesses, ["fe80::1", "02:00:00:00:00:01"]],
            },
          ],
        },
      })),
      observations: entries.map(([id]) => ({ observerId: id, lastSelfAt: 9 })),
      attributeRevisions: [],
    });
    const scopes = Object.fromEntries(
      graph.nodes.map((node) => [node.nodeId, node.lanScopes[0]]),
    );
    assert.equal(graph.lanScopes.length, 2);
    assert.equal(scopes.a, scopes.b);
    assert.equal(scopes.b, scopes.c);
    assert.notEqual(scopes.c, scopes.d);
    assert.deepEqual(
      graph.nodes.flatMap((node) => node.addressConflicts),
      [],
    );
  }
});

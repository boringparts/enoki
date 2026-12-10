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
    assert.equal(node.onlineState, "up");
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
      graph.nodes.flatMap((node) => node.topologyConflicts),
      [],
    );
  }
});

void it("prefers self-owned addresses to neighbor claims and reports conflicts only between self owners", () => {
  const address = "192.0.2.9";
  const primary = {
    observerId: "one",
    observedAt: 8,
    validTo: 20,
    topology: { globalAddresses: [{ address, role: "owned" as const }] },
  };
  const discovery = {
    observerId: "two",
    observedAt: 9,
    validTo: 20,
    topology: {
      neighbors: [
        { anchors: ["machine:peer"], globalAddresses: [address, "192.0.2.10"] },
      ],
    },
  };
  for (const competing of [false, true]) {
    const graph = buildObservationGraph(10, {
      identities: new Map([
        ["observer:one", "n1"],
        ["observer:two", "n2"],
        ["anchor:machine:peer", "n3"],
      ]),
      intervals: [
        primary,
        {
          ...discovery,
          topology: {
            ...discovery.topology,
            ...(competing
              ? { globalAddresses: primary.topology.globalAddresses }
              : {}),
          },
        },
      ],
      observations: [
        { observerId: "one", lastSelfAt: 8 },
        { observerId: "two", lastSelfAt: 9 },
      ],
      attributeRevisions: [],
    });
    const primaryNode = graph.nodes.find((node) => node.nodeId === "n1")!;
    const peer = graph.nodes.find((node) => node.nodeId === "n3")!;
    assert.equal(primaryNode.addresses[0]?.claimAuthority, "self");
    assert.deepEqual(
      peer.addresses.map((entry) => [entry.address, entry.claimAuthority]),
      [["192.0.2.10", "neighbor"]],
    );
    assert.deepEqual(
      primaryNode.topologyConflicts,
      competing
        ? [
            {
              kind: "address",
              address,
              scopeKey: "global",
              nodeIds: ["n1", "n2"],
            },
          ]
        : [],
    );
    assert.deepEqual(peer.topologyConflicts, []);
  }
});

void it("reports ambiguous guest MACs, competing hosts and cycles on every implicated node", () => {
  const macA = "02:00:00:00:00:01";
  const macB = "02:00:00:00:00:02";
  const macC = "02:00:00:00:00:03";
  for (const { declarations, reason, mac, members } of [
    {
      declarations: [
        [macA, [macB]],
        [macB, []],
        [macB, []],
      ],
      reason: "multipleMacOwners",
      mac: macB,
      members: ["a", "b", "c"],
    },
    {
      declarations: [
        [macA, [macC]],
        [macB, [macC]],
        [macC, []],
      ],
      reason: "multipleHosts",
      mac: macC,
      members: ["a", "b", "c"],
    },
    {
      declarations: [
        [macA, [macB]],
        [macB, [macC]],
        [macC, [macA]],
      ],
      reason: "cycle",
      mac: undefined,
      members: ["a", "b", "c"],
    },
  ] as const) {
    const intervals = declarations.map(([mac, guests], i) => ({
      observerId: "abc"[i]!,
      observedAt: 0,
      validTo: 10,
      topology: {
        lanInterfaces: [
          {
            interface: "eth0",
            cidr: "10.1.0.0/24",
            address: `10.1.0.${i + 1}`,
            mac,
          },
        ],
        hostedGuestMacs: guests.map((guest) => ({
          interface: "tap1",
          mac: guest,
        })),
      },
    }));
    for (const order of [intervals, [...intervals].reverse()]) {
      const graph = buildObservationGraph(1, {
        identities: new Map(
          intervals.map(({ observerId }) => [
            `observer:${observerId}`,
            observerId,
          ]),
        ),
        observations: intervals.map(({ observerId }) => ({
          observerId,
          lastSelfAt: 0,
        })),
        intervals: order,
        attributeRevisions: [],
      });
      for (const node of graph.nodes) {
        assert.equal(node.parentId, undefined);
        assert.deepEqual(node.topologyConflicts, [
          {
            kind: "parent",
            reason,
            ...(mac ? { mac } : {}),
            nodeIds: members,
          },
        ]);
      }
    }
  }
});

void it("joins all addresses on one interface and retains global-only members proven by L2 witnesses", () => {
  const witness: [string, string] = ["198.51.100.9", "02:00:00:00:00:09"];
  const graph = buildObservationGraph(10, {
    identities: new Map([
      ["observer:a", "a"],
      ["observer:b", "b"],
    ]),
    observations: [],
    intervals: [
      {
        observerId: "a",
        observedAt: 9,
        validTo: 20,
        topology: {
          globalAddresses: [{ address: "198.51.100.1", role: "owned" }],
          hostAddresses: [{ address: "198.18.0.1", interface: "singtun0" }],
          lanInterfaces: [
            {
              interface: "tun-lan.1",
              address: "198.51.100.1",
              cidr: "198.51.100.0/24",
              neighbors: [witness],
            },
            { interface: "tun-lan.1", address: "fd00::1", cidr: "fd00::/64" },
            {
              interface: "tun-lan.1",
              address: "10.0.0.1",
              cidr: "10.0.0.0/24",
            },
            {
              interface: "tun-lan.1",
              address: "10.0.0.2",
              cidr: "10.0.0.0/24",
            },
            {
              interface: "tun-lan.2",
              address: "10.0.0.3",
              cidr: "10.0.0.0/24",
            },
          ],
        },
      },
      {
        observerId: "b",
        observedAt: 9,
        validTo: 20,
        topology: {
          globalAddresses: [{ address: "198.51.100.2", role: "owned" }],
          lanInterfaces: [
            {
              interface: "uplink",
              address: "198.51.100.2",
              cidr: "198.51.100.0/24",
              neighbors: [witness],
            },
          ],
        },
      },
    ],
    attributeRevisions: [],
  });
  const [a, b] = graph.nodes;
  assert.equal(graph.lanScopes.length, 2);
  assert.equal(b!.lanScopes.length, 1);
  assert.equal(a!.lanScopes.length, 2);
  assert.deepEqual(
    graph.lanScopes.find((scope) => scope.scopeKey === b!.lanScopes[0])?.cidrs,
    ["10.0.0.0/24", "fd00::/64"],
  );
  for (const n of graph.nodes)
    assert.deepEqual(
      n.addresses
        .filter((e) => e.address.startsWith("198.51.100."))
        .map((e) => e.scope),
      ["global"],
    );
  assert.equal(
    a!.addresses.find((e) => e.address === "198.18.0.1")?.scopeKey,
    "host:a",
  );
});

void it("folds solitary bridges into the host and omits solitary public memberships", () => {
  const graph = buildObservationGraph(10, {
    identities: new Map([["observer:host", "host"]]),
    observations: [],
    attributeRevisions: [],
    intervals: [
      {
        observerId: "host",
        observedAt: 9,
        validTo: 20,
        topology: {
          lanInterfaces: [
            {
              interface: "private",
              bridge: true,
              address: "10.1.0.1",
              cidr: "10.1.0.0/24",
              neighbors: [["10.1.0.4", "02:00:00:00:00:04"]],
            },
            {
              interface: "private",
              bridge: true,
              address: "fd00::1",
              cidr: "fd00::/64",
            },
            {
              interface: "docker-lan",
              bridge: true,
              address: "10.2.0.1",
              cidr: "10.2.0.0/24",
              gatewayIp: "10.2.0.254",
            },
            {
              interface: "eth0",
              address: "198.51.100.1",
              cidr: "198.51.100.0/24",
            },
          ],
          globalAddresses: [{ address: "198.51.100.1", role: "owned" }],
        },
      },
    ],
  });
  assert.deepEqual(
    graph.lanScopes.map((s) => s.cidrs),
    [["10.2.0.0/24"]],
  );
  assert.deepEqual(
    graph.nodes[0]!.addresses.filter((e) => e.scopeKey === "host:host").map(
      (e) => e.address,
    ),
    ["10.1.0.1", "fd00::1"],
  );
  assert.deepEqual(graph.nodes[0]!.lanScopes, [graph.lanScopes[0]!.scopeKey]);
});

void it("keeps overlapping VLANs separate when a witness occurs on two ports of the same observer", () => {
  const neighbor: [string, string] = ["10.0.0.8", "02:00:00:00:00:08"];
  const graph = buildObservationGraph(10, {
    identities: new Map([["observer:router", "router"]]),
    observations: [],
    attributeRevisions: [],
    intervals: [
      {
        observerId: "router",
        observedAt: 9,
        validTo: 20,
        topology: {
          lanInterfaces: ["eth0.5", "eth0.8"].map((name) => ({
            interface: name,
            address: "10.0.0.1",
            cidr: "10.0.0.0/24",
            neighbors: [neighbor],
          })),
        },
      },
    ],
  });
  assert.equal(graph.nodes[0]!.lanScopes.length, 2);
});

void it("resolves discovery names by observation time and observer ID within live leases", () => {
  const intervals = [
    {
      observerId: "alpha",
      observedAt: 8,
      validTo: 20,
      topology: { neighbors: [{ anchors: ["hw:peer"], name: "Older" }] },
    },
    {
      observerId: "beta",
      observedAt: 10,
      validTo: 12,
      topology: {
        neighbors: [
          {
            anchors: ["hw:peer"],
            name: "Tie winner",
            contact: { active: false, lastSeenAt: 6 },
          },
        ],
      },
    },
    {
      observerId: "gamma",
      observedAt: 10,
      validTo: 12,
      topology: {
        neighbors: [
          {
            anchors: ["hw:peer"],
            name: "Tie loser",
            contact: { active: false },
          },
        ],
      },
    },
  ];
  const identities = new Map([
    ["observer:alpha", "n1"],
    ["observer:beta", "n2"],
    ["observer:gamma", "n3"],
    ["anchor:hw:peer", "n4"],
  ]);
  for (const order of [intervals, [...intervals].reverse()]) {
    for (const [at, title] of [
      [10, "Tie winner"],
      [12, "Older"],
    ] as const) {
      const graph = buildObservationGraph(at, {
        identities,
        intervals: order,
        observations: [],
        attributeRevisions: [],
      });
      const peer = projectTopologySurface(graph).nodes.find(
        ({ nodeId }) => nodeId === "n4",
      );
      assert.partialDeepStrictEqual(peer, {
        title,
        onlineState: "unmanaged",
        lastSeenAt: 8,
        attributes: {},
        attributeRevisions: {},
      });
    }
  }
});

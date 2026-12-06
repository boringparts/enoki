import assert from "node:assert/strict";
import { it } from "node:test";

import {
  buildObservationGraph,
  collectObservationGraph,
  planIdentityPromotion,
  resolveNeighborId,
  type LanInterface,
  type ObservedTopology,
  type TopologyConflict,
} from "@enoki/core";

const defaultSeed = 0x70b0_1097;

function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function shuffle<T>(random: () => number, input: readonly T[]): T[] {
  const output = [...input];
  for (let index = output.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [output[index], output[swap]] = [output[swap]!, output[index]!];
  }
  return output;
}

function sortedJson(values: readonly TopologyConflict[]): string[] {
  return values.map((value) => JSON.stringify(value)).sort();
}

type LanPortInput = { nodeId: string; value: LanInterface };

/**
 * Literal L2 model: join ports on one interface and ports sharing a witness pair,
 * ignoring a pair seen on two local interfaces of the same observer.
 */
function referenceLanScopes(ports: readonly LanPortInput[]) {
  const parent = new Map<string, string>();
  const root = (key: string): string => {
    let current = key;
    while (parent.get(current) !== undefined) current = parent.get(current)!;
    return current;
  };
  const join = (left: string, right: string) => {
    const first = root(left);
    const second = root(right);
    if (first !== second)
      parent.set(
        first < second ? second : first,
        first < second ? first : second,
      );
  };
  const keyOf = ({ nodeId, value }: LanPortInput) =>
    JSON.stringify([nodeId, value.interface, value.cidr]);
  const localKey = ({ nodeId, value }: LanPortInput) =>
    JSON.stringify([nodeId, value.interface]);
  const representative = new Map<string, string>();
  for (const port of ports) {
    const local = localKey(port);
    const representativeKey = representative.get(local) ?? keyOf(port);
    representative.set(local, representativeKey);
    join(keyOf(port), representativeKey);
  }
  const witnesses = new Map<string, Map<string, Set<string>>>();
  for (const port of ports) {
    const pairs =
      port.value.mac === undefined
        ? (port.value.neighbors ?? [])
        : [
            ...(port.value.neighbors ?? []),
            [port.value.address, port.value.mac] as [string, string],
          ];
    for (const [ip, mac] of pairs) {
      const pair = `${ip}/${mac}`;
      const byNode = witnesses.get(pair) ?? new Map<string, Set<string>>();
      const locals = byNode.get(port.nodeId) ?? new Set<string>();
      locals.add(representative.get(localKey(port))!);
      byNode.set(port.nodeId, locals);
      witnesses.set(pair, byNode);
    }
  }
  for (const byNode of witnesses.values()) {
    const keys = [...byNode.values()]
      .filter((locals) => locals.size === 1)
      .map((locals) => [...locals][0]!);
    for (const key of keys.slice(1)) join(keys[0]!, key);
  }
  const scopeFor = new Map<string, string>();
  const scopes = new Map<string, { scopeKey: string; cidrs: Set<string> }>();
  const nodeScopes = new Map<string, Set<string>>();
  for (const port of ports) {
    const key = keyOf(port);
    const scopeKey = `lan:${root(key)}`;
    scopeFor.set(key, scopeKey);
    const scope = scopes.get(scopeKey) ?? {
      scopeKey,
      cidrs: new Set<string>(),
    };
    scope.cidrs.add(port.value.cidr);
    scopes.set(scopeKey, scope);
    const scoped = nodeScopes.get(port.nodeId) ?? new Set<string>();
    scoped.add(scopeKey);
    nodeScopes.set(port.nodeId, scoped);
  }
  return {
    scopeKeyFor: (port: LanPortInput) => scopeFor.get(keyOf(port))!,
    lanScopes: [...scopes.values()]
      .map(({ scopeKey, cidrs }) => ({
        scopeKey,
        cidrs: [...cidrs].sort(),
      }))
      .sort((left, right) => left.scopeKey.localeCompare(right.scopeKey)),
    nodeScopes,
  };
}

void it("resolves anchor ownership independently of anchor and owner-map order", () => {
  for (let caseIndex = 0; caseIndex < 60; caseIndex++) {
    const seed = defaultSeed + caseIndex;
    try {
      const random = createRandom(seed);
      const anchors = ["machine:a", "machine:b", "machine:c", "machine:d"];
      const owners = new Map<string, Set<string>>();
      for (const anchor of anchors) {
        if (random() < 0.3) continue;
        const candidates = new Set<string>();
        const count = 1 + Math.floor(random() * 2);
        for (let candidate = 0; candidate < count; candidate++)
          candidates.add(`n${1 + Math.floor(random() * 4)}`);
        owners.set(anchor, candidates);
      }
      const anchorList = Array.from(
        { length: 1 + Math.floor(random() * 5) },
        () => anchors[Math.floor(random() * anchors.length)]!,
      );
      const fallback =
        random() < 0.5 ? undefined : `n${1 + Math.floor(random() * 4)}`;
      const candidates = new Set<string>();
      for (const anchor of anchorList)
        for (const owner of owners.get(anchor) ?? []) candidates.add(owner);
      const expected =
        candidates.size === 0
          ? fallback
          : candidates.size === 1
            ? [...candidates][0]
            : undefined;
      assert.equal(
        resolveNeighborId(anchorList, owners, () => fallback),
        expected,
        `seed=${seed}`,
      );
      for (let permutation = 0; permutation < 4; permutation++) {
        const permutedOwners = new Map(
          shuffle(random, [...owners.entries()]).map(([anchor, ids]) => [
            anchor,
            new Set(shuffle(random, [...ids])),
          ]),
        );
        assert.equal(
          resolveNeighborId(
            shuffle(random, anchorList),
            permutedOwners,
            () => fallback,
          ),
          expected,
          `seed=${seed} permutation=${permutation}`,
        );
      }

      const anchorIds = Array.from({ length: Math.floor(random() * 6) }, () =>
        Math.floor(random() * 10),
      );
      const observerNodeId =
        random() < 0.3 ? undefined : Math.floor(random() * 10);
      const unique = [...new Set(anchorIds)].sort(
        (left, right) => left - right,
      );
      const nodeId = unique[0] ?? observerNodeId;
      const bound = new Set(unique);
      if (observerNodeId !== undefined) bound.add(observerNodeId);
      if (nodeId !== undefined) bound.delete(nodeId);
      const expectedPlan = {
        nodeId,
        aliases: [...bound].sort((left, right) => left - right),
      };
      assert.deepEqual(
        planIdentityPromotion(anchorIds, observerNodeId),
        expectedPlan,
        `seed=${seed}`,
      );
      for (let permutation = 0; permutation < 3; permutation++) {
        assert.deepEqual(
          planIdentityPromotion(shuffle(random, anchorIds), observerNodeId),
          expectedPlan,
          `seed=${seed} permutation=${permutation}`,
        );
      }
    } catch (error) {
      throw new Error(
        `anchor ownership property failed (seed=0x${seed.toString(16)})`,
        { cause: error },
      );
    }
  }
});

type Observers = {
  identities: Map<string, string>;
  observations: { observerId: string; lastSelfAt: number }[];
  intervals: ObservedTopology["intervals"];
  attributeRevisions: ObservedTopology["attributeRevisions"];
};

function permute(random: () => number, input: Observers): Observers {
  return {
    identities: new Map(
      shuffle(random, [...input.identities.entries()]).map(
        ([identity, nodeId]) => [identity, nodeId],
      ),
    ),
    observations: shuffle(random, input.observations),
    intervals: shuffle(random, input.intervals).map((interval) => ({
      ...interval,
      topology: {
        ...interval.topology,
        ...(interval.topology.anchors === undefined
          ? {}
          : { anchors: shuffle(random, interval.topology.anchors) }),
        ...(interval.topology.globalAddresses === undefined
          ? {}
          : {
              globalAddresses: shuffle(
                random,
                interval.topology.globalAddresses,
              ),
            }),
        ...(interval.topology.lanInterfaces === undefined
          ? {}
          : {
              lanInterfaces: shuffle(random, interval.topology.lanInterfaces),
            }),
        ...(interval.topology.neighbors === undefined
          ? {}
          : {
              neighbors: shuffle(random, interval.topology.neighbors).map(
                (neighbor) => ({
                  ...neighbor,
                  anchors: shuffle(random, neighbor.anchors),
                  ...(neighbor.globalAddresses === undefined
                    ? {}
                    : {
                        globalAddresses: shuffle(
                          random,
                          neighbor.globalAddresses,
                        ),
                      }),
                  ...(neighbor.lanAddresses === undefined
                    ? {}
                    : {
                        lanAddresses: shuffle(random, neighbor.lanAddresses),
                      }),
                }),
              ),
            }),
        ...(interval.topology.hostedGuestMacs === undefined
          ? {}
          : {
              hostedGuestMacs: shuffle(
                random,
                interval.topology.hostedGuestMacs,
              ),
            }),
        ...(interval.topology.hostAddresses === undefined
          ? {}
          : {
              hostAddresses: shuffle(random, interval.topology.hostAddresses),
            }),
      },
    })),
    attributeRevisions: shuffle(random, input.attributeRevisions),
  };
}

void it("keeps neighbor identity anchors and self anchors stable when declarations are reordered", () => {
  const anchors = ["mac:02:00:00:00:00:aa", "tailnet:peer"];
  const intervals: ObservedTopology["intervals"] = [
    {
      observerId: "o1",
      observedAt: 9,
      validTo: 20,
      topology: {
        anchors: ["tailnet:self", "mac:02:00:00:00:00:01"],
        neighbors: [{ anchors }],
      },
    },
    {
      observerId: "o2",
      observedAt: 9,
      validTo: 20,
      topology: { neighbors: [{ anchors }] },
    },
  ];
  const observations = [
    { observerId: "o1", lastSelfAt: 9 },
    { observerId: "o2", lastSelfAt: 9 },
  ];
  const base = collectObservationGraph(
    10,
    {
      identities: new Map([
        ["observer:o1", "n1"],
        ["observer:o2", "n2"],
        ["anchor:mac:02:00:00:00:00:aa", "n9"],
        ["anchor:tailnet:peer", "n9"],
      ]),
      observations,
      intervals,
      attributeRevisions: [],
    },
    new Set(),
  );
  assert.equal(base.selfAnchors.get("n1"), "mac:02:00:00:00:00:01");
  assert.equal(
    base.graph.nodes.find(({ nodeId }) => nodeId === "n9")?.identityAnchor,
    "mac:02:00:00:00:00:aa",
  );

  const random = createRandom(defaultSeed);
  for (let permutation = 0; permutation < 8; permutation++) {
    const permuted = collectObservationGraph(
      10,
      {
        identities: new Map([
          ["observer:o1", "n1"],
          ["observer:o2", "n2"],
          ["anchor:mac:02:00:00:00:00:aa", "n9"],
          ["anchor:tailnet:peer", "n9"],
        ]),
        observations: shuffle(random, observations),
        intervals: shuffle(random, intervals).map((interval) => ({
          ...interval,
          topology: {
            ...interval.topology,
            ...(interval.topology.anchors === undefined
              ? {}
              : { anchors: shuffle(random, interval.topology.anchors) }),
            ...(interval.topology.neighbors === undefined
              ? {}
              : {
                  neighbors: shuffle(random, interval.topology.neighbors).map(
                    (neighbor) => ({
                      ...neighbor,
                      anchors: shuffle(random, neighbor.anchors),
                    }),
                  ),
                }),
          },
        })),
        attributeRevisions: [],
      },
      new Set(),
    );
    assert.deepEqual(permuted.graph, base.graph);
    assert.equal(permuted.selfAnchors.get("n1"), "mac:02:00:00:00:00:01");
  }
});

void it("classifies anchor and owned-address conflicts identically under input permutation", () => {
  for (let caseIndex = 0; caseIndex < 50; caseIndex++) {
    const seed = defaultSeed + caseIndex;
    try {
      const random = createRandom(seed);
      const nodeIds = ["n1", "n2", "n3", "n4"];
      const globals = ["192.0.2.10", "192.0.2.11", "192.0.2.12"];
      const anchors = ["machine:a", "machine:b", "machine:c"];
      const sharedWitness: [string, string] = [
        "10.90.0.200",
        "02:00:00:00:00:aa",
      ];
      const sharedLan = {
        interface: "eth0",
        address: "10.90.0.10",
        cidr: "10.90.0.0/24",
        neighbors: [sharedWitness],
      };
      const intervalInputs = nodeIds.map((nodeId, index) => {
        const claimedAnchors = anchors.filter(() => random() < 0.45);
        const claimedGlobals = globals.filter(() => random() < 0.35);
        return {
          observerId: `o${index + 1}`,
          nodeId,
          observedAt: 9,
          validTo: 20,
          topology: {
            ...(claimedAnchors.length === 0 ? {} : { anchors: claimedAnchors }),
            globalAddresses: [
              ...claimedGlobals.map((address) => ({
                address,
                role: "owned" as const,
              })),
              { address: "198.51.100.7", role: "egress" as const },
            ],
            lanInterfaces:
              index < 2
                ? [sharedLan]
                : [
                    {
                      interface: "eth0",
                      address: `10.0.${index}.1`,
                      cidr: `10.0.${index}.0/24`,
                    },
                  ],
            neighbors: [
              {
                anchors: ["peer:z", "peer:a"],
                globalAddresses: ["203.0.113.9", ...claimedGlobals],
              },
              { anchors: ["peer:a"], globalAddresses: ["203.0.113.10"] },
            ],
          },
        };
      });
      const input: Observers = {
        identities: new Map([
          ...intervalInputs.map(
            ({ observerId, nodeId }) =>
              [`observer:${observerId}`, nodeId] as const,
          ),
          ["anchor:peer:a", "n9"] as const,
          ["anchor:peer:z", "n9"] as const,
        ]),
        observations: intervalInputs.map(({ observerId }) => ({
          observerId,
          lastSelfAt: 10,
        })),
        intervals: intervalInputs.map(
          ({ observerId, observedAt, validTo, topology }) => ({
            observerId,
            observedAt,
            validTo,
            topology,
          }),
        ),
        attributeRevisions: [],
      };
      const base = buildObservationGraph(11, input);

      const anchorOwners = new Map<string, Set<string>>();
      for (const [index, nodeId] of nodeIds.entries()) {
        for (const anchor of intervalInputs[index]!.topology.anchors ?? []) {
          const owners = anchorOwners.get(anchor) ?? new Set<string>();
          owners.add(nodeId);
          anchorOwners.set(anchor, owners);
        }
      }
      const lanPorts = intervalInputs.flatMap(({ nodeId, topology }) =>
        topology.lanInterfaces.map((value) => ({ nodeId, value })),
      );
      const lanModel = referenceLanScopes(lanPorts);
      const addressOwners = new Map<
        string,
        { address: string; scopeKey: string; nodes: Set<string> }
      >();
      function addOwner(
        scopeKey: string,
        address: string,
        nodeId: string,
      ): void {
        const key = JSON.stringify([scopeKey, address]);
        const owners = addressOwners.get(key) ?? {
          address,
          scopeKey,
          nodes: new Set<string>(),
        };
        owners.nodes.add(nodeId);
        addressOwners.set(key, owners);
      }
      for (const [index, nodeId] of nodeIds.entries()) {
        const topology = intervalInputs[index]!.topology;
        const ownedGlobals = new Set(
          (topology.globalAddresses ?? [])
            .filter(({ role }) => role === "owned")
            .map(({ address }) => address),
        );
        for (const address of ownedGlobals) addOwner("global", address, nodeId);
        for (const value of topology.lanInterfaces) {
          if (ownedGlobals.has(value.address)) continue;
          addOwner(
            lanModel.scopeKeyFor({ nodeId, value }),
            value.address,
            nodeId,
          );
        }
      }
      const expected: TopologyConflict[] = [];
      for (const [anchor, owners] of anchorOwners) {
        if (owners.size > 1)
          expected.push({
            kind: "anchor",
            anchor,
            nodeIds: [...owners].sort(),
          });
      }
      for (const { address, scopeKey, nodes } of addressOwners.values()) {
        if (nodes.size > 1)
          expected.push({
            kind: "address",
            address,
            scopeKey,
            nodeIds: [...nodes].sort(),
          });
      }
      assert.ok(
        expected.some(
          (conflict) =>
            conflict.kind === "address" &&
            conflict.address === "10.90.0.10" &&
            conflict.scopeKey !== "global",
        ),
        `seed=${seed}: shared LAN address conflict must be exercised`,
      );
      assert.ok(
        !expected.some(
          (conflict) =>
            conflict.kind === "address" && conflict.address === "198.51.100.7",
        ),
        `seed=${seed}: duplicate egress addresses must not conflict`,
      );
      assert.deepEqual(
        base.nodes.find(({ nodeId }) => nodeId === "n9")?.topologyConflicts,
        [],
        `seed=${seed}: neighbor claims must not be self-owned conflicts`,
      );
      const expectedForNode = (nodeId: string) =>
        expected.filter((conflict) => conflict.nodeIds.includes(nodeId));
      for (const node of base.nodes) {
        assert.deepEqual(
          sortedJson(node.topologyConflicts),
          sortedJson(expectedForNode(node.nodeId)),
          `seed=${seed} node=${node.nodeId}`,
        );
      }
      const expectedPerGraph = base.nodes.flatMap((node) =>
        expectedForNode(node.nodeId),
      );
      assert.deepEqual(
        sortedJson(base.nodes.flatMap((node) => node.topologyConflicts)),
        sortedJson(expectedPerGraph),
        `seed=${seed}`,
      );

      for (let permutation = 0; permutation < 5; permutation++) {
        assert.deepEqual(
          buildObservationGraph(11, permute(random, input)),
          base,
          `seed=${seed} permutation=${permutation}`,
        );
      }
    } catch (error) {
      throw new Error(
        `topology conflict property failed (seed=0x${seed.toString(16)})`,
        { cause: error },
      );
    }
  }
});

type ParentDeclaration = {
  nodeId: string;
  selfMac: string;
  hosted: string[];
};

/** Literal host/guest model: ambiguous MAC owners stop parent assignment before cycle pruning. */
function referenceParentConflicts(declarations: readonly ParentDeclaration[]): {
  conflicts: TopologyConflict[];
  parentId: Map<string, string>;
} {
  const macOwners = new Map<string, Set<string>>();
  const hostsByMac = new Map<string, Set<string>>();
  for (const { nodeId, selfMac, hosted } of declarations) {
    const owners = macOwners.get(selfMac) ?? new Set<string>();
    owners.add(nodeId);
    macOwners.set(selfMac, owners);
    for (const mac of hosted) {
      const hosts = hostsByMac.get(mac) ?? new Set<string>();
      hosts.add(nodeId);
      hostsByMac.set(mac, hosts);
    }
  }
  const conflicts: TopologyConflict[] = [];
  const parents = new Map<string, { hosts: Set<string>; macs: Set<string> }>();
  const ambiguous = new Set<string>();
  for (const [mac, hosts] of hostsByMac) {
    const owners = macOwners.get(mac);
    if (owners === undefined || owners.size === 0) continue;
    if (owners.size > 1) {
      for (const owner of owners) ambiguous.add(owner);
      conflicts.push({
        kind: "parent",
        reason: "multipleMacOwners",
        mac,
        nodeIds: [...new Set([...hosts, ...owners])].sort(),
      });
      continue;
    }
    const [child] = owners;
    const candidates = parents.get(child!) ?? {
      hosts: new Set<string>(),
      macs: new Set<string>(),
    };
    for (const host of hosts) candidates.hosts.add(host);
    candidates.macs.add(mac);
    parents.set(child!, candidates);
  }
  const parentId = new Map<string, string>();
  for (const [child, { hosts, macs }] of parents) {
    if (hosts.size > 1) {
      conflicts.push({
        kind: "parent",
        reason: "multipleHosts",
        ...(macs.size === 1 ? { mac: [...macs][0]! } : {}),
        nodeIds: [...new Set([child, ...hosts])].sort(),
      });
    } else if (!ambiguous.has(child)) {
      parentId.set(child, [...hosts][0]!);
    }
  }
  const visited = new Set<string>();
  for (const child of [...parents.keys()].sort()) {
    const path = new Set<string>();
    let current: string | undefined = child;
    while (current !== undefined && !visited.has(current)) {
      visited.add(current);
      path.add(current);
      current = parentId.get(current);
    }
    if (current !== undefined && path.has(current)) {
      const chain = [...path];
      const nodeIds = chain.slice(chain.indexOf(current)).sort();
      for (const id of nodeIds) parentId.delete(id);
      conflicts.push({ kind: "parent", reason: "cycle", nodeIds });
    }
  }
  return { conflicts, parentId };
}

void it("classifies parent conflicts and parent links deterministically under input permutation", () => {
  const macs = Array.from(
    { length: 8 },
    (_value, index) => `02:00:00:00:00:${String(index + 1).padStart(2, "0")}`,
  );
  for (let caseIndex = 0; caseIndex < 40; caseIndex++) {
    const seed = defaultSeed + caseIndex;
    try {
      const random = createRandom(seed);
      const declarations: ParentDeclaration[] = macs.map((_mac, index) => ({
        nodeId: `n${index + 1}`,
        selfMac: macs[index]!,
        hosted: [],
      }));
      // n1 and n2 share one self MAC, and n1 also hosts it.
      declarations[1]!.selfMac = macs[0]!;
      declarations[0]!.hosted.push(macs[0]!);
      // n4 and n5 both host n3's MAC.
      declarations[3]!.hosted.push(macs[2]!);
      declarations[4]!.hosted.push(macs[2]!);
      // n6 -> n7 -> n8 -> n6 parent cycle.
      declarations[5]!.hosted.push(macs[6]!);
      declarations[6]!.hosted.push(macs[7]!);
      declarations[7]!.hosted.push(macs[5]!);
      for (let index = 0; index < 5; index++) {
        for (let candidate = 0; candidate < 5; candidate++) {
          if (candidate === index || random() > 0.15) continue;
          const mac = macs[candidate]!;
          if (!declarations[index]!.hosted.includes(mac))
            declarations[index]!.hosted.push(mac);
        }
      }
      const input: Observers = {
        identities: new Map(
          declarations.map(({ nodeId }, index) => [
            `observer:o${index + 1}`,
            nodeId,
          ]),
        ),
        observations: declarations.map((_declaration, index) => ({
          observerId: `o${index + 1}`,
          lastSelfAt: 10,
        })),
        intervals: declarations.map(({ hosted, selfMac }, index) => ({
          observerId: `o${index + 1}`,
          observedAt: 9,
          validTo: 20,
          topology: {
            lanInterfaces: [
              {
                interface: "eth0",
                address: `10.${index}.0.1`,
                cidr: `10.${index}.0.0/24`,
                mac: selfMac,
              },
            ],
            ...(hosted.length === 0
              ? {}
              : {
                  hostedGuestMacs: hosted.map((mac) => ({
                    interface: "tap",
                    mac,
                  })),
                }),
          },
        })),
        attributeRevisions: [],
      };
      const expected = referenceParentConflicts(declarations);
      assert.deepEqual(
        [
          ...new Set(
            expected.conflicts.flatMap((conflict) =>
              conflict.kind === "parent" ? [conflict.reason] : [],
            ),
          ),
        ].sort(),
        ["cycle", "multipleHosts", "multipleMacOwners"],
        `seed=${seed}: all parent conflict reasons must be exercised`,
      );
      const base = buildObservationGraph(11, input);
      for (const node of base.nodes) {
        assert.deepEqual(
          sortedJson(node.topologyConflicts),
          sortedJson(
            expected.conflicts.filter((conflict) =>
              conflict.nodeIds.includes(node.nodeId),
            ),
          ),
          `seed=${seed} node=${node.nodeId}`,
        );
        assert.equal(
          node.parentId,
          expected.parentId.get(node.nodeId),
          `seed=${seed} node=${node.nodeId}`,
        );
      }
      assert.deepEqual(
        sortedJson(base.nodes.flatMap((node) => node.topologyConflicts)),
        sortedJson(
          base.nodes.flatMap((node) =>
            expected.conflicts.filter((conflict) =>
              conflict.nodeIds.includes(node.nodeId),
            ),
          ),
        ),
        `seed=${seed}`,
      );
      for (let permutation = 0; permutation < 5; permutation++) {
        assert.deepEqual(
          buildObservationGraph(11, permute(random, input)),
          base,
          `seed=${seed} permutation=${permutation}`,
        );
      }
    } catch (error) {
      throw new Error(
        `topology parent property failed (seed=0x${seed.toString(16)})`,
        { cause: error },
      );
    }
  }
});

type PortInput = {
  observerId: string;
  nodeId: string;
  value: LanInterface;
};

void it("stitches L2 subnet union-find classes identically under port permutation", () => {
  for (let caseIndex = 0; caseIndex < 50; caseIndex++) {
    const seed = defaultSeed + caseIndex;
    try {
      const random = createRandom(seed);
      const witnessPairs: [string, string][] = [
        ["10.0.0.200", "02:00:00:00:00:aa"],
        ["10.0.0.201", "02:00:00:00:00:ab"],
        ["10.0.0.202", "02:00:00:00:00:ac"],
      ];
      const ports: PortInput[] = [];
      for (let nodeIndex = 0; nodeIndex < 4; nodeIndex++) {
        const interfaces = ["eth0", "eth1"].filter(() => random() < 0.7);
        if (interfaces.length === 0) interfaces.push("eth0");
        for (const name of interfaces) {
          const families: ("v4" | "v6")[] =
            random() < 0.5 ? [random() < 0.5 ? "v4" : "v6"] : ["v4", "v6"];
          for (const family of families) {
            const cidr =
              family === "v4"
                ? `10.${nodeIndex}.0.0/24`
                : `fd${nodeIndex.toString(16).padStart(2, "0")}::/64`;
            const address =
              family === "v4"
                ? `10.${nodeIndex}.0.1`
                : `fd${nodeIndex.toString(16).padStart(2, "0")}::1`;
            const witnesses = witnessPairs.filter(() => random() < 0.4);
            ports.push({
              observerId: `o${nodeIndex + 1}`,
              nodeId: `n${nodeIndex + 1}`,
              value: {
                interface: name,
                address,
                cidr,
                ...(witnesses.length === 0 ? {} : { neighbors: witnesses }),
              },
            });
          }
        }
      }
      // Ports belonging to one observer share one interval.
      const input: Observers = {
        identities: new Map(
          Array.from({ length: 4 }, (_value, index) => [
            `observer:o${index + 1}`,
            `n${index + 1}`,
          ]),
        ),
        observations: Array.from({ length: 4 }, (_value, index) => ({
          observerId: `o${index + 1}`,
          lastSelfAt: 10,
        })),
        intervals: Array.from({ length: 4 }, (_value, index) => ({
          observerId: `o${index + 1}`,
          observedAt: 9,
          validTo: 20,
          topology: {
            lanInterfaces: ports
              .filter(({ observerId }) => observerId === `o${index + 1}`)
              .map(({ value }) => value),
          },
        })),
        attributeRevisions: [],
      };

      const expected = referenceLanScopes(ports);

      const check = (observed: Observers, label: string) => {
        const graph = buildObservationGraph(11, observed);
        assert.deepEqual(
          graph.lanScopes,
          expected.lanScopes,
          `seed=${seed} ${label}`,
        );
        for (const node of graph.nodes) {
          assert.deepEqual(
            node.lanScopes,
            [...(expected.nodeScopes.get(node.nodeId) ?? [])].sort(),
            `seed=${seed} ${label} node=${node.nodeId}`,
          );
        }
        return graph;
      };
      const base = check(input, "base");
      for (let permutation = 0; permutation < 5; permutation++) {
        assert.deepEqual(
          check(permute(random, input), `permutation=${permutation}`),
          base,
          `seed=${seed} permutation=${permutation}`,
        );
      }
    } catch (error) {
      throw new Error(
        `topology union-find property failed (seed=0x${seed.toString(16)})`,
        { cause: error },
      );
    }
  }
});

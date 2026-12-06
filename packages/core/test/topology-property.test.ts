import assert from "node:assert/strict";
import { it } from "node:test";

import {
  buildObservationGraph,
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
        ...(interval.topology.lanInterfaces === undefined
          ? {}
          : {
              lanInterfaces: shuffle(random, interval.topology.lanInterfaces),
            }),
      },
    })),
    attributeRevisions: shuffle(random, input.attributeRevisions),
  };
}

void it("classifies anchor and owned-address conflicts identically under input permutation", () => {
  for (let caseIndex = 0; caseIndex < 50; caseIndex++) {
    const seed = defaultSeed + caseIndex;
    try {
      const random = createRandom(seed);
      const nodeIds = ["n1", "n2", "n3", "n4"];
      const globals = ["192.0.2.10", "192.0.2.11", "192.0.2.12"];
      const anchors = ["machine:a", "machine:b", "machine:c"];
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
            ...(claimedGlobals.length === 0
              ? {}
              : {
                  globalAddresses: claimedGlobals.map((address) => ({
                    address,
                    role: "owned" as const,
                  })),
                }),
            lanInterfaces: [
              {
                interface: "eth0",
                address: `10.0.${index}.1`,
                cidr: `10.0.${index}.0/24`,
              },
            ],
          },
        };
      });
      const input: Observers = {
        identities: new Map(
          intervalInputs.map(({ observerId, nodeId }) => [
            `observer:${observerId}`,
            nodeId,
          ]),
        ),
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
      const addressOwners = new Map<string, Set<string>>();
      for (const [index, nodeId] of nodeIds.entries()) {
        for (const { address } of intervalInputs[index]!.topology
          .globalAddresses ?? []) {
          const owners = addressOwners.get(address) ?? new Set<string>();
          owners.add(nodeId);
          addressOwners.set(address, owners);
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
      for (const [address, owners] of addressOwners) {
        if (owners.size > 1)
          expected.push({
            kind: "address",
            address,
            scopeKey: "global",
            nodeIds: [...owners].sort(),
          });
      }
      const expectedJson = sortedJson(expected);
      for (const node of base.nodes) {
        const nodeConflicts = sortedJson(
          node.topologyConflicts.filter(
            (conflict, index, all) =>
              all.findIndex(
                (candidate) =>
                  JSON.stringify(candidate) === JSON.stringify(conflict),
              ) === index,
          ),
        );
        assert.deepEqual(
          nodeConflicts,
          sortedJson(
            expected.filter((conflict) =>
              conflict.nodeIds.includes(node.nodeId),
            ),
          ),
          `seed=${seed} node=${node.nodeId}`,
        );
      }
      const actual = sortedJson(
        base.nodes.flatMap((node) => node.topologyConflicts),
      ).filter((value, index, all) => all.indexOf(value) === index);
      assert.deepEqual(actual, expectedJson, `seed=${seed}`);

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

      const parent = new Map<string, string>();
      const root = (key: string): string => {
        let current = key;
        while (parent.get(current) !== undefined)
          current = parent.get(current)!;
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
      const keyOf = ({ nodeId, value }: PortInput) =>
        JSON.stringify([nodeId, value.interface, value.cidr]);
      const localKey = ({ nodeId, value }: PortInput) =>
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
      const expectedScopes = new Map<
        string,
        { scopeKey: string; cidrs: string[] }
      >();
      const expectedNodeScopes = new Map<string, Set<string>>();
      for (const port of ports) {
        const scopeKey = `lan:${root(keyOf(port))}`;
        const scope = expectedScopes.get(scopeKey) ?? { scopeKey, cidrs: [] };
        scope.cidrs.push(port.value.cidr);
        expectedScopes.set(scopeKey, scope);
        const nodeScopes =
          expectedNodeScopes.get(port.nodeId) ?? new Set<string>();
        nodeScopes.add(scopeKey);
        expectedNodeScopes.set(port.nodeId, nodeScopes);
      }
      for (const scope of expectedScopes.values())
        scope.cidrs = [...new Set(scope.cidrs)].sort();
      const expectedLanScopes = [...expectedScopes.values()].sort(
        (left, right) => left.scopeKey.localeCompare(right.scopeKey),
      );

      const check = (observed: Observers, label: string) => {
        const graph = buildObservationGraph(11, observed);
        assert.deepEqual(
          graph.lanScopes,
          expectedLanScopes,
          `seed=${seed} ${label}`,
        );
        for (const node of graph.nodes) {
          assert.deepEqual(
            node.lanScopes,
            [...(expectedNodeScopes.get(node.nodeId) ?? [])].sort(),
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

import {
  isAddressInCidr,
  isLinkLocal,
  networkAddressSchema,
  type LanInterface,
  type TopologyOutput,
} from "./observation-envelope.ts";
import { topologyLeaseContains } from "./observation-state.ts";
import type {
  TopologyConflict,
  AttributeRevision,
  LanScope,
  NodeSurface,
  ScopedAddress,
  TopologyLink,
} from "./surfaces.ts";

export type ObservedTopology = {
  readonly identities: ReadonlyMap<string, string>;
  readonly observations: readonly { observerId: string; lastSelfAt: number }[];
  readonly intervals: readonly {
    observerId: string;
    observedAt: number;
    validTo: number;
    topology: TopologyOutput;
  }[];
  readonly attributeRevisions: readonly {
    nodeId: string;
    key: string;
    revision: AttributeRevision;
  }[];
};

export type ObservedNode = {
  nodeId: string;
  observerId?: string;
  identityAnchor?: string;
  onlineState: NodeSurface["onlineState"];
  claimAuthority: NodeSurface["claimAuthority"];
  lifecycle: NodeSurface["lifecycle"];
  lanScopes: string[];
  parentId?: string;
  addresses: ScopedAddress[];
  attributeRevisions: Record<string, AttributeRevision>;
  topologyConflicts: TopologyConflict[];
  discoveryName?: string;
  neighborContactActive?: boolean;
  lastSelfAt?: number;
  lastSeenAt?: number;
};

/** A peer with live self claims needs one distinct owner across all its anchors.
 * Without any current self claim, keep its previously discovered identity. */
export function resolveNeighborId<T>(
  anchors: readonly string[],
  owners: ReadonlyMap<string, ReadonlySet<T>>,
  fallback: () => T | undefined,
): T | undefined {
  const candidates = new Set<T>();
  for (const anchor of anchors) {
    for (const owner of owners.get(anchor) ?? []) candidates.add(owner);
  }
  if (candidates.size === 0) return fallback();
  return candidates.size === 1 ? candidates.values().next().value : undefined;
}

/** Shared anchors keep the earliest anchored node ID, even if an observer was enrolled earlier. */
export function planIdentityPromotion(
  anchorIds: readonly number[],
  observerNodeId: number | undefined,
) {
  const anchored = [...new Set(anchorIds)].sort((left, right) => left - right);
  const nodeId = anchored[0] ?? observerNodeId;
  const bound = new Set(anchored);
  if (observerNodeId !== undefined) bound.add(observerNodeId);
  if (nodeId !== undefined) bound.delete(nodeId);
  return { nodeId, aliases: [...bound].sort((left, right) => left - right) };
}

export type ObservationGraph = {
  at: number;
  nodes: ObservedNode[];
  lanScopes: LanScope[];
  links: TopologyLink[];
};

type NodeDraft = {
  id: string;
  observerId?: string;
  anchor?: string;
  lastSelfAt?: number;
  discovery?: { name: string; observedAt: number; observerId: string };
  neighborContactActive?: boolean;
  lastSeenAt?: number;
  active: boolean;
  hasSelfGlobal: boolean;
  hasSelfLan: boolean;
  lanScopes: Set<string>;
  addresses: ScopedAddress[];
  revisions: Record<string, AttributeRevision>;
  parentId?: string;
  conflicts: TopologyConflict[];
};

type LanPort = {
  nodeId: string;
  key: string;
  value: LanInterface;
  observedAt: number;
  witnesses: readonly (readonly [string, string])[];
};

function lanPort(
  nodeId: string,
  value: LanInterface,
  observedAt: number,
): LanPort {
  return {
    nodeId,
    key: JSON.stringify([nodeId, value.interface, value.cidr]),
    value,
    observedAt,
    witnesses: (value.neighbors ?? []).filter(
      ([address]) => !isLinkLocal(address),
    ),
  };
}

/** Keep legacy node/interface/CIDR keys as representatives while joining all subnets on each port. */
function broadcastDomains(ports: readonly LanPort[]) {
  const roots = new Map<string, string>();
  function root(key: string): string {
    let current = key;
    let parent = roots.get(current);
    while (parent !== undefined) {
      current = parent;
      parent = roots.get(current);
    }
    if (key !== current) roots.set(key, current);
    return current;
  }
  function join(left: string, right: string): void {
    const first = root(left);
    const second = root(right);
    if (first !== second)
      roots.set(
        first < second ? second : first,
        first < second ? first : second,
      );
  }
  const interfaces = new Map<string, string>();
  const witnessesByObserver = new Map<string, Map<string, string | null>>();
  const declared = new Map<string, Set<string>>();
  for (const { nodeId, value } of ports) {
    if (value.networkMembership === undefined) continue;
    const local = JSON.stringify([nodeId, value.interface]);
    const memberships = declared.get(local) ?? new Set<string>();
    const { namespace, id } = value.networkMembership;
    memberships.add(JSON.stringify([namespace, id]));
    declared.set(local, memberships);
  }
  for (const { nodeId, key, value, witnesses } of ports) {
    const local = JSON.stringify([nodeId, value.interface]);
    const representative = interfaces.get(local) ?? key;
    interfaces.set(local, representative);
    join(key, representative);
    const memberships = declared.get(local);
    // Conflicting self observations cannot attest continuity to another interface.
    if (memberships !== undefined && memberships.size > 1) continue;
    const membership = memberships?.values().next().value;
    const pairs =
      value.mac === undefined
        ? witnesses
        : [...witnesses, [value.address, value.mac] as const];
    for (const [ip, mac] of pairs) {
      const pair = JSON.stringify([membership, ip, mac]);
      const observers =
        witnessesByObserver.get(pair) ?? new Map<string, string | null>();
      const previous = observers.get(nodeId);
      // A repeated pair on separate local VLANs cannot identify either port to other observers.
      observers.set(
        nodeId,
        previous === undefined || previous === representative
          ? representative
          : null,
      );
      witnessesByObserver.set(pair, observers);
    }
  }
  for (const observers of witnessesByObserver.values()) {
    let first: string | undefined;
    for (const port of observers.values()) {
      if (port === null) continue;
      if (first === undefined) first = port;
      else join(first, port);
    }
  }
  function scopeFor(port: LanPort): string {
    return `lan:${root(port.key)}`;
  }
  const networks = new Map<string, Set<string>>();
  const scopeMemberships = new Map<string, string | null>();
  for (const port of ports) {
    const scopeKey = scopeFor(port);
    const cidrs = networks.get(scopeKey) ?? new Set<string>();
    cidrs.add(port.value.cidr);
    networks.set(scopeKey, cidrs);
    const memberships = declared.get(
      JSON.stringify([port.nodeId, port.value.interface]),
    );
    if (memberships !== undefined) {
      const membership =
        memberships.size === 1 ? memberships.values().next().value! : null;
      scopeMemberships.set(scopeKey, membership);
    }
  }
  const lanScopes: LanScope[] = [...networks].map(([scopeKey, cidrs]) => ({
    scopeKey,
    cidrs: [...cidrs].sort(),
  }));
  lanScopes.sort((left, right) => left.scopeKey.localeCompare(right.scopeKey));
  const displayScopes = lanScopes.map(({ scopeKey, cidrs }) => {
    const local = cidrs.filter((cidr) =>
      ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"].some(
        (range) => isAddressInCidr(cidr.split("/")[0]!, range),
      ),
    );
    return { scopeKey, cidrs: local.length ? local : cidrs };
  });
  return { scopeFor, lanScopes, displayScopes, scopeMemberships };
}

export function stringAttribute(
  revisions: Readonly<Record<string, AttributeRevision>>,
  key: string,
): string | undefined {
  const revision = revisions[key];
  return revision !== undefined &&
    typeof revision.value === "string" &&
    revision.value.trim() !== ""
    ? revision.value
    : undefined;
}

function observeNode(
  draft: NodeDraft,
  conflicts: TopologyConflict[],
): ObservedNode {
  const {
    id,
    active,
    lastSelfAt,
    lastSeenAt,
    addresses,
    revisions,
    observerId,
    anchor,
    parentId,
  } = draft;
  const declaredLifecycle = stringAttribute(revisions, "sys.lifecycle");
  const lifecycle =
    declaredLifecycle === "ephemeral" ? declaredLifecycle : "alwaysOn";
  const onlineState =
    lastSelfAt === undefined
      ? "unmanaged"
      : active
        ? "up"
        : lifecycle === "ephemeral"
          ? "asleep"
          : "offline";
  return {
    nodeId: id,
    onlineState,
    lifecycle,
    ...(observerId === undefined ? {} : { observerId }),
    ...(anchor === undefined ? {} : { identityAnchor: anchor }),
    claimAuthority: lastSelfAt === undefined ? "neighbor" : "self",
    lanScopes: [...draft.lanScopes].sort(),
    ...(parentId === undefined ? {} : { parentId }),
    addresses,
    attributeRevisions: lastSelfAt === undefined ? {} : revisions,
    ...(draft.discovery === undefined || lastSelfAt !== undefined
      ? {}
      : { discoveryName: draft.discovery.name }),
    ...(draft.neighborContactActive === undefined || lastSelfAt !== undefined
      ? {}
      : { neighborContactActive: draft.neighborContactActive }),
    topologyConflicts: conflicts,
    ...(lastSelfAt === undefined ? {} : { lastSelfAt }),
    ...(lastSeenAt === undefined ? {} : { lastSeenAt }),
  };
}

function addressKey(scopeKey: string, address: string): string {
  return JSON.stringify([scopeKey, address]);
}

/** An address endpoint retained by user knowledge has no current connectivity evidence. */
export function unobservedAddressNode(
  nodeId: string,
  { address, scopeKey }: { address: string; scopeKey: string },
): ObservedNode {
  const scope = scopeKey.startsWith("host:")
    ? "host"
    : scopeKey.startsWith("lan:")
      ? "lan"
      : "global";
  return {
    nodeId,
    identityAnchor: address,
    onlineState: "unmanaged",
    claimAuthority: "neighbor",
    lifecycle: "alwaysOn",
    lanScopes: scope === "lan" ? [scopeKey] : [],
    addresses: [
      {
        address,
        scopeKey,
        scope,
        addressRole: "owned",
        claimAuthority: "neighbor",
      },
    ],
    attributeRevisions: {},
    topologyConflicts: [],
  };
}

/** A shared next hop's published ID preserves its address and broadcast domain. */
export function addressOfGatewayNode(
  nodeId: string,
): { address: string; scopeKey: string } | undefined {
  if (!nodeId.startsWith("gateway:")) return undefined;
  try {
    const key: unknown = JSON.parse(nodeId.slice("gateway:".length));
    if (!Array.isArray(key) || key.length !== 2) return undefined;
    const [scopeKey, address] = key;
    if (typeof scopeKey !== "string" || !scopeKey.startsWith("lan:"))
      return undefined;
    return { scopeKey, address: networkAddressSchema.parse(address) };
  } catch {
    return undefined;
  }
}

function addAddress(node: NodeDraft, entry: ScopedAddress): void {
  if (!isLinkLocal(entry.address)) node.addresses.push(entry);
}

function reconcileAddresses(nodes: ReadonlyMap<string, NodeDraft>): void {
  const owners = new Map<string, Set<string>>();
  for (const node of nodes.values()) {
    for (const {
      address,
      scopeKey,
      addressRole,
      claimAuthority,
    } of node.addresses) {
      if (addressRole !== "owned" || claimAuthority !== "self") continue;
      const key = addressKey(scopeKey, address);
      const ids = owners.get(key) ?? new Set<string>();
      ids.add(node.id);
      owners.set(key, ids);
    }
  }
  for (const node of nodes.values()) {
    const addresses = new Map<string, ScopedAddress>();
    for (const entry of node.addresses) {
      const ownedKey = addressKey(entry.scopeKey, entry.address);
      if (
        entry.claimAuthority === "neighbor" &&
        entry.addressRole === "owned" &&
        owners.has(ownedKey)
      )
        continue;
      const key = JSON.stringify([ownedKey, entry.addressRole]);
      if (!addresses.has(key) || entry.claimAuthority === "self")
        addresses.set(key, entry);
    }
    node.addresses = [...addresses.values()].sort(
      (first, second) =>
        first.scope.localeCompare(second.scope) ||
        first.address.localeCompare(second.address) ||
        first.scopeKey.localeCompare(second.scopeKey) ||
        first.addressRole.localeCompare(second.addressRole),
    );
    for (const entry of node.addresses) {
      if (entry.addressRole !== "owned") continue;
      const ids = owners.get(addressKey(entry.scopeKey, entry.address));
      if (ids === undefined || ids.size < 2) continue;
      node.conflicts.push({
        kind: "address",
        address: entry.address,
        scopeKey: entry.scopeKey,
        nodeIds: [...ids].sort(),
      });
    }
  }
}

/** Stitches the effective declarations at one observation time into the observation graph. */
export function buildObservationGraph(
  at: number,
  observed: ObservedTopology,
  retired: ReadonlySet<string> = new Set(),
): ObservationGraph {
  return collectObservationGraph(at, observed, retired).project();
}

/** Retain all observed subnets for address binding before user references determine bridge visibility. */
export function collectObservationGraph(
  at: number,
  observed: ObservedTopology,
  retired: ReadonlySet<string>,
) {
  const nodes = new Map<string, NodeDraft>();
  function node(id: string): NodeDraft {
    let draft = nodes.get(id);
    if (draft === undefined) {
      draft = {
        id,
        conflicts: [],
        active: false,
        hasSelfGlobal: false,
        hasSelfLan: false,
        lanScopes: new Set(),
        addresses: [],
        revisions: Object.create(null) as Record<string, AttributeRevision>,
      };
      nodes.set(id, draft);
    }
    return draft;
  }
  for (const { observerId, lastSelfAt } of observed.observations) {
    const id = observed.identities.get(`observer:${observerId}`);
    if (id === undefined || retired.has(id)) continue;
    const draft = node(id);
    draft.lastSeenAt = Math.max(draft.lastSeenAt ?? -Infinity, lastSelfAt);
    // Ties between observers of the same node must not depend on input order.
    if (
      draft.lastSelfAt === undefined ||
      lastSelfAt > draft.lastSelfAt ||
      (lastSelfAt === draft.lastSelfAt &&
        draft.observerId !== undefined &&
        observerId < draft.observerId)
    ) {
      draft.lastSelfAt = lastSelfAt;
      draft.observerId = observerId;
    }
  }
  const links = new Map<string, TopologyLink>();
  function addLink(
    sourceId: string,
    targetId: string,
    kind: TopologyLink["kind"],
  ): void {
    if (sourceId === targetId) return;
    const linkId = JSON.stringify([kind, sourceId, targetId]);
    links.set(linkId, { linkId, sourceId, targetId, kind });
  }
  const active = observed.intervals.flatMap((interval) => {
    const { observerId, topology, observedAt } = interval;
    const id = observed.identities.get(`observer:${observerId}`);
    return id === undefined ||
      retired.has(id) ||
      !topologyLeaseContains(interval, at)
      ? []
      : [{ draft: node(id), topology, observedAt, observerId }];
  });
  function report(conflict: TopologyConflict) {
    for (const id of conflict.nodeIds) node(id).conflicts.push(conflict);
  }
  const anchorOwners = new Map<string, Set<string>>();
  const selfAnchors = new Map<string, string>();
  const ports: LanPort[] = [];
  const hostsByMac = new Map<string, Set<string>>();
  const macOwners = new Map<string, Set<string>>();
  function addMacOwner(mac: string | undefined, owner: string): void {
    if (mac === undefined) return;
    const owners = macOwners.get(mac) ?? new Set<string>();
    owners.add(owner);
    macOwners.set(mac, owners);
  }
  for (const { draft, topology, observedAt } of active) {
    draft.active = true;
    for (const anchor of topology.anchors ?? []) {
      const selected = selfAnchors.get(draft.id);
      // Pick from the whole anchor set so interval and anchor order cannot change the display anchor.
      if (selected === undefined || anchor < selected)
        selfAnchors.set(draft.id, anchor);
      const owners = anchorOwners.get(anchor) ?? new Set<string>();
      owners.add(draft.id);
      anchorOwners.set(anchor, owners);
    }
    draft.hasSelfGlobal ||= topology.globalAddresses !== undefined;
    draft.hasSelfLan ||= topology.lanInterfaces !== undefined;
    for (const { address, role } of topology.globalAddresses ?? []) {
      addAddress(draft, {
        address,
        addressRole: role,
        scope: "global",
        scopeKey: "global",
        claimAuthority: "self",
      });
    }
    for (const { address } of topology.hostAddresses ?? []) {
      addAddress(draft, {
        address,
        addressRole: "owned",
        scope: "host",
        scopeKey: `host:${draft.id}`,
        claimAuthority: "self",
      });
    }
    for (const value of topology.lanInterfaces ?? []) {
      addMacOwner(value.mac, draft.id);
      if (!isLinkLocal(value.address))
        ports.push(lanPort(draft.id, value, observedAt));
    }
    for (const { mac } of topology.hostedGuestMacs ?? []) {
      const hosts = hostsByMac.get(mac) ?? new Set<string>();
      hosts.add(draft.id);
      hostsByMac.set(mac, hosts);
    }
  }
  function nodeIdForNeighbor(anchors: readonly string[]) {
    // Canonical order keeps both live-owner resolution and the stored-identity fallback permutation invariant.
    const canonical = [...anchors].sort();
    return resolveNeighborId(canonical, anchorOwners, () => {
      for (const anchor of canonical) {
        const id = observed.identities.get(`anchor:${anchor}`);
        if (id !== undefined) return id;
      }
      return undefined;
    });
  }
  for (const [anchor, owners] of anchorOwners) {
    if (owners.size > 1)
      report({ kind: "anchor", anchor, nodeIds: [...owners].sort() });
  }
  const { scopeFor, lanScopes, displayScopes, scopeMemberships } =
    broadcastDomains(ports);
  const portsByNode = new Map<string, LanPort[]>();
  const lanOwners = new Map<string, Set<string>>();
  const routable = new Set<string>();
  const scopeAliases = new Map<string, string>();
  for (const port of ports) {
    const scopeKey = scopeFor(port);
    const { address } = port.value;
    const ownersKey = addressKey(scopeKey, address);
    const owners = lanOwners.get(ownersKey) ?? new Set<string>();
    owners.add(port.nodeId);
    lanOwners.set(ownersKey, owners);
    const owner = node(port.nodeId);
    owner.lanScopes.add(scopeKey);
    const global = owner.addresses.some(
      (entry) =>
        entry.address === address &&
        entry.scope === "global" &&
        entry.addressRole === "owned",
    );
    scopeAliases.set(`lan:${port.key}`, scopeKey);
    if (port.value.gatewayIp !== undefined || (!port.value.bridge && !global))
      routable.add(scopeKey);
    if (!global)
      addAddress(owner, {
        address,
        addressRole: "owned",
        scope: "lan",
        scopeKey,
        claimAuthority: "self",
      });
    const matching = portsByNode.get(port.nodeId) ?? [];
    matching.push(port);
    portsByNode.set(port.nodeId, matching);
  }
  for (const { draft, topology, observedAt, observerId } of active) {
    for (const peer of topology.neighbors ?? []) {
      const id = nodeIdForNeighbor(peer.anchors);
      if (id === undefined || id === draft.id || retired.has(id)) continue;
      const discovered = node(id);
      const isActive = peer.contact?.active !== false;
      const contactAt = isActive ? observedAt : peer.contact?.lastSeenAt;
      discovered.neighborContactActive =
        (discovered.neighborContactActive ?? false) || isActive;
      if (contactAt !== undefined)
        discovered.lastSeenAt = Math.max(
          discovered.lastSeenAt ?? contactAt,
          contactAt,
        );
      const previous = discovered.discovery;
      if (
        peer.name !== undefined &&
        (previous === undefined ||
          observedAt > previous.observedAt ||
          (observedAt === previous.observedAt &&
            (observerId < previous.observerId ||
              (observerId === previous.observerId &&
                peer.name < previous.name))))
      ) {
        discovered.discovery = { name: peer.name, observedAt, observerId };
      }
      for (const anchor of peer.anchors) {
        if (discovered.anchor === undefined || anchor < discovered.anchor)
          discovered.anchor = anchor;
      }
      addLink(draft.id, id, "neighbor");
      if (!discovered.hasSelfGlobal) {
        for (const address of peer.globalAddresses ?? []) {
          addAddress(discovered, {
            address,
            addressRole: "owned",
            scope: "global",
            scopeKey: "global",
            claimAuthority: "neighbor",
          });
        }
      }
      if (!discovered.hasSelfLan) {
        for (const address of peer.lanAddresses ?? []) {
          for (const port of portsByNode.get(draft.id) ?? []) {
            if (
              port.value.interface !== address.interface ||
              port.value.cidr !== address.cidr
            )
              continue;
            const matching = port.witnesses.filter(
              ([ip, mac]) =>
                ip === address.address &&
                (address.mac === undefined || address.mac === mac),
            );
            if (matching.length > 0) {
              const macs = new Set(matching.map(([, mac]) => mac));
              if (macs.size === 1) addMacOwner(macs.values().next().value, id);
              addAddress(discovered, {
                address: address.address,
                addressRole: "owned",
                scope: "lan",
                scopeKey: scopeFor(port),
                claimAuthority: "neighbor",
              });
            }
          }
        }
      }
    }
  }
  const gatewayGroups = new Map<
    string,
    {
      address: string;
      scopeKey: string;
      sources: Set<string>;
      lastSeenAt: number;
    }
  >();
  for (const port of ports) {
    const address = port.value.gatewayIp;
    if (address === undefined || isLinkLocal(address)) continue;
    const scopeKey = scopeFor(port);
    const key = addressKey(scopeKey, address);
    const group = gatewayGroups.get(key) ?? {
      address,
      scopeKey,
      sources: new Set<string>(),
      lastSeenAt: port.observedAt,
    };
    group.sources.add(port.nodeId);
    group.lastSeenAt = Math.max(group.lastSeenAt, port.observedAt);
    gatewayGroups.set(key, group);
  }
  for (const [
    key,
    { address, scopeKey, sources, lastSeenAt },
  ] of gatewayGroups) {
    const owners = lanOwners.get(key);
    let targetId: string;
    if (owners !== undefined) {
      // Multiple self owners are an address conflict, so no unique route can be asserted.
      const ownerId = owners.values().next().value;
      if (owners.size !== 1 || ownerId === undefined) continue;
      targetId = ownerId;
    } else if (sources.size >= 2) {
      targetId = `gateway:${key}`;
      if (retired.has(targetId)) continue;
      const gateway = node(targetId);
      gateway.lastSeenAt = lastSeenAt;
      addAddress(gateway, {
        address,
        addressRole: "owned",
        scope: "lan",
        scopeKey,
        claimAuthority: "neighbor",
      });
    } else {
      continue;
    }
    for (const sourceId of sources) addLink(sourceId, targetId, "gateway");
  }
  for (const draft of nodes.values()) {
    for (const entry of draft.addresses) {
      if (entry.scope === "lan") draft.lanScopes.add(entry.scopeKey);
    }
  }
  const parents = new Map<string, { hosts: Set<string>; macs: Set<string> }>();
  const ambiguous = new Set<string>();
  for (const [mac, hosts] of hostsByMac) {
    const owners = macOwners.get(mac);
    if (!owners?.size) continue;
    if (owners.size > 1) {
      for (const owner of owners) ambiguous.add(owner);
      report({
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
  for (const [child, { hosts, macs }] of parents) {
    if (hosts.size > 1) {
      report({
        kind: "parent",
        reason: "multipleHosts",
        ...(macs.size === 1 ? { mac: [...macs][0]! } : {}),
        nodeIds: [...new Set([child, ...hosts])].sort(),
      });
    } else if (!ambiguous.has(child)) {
      node(child).parentId = [...hosts][0]!;
    }
  }
  // Trace each unique-parent chain once, removing every edge inside a cycle.
  const visited = new Set<string>();
  for (const child of [...parents.keys()].sort()) {
    const path = new Set<string>();
    let current: string | undefined = child;
    while (current !== undefined && !visited.has(current)) {
      visited.add(current);
      path.add(current);
      current = nodes.get(current)?.parentId;
    }
    if (current !== undefined && path.has(current)) {
      const chain = [...path];
      const nodeIds = chain.slice(chain.indexOf(current)).sort();
      for (const id of nodeIds) delete node(id).parentId;
      report({ kind: "parent", reason: "cycle", nodeIds });
    }
  }
  for (const { nodeId, key, revision } of observed.attributeRevisions) {
    const draft = nodes.get(nodeId);
    if (draft !== undefined) draft.revisions[key] = revision;
  }
  reconcileAddresses(nodes);
  const graph: ObservationGraph = {
    at,
    nodes: [...nodes.values()]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((draft) =>
        observeNode(
          draft,
          draft.conflicts.sort((a, b) =>
            JSON.stringify(a).localeCompare(JSON.stringify(b)),
          ),
        ),
      ),
    lanScopes,
    links: [...links.values()].sort((left, right) =>
      left.linkId.localeCompare(right.linkId),
    ),
  };
  // A witnessed neighbor address alone does not promote its owner to a graph node.
  const solitary = new Map<string, string>();
  for (const member of graph.nodes) {
    for (const scopeKey of member.lanScopes) {
      if (solitary.has(scopeKey)) routable.add(scopeKey);
      else solitary.set(scopeKey, member.nodeId);
    }
  }
  for (const scopeKey of routable) solitary.delete(scopeKey);
  function scopeForBinding(scopeKey: string) {
    return scopeAliases.get(scopeKey) ?? scopeKey;
  }
  function project(
    references: Iterable<Pick<ObservedNode, "nodeId" | "lanScopes">> = [],
  ): ObservationGraph {
    const hidden = new Map(solitary);
    for (const ref of references) {
      for (const scope of ref.lanScopes) {
        const scopeKey = scopeForBinding(scope);
        if (hidden.get(scopeKey) !== ref.nodeId) hidden.delete(scopeKey);
      }
    }
    return {
      ...graph,
      lanScopes: displayScopes.filter((scope) => !hidden.has(scope.scopeKey)),
      nodes: graph.nodes.map((node) => {
        if (!node.lanScopes.some((scope) => hidden.has(scope))) return node;
        const addresses = new Map<string, ScopedAddress>();
        for (const entry of node.addresses) {
          const address = hidden.has(entry.scopeKey)
            ? {
                ...entry,
                scope: "host" as const,
                scopeKey: `host:${node.nodeId}`,
              }
            : entry;
          addresses.set(
            JSON.stringify([
              address.scopeKey,
              address.addressRole,
              address.address,
            ]),
            address,
          );
        }
        return {
          ...node,
          lanScopes: node.lanScopes.filter((scope) => !hidden.has(scope)),
          addresses: [...addresses.values()],
        };
      }),
    };
  }
  return {
    graph,
    scopeAliases,
    scopeMemberships,
    project,
    nodeIdForNeighbor,
    anchorOwners,
    selfAnchors,
  };
}

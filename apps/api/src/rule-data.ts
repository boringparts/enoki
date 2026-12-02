import { createHash } from "node:crypto";

import {
  addressOfGatewayNode,
  collectObservationGraph,
  counterWindowStart,
  isAddressInCidr,
  networkAddressSchema,
  projectTopologySurface,
  unobservedAddressNode,
  type CheckHeader,
  type CheckVerdict,
  type LanScope,
  type NodeSurface,
  type ObservationGraph,
  type ScopedAddress,
} from "@enoki/core";
import type {
  CenterDatabase,
  CheckBinding,
  RuleActivation,
  RuleRevision,
} from "@enoki/db";
import {
  attributeType,
  createCheckRunner,
  type CheckRead,
  type CheckReading,
  type RuleCatalog,
} from "@enoki/engine";

import type { Observability } from "./observability.ts";

function readGraph(
  database: CenterDatabase,
  at: number,
  retired: ReadonlySet<string>,
) {
  const observations = database.readObservations(at);
  const peerContacts = new Map<string, number | undefined>();
  const tailnetContacts = new Map<string, number>();
  for (const { nodeId, key, revision } of observations.attributeRevisions) {
    if (
      key === "overlay.tailnet.last_seen_at" &&
      typeof revision.value === "number" &&
      revision.value >= 0 &&
      revision.value <= revision.lastConfirmedMs
    )
      tailnetContacts.set(nodeId, revision.value);
  }
  for (const { nodeId, key, revision } of observations.attributeRevisions) {
    if (key !== "overlay.tailnet.online" || revision.value !== false) continue;
    // Listing an offline peer attests no new contact; some daemons omit LastSeen.
    peerContacts.set(
      nodeId,
      tailnetContacts.get(nodeId) ??
        database.lastAttributeConfirmationAt(
          nodeId,
          key,
          revision.claimAuthority,
          true,
          at,
        ),
    );
  }
  return collectObservationGraph(
    at,
    { ...observations, peerContacts },
    retired,
  );
}

export function observationFrame(
  database: CenterDatabase,
  at: number,
  includeRetiredNode?: string,
) {
  const retired = database.readRetiredNodeIds(at, includeRetiredNode);
  const evidence = readGraph(database, at, retired);
  const { graph } = evidence;
  const snapshots = new Map([[at, evidence]]);
  function evidenceAt(time: number) {
    let snapshot = snapshots.get(time);
    if (snapshot === undefined) {
      snapshot = readGraph(database, time, database.readRetiredNodeIds(time));
      snapshots.set(time, snapshot);
    }
    return snapshot;
  }
  function graphAt(time: number): ObservationGraph {
    return evidenceAt(time).graph;
  }
  function scopeForBinding(scopeKey: string, observedAt?: number) {
    const current = evidence.scopeAliases.get(scopeKey);
    if (current !== undefined) return current;
    if (!scopeKey.startsWith("lan:") || observedAt === undefined)
      return scopeKey;
    // A representative port can expire. Only ports from the bound domain
    // can attest continuity, and surviving witnesses must still agree.
    const successors = new Set<string>();
    for (const [port, domain] of evidenceAt(observedAt).scopeAliases) {
      const successor = evidence.scopeAliases.get(port);
      if (domain === scopeKey && successor !== undefined)
        successors.add(successor);
    }
    return successors.size === 1 ? [...successors][0]! : scopeKey;
  }
  function boundAddress(binding: CheckBinding, activatedAt?: number) {
    const target = checkTargetAddress(binding, graphAt, activatedAt, database);
    return (
      target && {
        address: target.address,
        scopeKey: scopeForBinding(target.scopeKey, activatedAt),
      }
    );
  }
  const current = new Set(graph.nodes.map(({ nodeId }) => nodeId));
  const guardrails = database.readGuardrails(at);
  const referenced = new Set(guardrails.keys());
  if (includeRetiredNode !== undefined) referenced.add(includeRetiredNode);
  for (const file of database.readCaseIndex()) {
    if (file.createdAt <= at) for (const id of file.nodeIds) referenced.add(id);
  }
  const targetMembers: Pick<
    ObservationGraph["nodes"][number],
    "nodeId" | "lanScopes"
  >[] = [];
  for (const { binding, activatedAt } of database.readRules(at)) {
    referenced.add(binding.sourceId);
    if (binding.targetId !== undefined && binding.targetAddress === undefined)
      referenced.add(binding.targetId);
    if (
      binding.targetAddress &&
      binding.targetId &&
      !retired.has(binding.targetId)
    ) {
      const target = boundAddress(binding, activatedAt)!;
      const { scopeKey } = target;
      const owner = graph.nodes.find((n) =>
        n.addresses.some(
          (entry) =>
            entry.addressRole === "owned" &&
            entry.scopeKey === scopeKey &&
            entry.address === target.address,
        ),
      );
      targetMembers.push({
        nodeId: owner?.nodeId ?? binding.targetId,
        lanScopes: [scopeKey],
      });
    }
  }
  const retained = new Set<string>();
  const retainedNodes: ObservationGraph["nodes"] = [];
  for (const id of referenced) {
    const nodeId = database.resolveNodeId(id);
    if (current.has(nodeId) || retained.has(nodeId) || retired.has(nodeId))
      continue;
    const storedTarget = nodeId.startsWith("address-")
      ? database.readAddressTarget(nodeId, at)
      : undefined;
    const address =
      storedTarget === undefined
        ? undefined
        : boundAddress(storedTarget.binding, storedTarget.activatedAt);
    if (address !== undefined) {
      retainedNodes.push(unobservedAddressNode(nodeId, address));
      retained.add(nodeId);
      continue;
    }
    let peer: ObservationGraph["nodes"][number] | undefined;
    let peerAt: number | undefined;
    const gateway = addressOfGatewayNode(nodeId);
    if (gateway === undefined) {
      const lastAt = database.lastObservedAt(nodeId, at);
      if (lastAt !== undefined && lastAt !== at) peerAt = lastAt;
    } else {
      // A gateway ID alone carries no proof it existed in this broadcast domain at this time.
      for (const time of database.sharedGatewayObservationTimes(
        gateway.address,
        at,
      )) {
        if (time === at) continue;
        peer = graphAt(time).nodes.find((node) => node.nodeId === nodeId);
        if (peer !== undefined) {
          peerAt = time;
          break;
        }
      }
    }
    if (peerAt === undefined) continue;
    peer ??= graphAt(peerAt).nodes.find((node) => node.nodeId === nodeId);
    if (peer?.claimAuthority !== "neighbor") continue;
    // Keep the last known route and identity without asserting a live topology link or ownership.
    const { parentId: _parentId, ...node } = peer;
    retainedNodes.push({
      ...node,
      lanScopes: [
        ...new Set(
          node.lanScopes.map((scope) => scopeForBinding(scope, peerAt)),
        ),
      ],
      addresses: node.addresses.map((entry) => ({
        ...entry,
        scopeKey: scopeForBinding(entry.scopeKey, peerAt),
      })),
      onlineState: "unmanaged",
      topologyConflicts: [],
    });
    retained.add(nodeId);
  }
  const projected = evidence.project([...targetMembers, ...retainedNodes]);
  const observedNodes = [...projected.nodes, ...retainedNodes];
  observedNodes.sort((left, right) => left.nodeId.localeCompare(right.nodeId));
  const topology = projectTopologySurface(
    { ...projected, nodes: observedNodes },
    undefined,
    guardrails,
  );
  const references = new Map<string, Set<string>>();
  for (const { nodeId, title } of topology.nodes) {
    const observed = observedNodes.find((node) => node.nodeId === nodeId);
    for (const ref of [nodeId, title, observed?.observerId]) {
      if (ref === undefined) continue;
      const ids = references.get(ref) ?? new Set<string>();
      ids.add(nodeId);
      references.set(ref, ids);
    }
  }
  const refs = Object.fromEntries(
    [...references].flatMap(([ref, ids]) => {
      if (topology.nodes.some(({ nodeId }) => nodeId === ref))
        return [[ref, ref]];
      return ids.size === 1 ? [[ref, [...ids][0]!]] : [];
    }),
  );
  return {
    topology,
    retired,
    retained,
    graphAt,
    boundAddress,
    scopeForBinding,
    nodeIdForNeighbor: evidence.nodeIdForNeighbor,
    nodes: new Map(topology.nodes.map((node) => [node.nodeId, node])),
    refs,
  };
}

export type ObservationFrame = ReturnType<typeof observationFrame>;

function checkAddressScopes(
  address: string,
  scope: string | undefined,
  sourceId: string,
  sourceScopes: readonly string[],
  lanScopes: readonly LanScope[],
  nodes: Iterable<{ addresses: readonly ScopedAddress[] }>,
): string[] {
  function matches(scopeKey: string, kind: string): boolean {
    return scope === undefined
      ? kind === "global" ||
          sourceScopes.includes(scopeKey) ||
          scopeKey === `host:${sourceId}`
      : scopeKey === scope ||
          (kind === scope && sourceScopes.includes(scopeKey)) ||
          (scope === "host" && scopeKey === `host:${sourceId}`);
  }
  const scopes = new Set<string>();
  for (const node of nodes) {
    for (const entry of node.addresses) {
      if (
        entry.addressRole === "owned" &&
        entry.address === address &&
        matches(entry.scopeKey, entry.scope)
      )
        scopes.add(entry.scopeKey);
    }
  }
  if ((scope === undefined || scope === "lan") && scopes.size === 0) {
    for (const lan of lanScopes) {
      if (
        sourceScopes.includes(lan.scopeKey) &&
        lan.cidrs.some((cidr) => isAddressInCidr(address, cidr))
      )
        scopes.add(lan.scopeKey);
    }
  }
  return [...scopes];
}

export function observedCatalog(
  database: CenterDatabase,
  frame: ObservationFrame,
  active: readonly { binding: { refs: Record<string, string> } }[],
): RuleCatalog {
  const attributes = new Map<string, Set<string>>();
  const metricKeys = new Set<string>();
  const nodeRefs = new Set(Object.keys(frame.refs));
  for (const { binding } of active)
    for (const ref of Object.keys(binding.refs)) nodeRefs.add(ref);

  for (const node of frame.nodes.values()) {
    for (const key of database.listMetricKeys(node.nodeId, frame.topology.at))
      metricKeys.add(key);
    for (const [key, value] of Object.entries(node.attributes)) {
      const types = attributes.get(key) ?? new Set<string>();
      types.add(attributeType(value));
      attributes.set(key, types);
    }
  }
  return { nodeRefs, attributes, metricKeys };
}

export function resolveCheckBinding(
  header: CheckHeader,
  frame: ObservationFrame,
  revision?: RuleRevision,
): CheckBinding {
  const previous = revision?.binding;
  function resolve(ref: string): string {
    if (Object.hasOwn(frame.refs, ref)) return frame.refs[ref]!;
    throw new Error(`Unknown or ambiguous node reference: ${ref}.`);
  }
  const sourceId =
    previous?.header.source === header.source
      ? previous.sourceId
      : resolve(header.source);
  const refs = { ...frame.refs, ...previous?.refs };
  refs[header.source] = sourceId;
  const binding: CheckBinding = { kind: "check", header, sourceId, refs };
  if (header.target === undefined) return binding;
  if ("node" in header.target) {
    const oldTarget = previous?.header.target;
    const ref = header.target.node;
    const targetId =
      oldTarget !== undefined && "node" in oldTarget && oldTarget.node === ref
        ? (previous?.targetId ?? resolve(ref))
        : resolve(ref);
    refs[ref] = targetId;
    return { ...binding, targetId };
  }

  const address = networkAddressSchema.parse(header.target.address);
  const oldTarget = previous?.header.target;
  if (
    previous?.targetAddress &&
    previous.targetId &&
    sourceId === previous.sourceId &&
    oldTarget &&
    "address" in oldTarget &&
    address === previous.targetAddress.address &&
    oldTarget.scope === header.target.scope
  )
    return {
      ...binding,
      targetId: previous.targetId,
      targetAddress: {
        ...frame.boundAddress(previous, revision?.activatedAt)!,
        scopeResolved: true,
      },
    };
  const evidence = frame.graphAt(frame.topology.at);
  const sourceScopes =
    evidence.nodes.find((node) => node.nodeId === sourceId)?.lanScopes ?? [];
  const scope = header.target.scope;
  const knownScopes = checkAddressScopes(
    address,
    scope === undefined ? undefined : frame.scopeForBinding(scope),
    sourceId,
    sourceScopes,
    evidence.lanScopes,
    [...frame.nodes.values()].filter(
      ({ nodeId }) => !frame.retained.has(nodeId),
    ),
  );
  if (knownScopes.length > 1)
    throw new Error(
      `Ambiguous check target address: ${address}. Specify its scope.`,
    );

  const scopeKey =
    knownScopes[0] ??
    (scope === "host"
      ? `host:${sourceId}`
      : scope === "lan"
        ? (sourceScopes[0] ?? `lan:${sourceId}`)
        : (scope ?? "global"));
  const targetId = `address-${createHash("sha256")
    .update(JSON.stringify([scopeKey, address]))
    .digest("hex")
    .slice(0, 24)}`;
  return {
    ...binding,
    targetId,
    targetAddress: { address, scopeKey, scopeResolved: true },
  };
}

function checkTargetAddress(
  binding: CheckBinding,
  graphAt: (time: number) => ObservationGraph,
  activatedAt: number | undefined,
  database: CenterDatabase,
) {
  const { targetAddress, header } = binding;
  if (
    targetAddress === undefined ||
    targetAddress.scopeResolved === true ||
    activatedAt === undefined ||
    header.target === undefined ||
    "node" in header.target ||
    header.target.scope !== undefined
  )
    return targetAddress;

  // Old unscoped checks picked a fallback by counting the source's LANs.
  // Use the activation frame and preserve the published endpoint ID.
  const { address } = targetAddress;
  const initial = graphAt(activatedAt);
  const sourceId = database.resolveNodeId(binding.sourceId);
  const source = initial.nodes.find(({ nodeId }) => nodeId === sourceId);
  if (source === undefined) return targetAddress;
  const possible = checkAddressScopes(
    address,
    undefined,
    sourceId,
    source.lanScopes,
    initial.lanScopes,
    initial.nodes,
  );
  if (possible.length > 1) return targetAddress;
  return { address, scopeKey: possible[0] ?? "global" };
}

export function checkTarget(
  {
    binding,
    activatedAt,
  }: Pick<RuleActivation, "binding"> & { activatedAt?: number },
  frame: ObservationFrame,
  database: CenterDatabase,
) {
  const { targetId } = binding;
  const targetAddress = frame.boundAddress(binding, activatedAt);
  if (targetAddress !== undefined) {
    const matched = [...frame.nodes.values()].filter(
      ({ nodeId, addresses }) =>
        !frame.retained.has(nodeId) &&
        addresses.some(
          ({ address, scopeKey, addressRole }) =>
            addressRole === "owned" &&
            address === targetAddress.address &&
            scopeKey === targetAddress.scopeKey,
        ),
    );
    if (matched.length === 1)
      return { nodeId: matched[0]?.nodeId, targetAddress };
  }
  return {
    nodeId:
      targetId === undefined ? undefined : database.resolveNodeId(targetId),
    targetAddress,
  };
}

/** Resolve the endpoints at observation time; late evaluation also honors retirements since then. */
export function checkIsRetired(
  rule: RuleActivation,
  frame: ObservationFrame,
  database: CenterDatabase,
  retired = frame.retired,
): boolean {
  if (retired.size === 0) return false;
  const { nodeId } = checkTarget(rule, frame, database);
  return (
    retired.has(database.resolveNodeId(rule.binding.sourceId)) ||
    (nodeId !== undefined && retired.has(nodeId))
  );
}

export function evaluateCheck(
  database: CenterDatabase,
  frame: ObservationFrame,
  rule: RuleActivation,
  now: number,
  report: Observability["checkEvaluationFinished"],
  {
    onRead,
    onIncompleteHistory,
    getRunner = () => createCheckRunner(rule.javascript),
  }: {
    onRead?: (request: CheckRead) => void;
    onIncompleteHistory?: () => void;
    getRunner?: () => ReturnType<typeof createCheckRunner>;
  } = {},
) {
  if (checkIsRetired(rule, frame, database))
    return {
      state: "unknown",
      detail: "This node is retired.",
    } satisfies CheckVerdict;
  const startedAt = performance.now();
  let errorCode: "check_evaluation_failed" | null = null;
  try {
    const runner = getRunner();
    const at = frame.topology.at;
    const { binding } = rule;
    const { nodeId: target } = checkTarget(rule, frame, database);
    const reader = (id: string) => {
      const nodeId = database.resolveNodeId(id);
      return {
        id: nodeId,
        onlineState:
          frame.nodes.get(nodeId)?.onlineState ?? ("unmanaged" as const),
      };
    };
    return runner.evaluate(
      {
        at,
        self: reader(binding.sourceId),
        target: target === undefined ? null : reader(target),
        nodes: Object.fromEntries(
          Object.entries(binding.refs).map(([ref, id]) => [ref, reader(id)]),
        ),
        ttlSeconds: binding.header.ttlSeconds,
      },
      (request) => {
        onRead?.(request);
        return readObservedValue(
          database,
          frame,
          now,
          request,
          onIncompleteHistory,
        );
      },
    );
  } catch (error) {
    errorCode = "check_evaluation_failed";
    throw error;
  } finally {
    report(startedAt, errorCode);
  }
}

export function readObservedValue(
  database: CenterDatabase,
  frame: ObservationFrame,
  now: number,
  { nodeId, kind, key, window }: CheckRead,
  onIncompleteHistory?: () => void,
): CheckReading | undefined {
  const at = frame.topology.at;
  const node: NodeSurface | undefined = frame.nodes.get(nodeId);
  if (kind === "health")
    return { value: node?.onlineState ?? "unmanaged", observedAt: at };
  if (
    (kind === "attr" || kind === "fresh") &&
    node !== undefined &&
    Object.hasOwn(node.attributeRevisions, key)
  ) {
    const attr = node.attributeRevisions[key]!;
    return { value: attr.value, observedAt: attr.lastConfirmedMs };
  }
  if (kind === "metric" || kind === "fresh") {
    const metric = database.readLatestMetric(nodeId, key, at, now);
    // An hour summary cannot reconstruct a point read at an arbitrary time in that hour.
    if (onIncompleteHistory !== undefined && metric?.granularity !== "raw") {
      onIncompleteHistory();
      return undefined;
    }
    return metric === undefined
      ? undefined
      : { value: metric.value, observedAt: metric.observedAt };
  }
  if (kind !== "counter" || window === undefined) return undefined;
  const resetDay =
    "monthlyResetDayAttr" in window
      ? node?.attributes[window.monthlyResetDayAttr]
      : undefined;
  const from = counterWindowStart(at, window, resetDay);
  if (from === undefined) return undefined;
  const result = database.readMetricWindow(nodeId, key, { from, at, now });
  if (
    onIncompleteHistory !== undefined &&
    (result?.status !== "available" || result.gaps.length > 0)
  ) {
    onIncompleteHistory();
    return undefined;
  }
  return result?.kind !== "counter" ||
    result.status !== "available" ||
    result.delta === undefined ||
    result.latestAt === undefined
    ? undefined
    : { value: result.delta, observedAt: result.latestAt };
}

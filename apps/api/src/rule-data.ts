import { createHash } from "node:crypto";

import {
  addressOfGatewayNode,
  collectObservationGraph,
  counterWindowStart,
  isAddressInCidr,
  networkAddressSchema,
  projectTopologySurface,
  unobservedAddressNode,
  type AlertEvaluationResult,
  type AlertHeader,
  type AttributeRevision,
  type CheckCatalogItem,
  type CheckHeader,
  type CheckVerdict,
  type LanScope,
  type MetricCatalogEntry,
  type MetricReading,
  type MetricSeriesData,
  type NodeSurface,
  type ObservationEnvelope,
  type ObservationGraph,
  type ProbeCatalogItem,
  type ProbeHeader,
  type ProbeVerdict,
  type Provenance,
  type ScopedAddress,
  type SeriesTransform,
} from "@enoki/core";
import {
  rawRetentionMs,
  type AlertBinding,
  type AlertSignal,
  type CenterDatabase,
  type CheckBinding,
  type CheckRevision,
  type CheckSignal,
  type CollectorLease,
  type MetricWindowSummary,
  type ProbeBinding,
  type ProbeRevision,
  type ProbeSignal,
  type RuleActivation,
  type RuleBinding,
  type RuleRevision,
} from "@enoki/db";
import {
  attributeType,
  ruleStepBudget,
  type AlertNode,
  type AlertProbeSnapshot,
  type AlertRead,
  type CheckNode,
  type CheckRead,
  type CheckReading,
  type ProbeNode,
  type ProbeRead,
  type ProbeReading,
  type RuleCatalog,
  type RuleMeasurement,
} from "@enoki/engine";

import type { Observability } from "./observability.ts";
import {
  alertRunnerFor,
  checkRunnerFor,
  probeRunnerFor,
} from "./rule-runners.ts";
import type { SnapshotCache } from "./snapshot-cache.ts";

export function readSignals(read: CheckRead | ProbeRead): CheckSignal[] {
  const { nodeId, key, kind } = read;
  if (kind === "fresh")
    return [
      { nodeId, key, kind: "attr" },
      { nodeId, key, kind: "metric" },
    ];
  return [{ nodeId, key, kind: kind === "counter" ? "metric" : kind }];
}

export function signalKey({ nodeId, kind, key }: CheckSignal): string {
  return JSON.stringify([nodeId, kind, key]);
}

export function envelopeSignals(
  database: CenterDatabase,
  envelope: ObservationEnvelope,
  observed: ObservationFrame,
): CheckSignal[] {
  const signals: CheckSignal[] = [];
  const source = database.nodeIdForObserver(envelope.observerId);
  if (source !== undefined) {
    signals.push({ nodeId: source, kind: "health", key: "" });
    for (const key of Object.keys(envelope.output.attributes ?? {}))
      signals.push({ nodeId: source, kind: "attr", key });
    for (const { key } of envelope.output.metrics ?? [])
      signals.push({ nodeId: source, kind: "metric", key });
  }
  for (const neighbor of envelope.output.topology?.neighbors ?? []) {
    const nodeId = observed.nodeIdForNeighbor(neighbor.anchors);
    if (nodeId === undefined) continue;
    signals.push({ nodeId, kind: "health", key: "" });
    for (const key of Object.keys(neighbor.attributes ?? {}))
      signals.push({ nodeId, kind: "attr", key });
  }
  return signals;
}

export type CollectorLeaseIndex = ReadonlyMap<string, CollectorLease>;

/** Indexes active collector leases by `(observerId, collectorId)` for O(1) snapshot freshness checks. */
export function buildCollectorLeaseIndex(
  leases: readonly CollectorLease[],
): CollectorLeaseIndex {
  const index = new Map<string, CollectorLease>();
  for (const lease of leases) {
    index.set(`${lease.observerId}\0${lease.collectorId}`, lease);
  }
  return index;
}

/** Evaluates whether a reading's provenance `(observerId, collectorId)` holds an active collector lease covering `[effectiveAt, at]`, optionally tightened by `ttlSeconds`. */
export function isReadingFresh(
  provenance: Pick<Provenance, "observerId" | "collectorId"> | undefined,
  effectiveAt: number | undefined,
  at: number,
  leases: CollectorLeaseIndex | CenterDatabase,
  ttlSeconds?: number,
): boolean {
  if (
    provenance === undefined ||
    effectiveAt === undefined ||
    effectiveAt > at
  ) {
    return false;
  }
  if (ttlSeconds !== undefined && at - effectiveAt > ttlSeconds * 1000) {
    return false;
  }
  if ("hasCollectorLeaseCovering" in leases) {
    return leases.hasCollectorLeaseCovering(
      provenance.observerId,
      provenance.collectorId,
      effectiveAt,
      at,
    );
  }
  const lease = leases.get(
    `${provenance.observerId}\0${provenance.collectorId}`,
  );
  return (
    lease !== undefined &&
    lease.validFrom <= effectiveAt &&
    effectiveAt <= at &&
    at < lease.validTo
  );
}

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
  let nextIntervalExpiryAt = Number.POSITIVE_INFINITY;
  for (const interval of observations.intervals) {
    if (interval.validTo > at && interval.validTo < nextIntervalExpiryAt) {
      nextIntervalExpiryAt = interval.validTo;
    }
  }
  return {
    ...collectObservationGraph(at, { ...observations, peerContacts }, retired),
    nextIntervalExpiryAt,
  };
}

export function observationFrame(
  database: CenterDatabase,
  at: number,
  includeRetiredNode?: string,
  snapshots?: SnapshotCache,
): ObservationFrame {
  if (snapshots !== undefined) {
    return snapshots.getOrBuildEntry(database, at, includeRetiredNode, () =>
      buildObservationFrame(database, at, includeRetiredNode),
    ).frame;
  }
  return buildObservationFrame(database, at, includeRetiredNode);
}

function buildObservationFrame(
  database: CenterDatabase,
  at: number,
  includeRetiredNode?: string,
) {
  const retired = database.readRetiredNodeIds(at, includeRetiredNode);
  const activeCollectorLeases = database.readActiveCollectorLeases(at);
  const collectorLeases = buildCollectorLeaseIndex(activeCollectorLeases);
  const evidence = readGraph(database, at, retired);
  let nextLeaseExpiryAt = evidence.nextIntervalExpiryAt;
  for (const lease of activeCollectorLeases) {
    if (lease.validTo > at && lease.validTo < nextLeaseExpiryAt) {
      nextLeaseExpiryAt = lease.validTo;
    }
  }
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
  function boundAddress(
    binding: CheckBinding | ProbeBinding,
    activatedAt?: number,
  ) {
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
  const unownedTargets = new Map<
    string,
    { address: string; scopeKey: string }
  >();
  for (const { binding, activatedAt } of database.readRules(at)) {
    if (binding.kind === "alert") {
      if (binding.subjectNodeId !== undefined)
        referenced.add(binding.subjectNodeId);
      continue;
    }
    referenced.add(binding.sourceId);
    if (binding.targetId !== undefined && binding.targetAddress === undefined)
      referenced.add(binding.targetId);
    if (
      binding.targetAddress &&
      binding.targetId &&
      !retired.has(database.resolveNodeId(binding.sourceId)) &&
      !retired.has(database.resolveNodeId(binding.targetId))
    ) {
      const target = boundAddress(binding, activatedAt)!;
      const { scopeKey } = target;
      const targetId = database.resolveNodeId(binding.targetId);
      const owners = graph.nodes.filter((n) =>
        n.addresses.some(
          (entry) =>
            entry.addressRole === "owned" &&
            entry.scopeKey === scopeKey &&
            entry.address === target.address,
        ),
      );
      const owner = owners.length === 1 ? owners[0] : undefined;
      targetMembers.push({
        nodeId: owner?.nodeId ?? targetId,
        lanScopes: [scopeKey],
      });
      if (owner === undefined) {
        referenced.add(targetId);
        unownedTargets.set(targetId, target);
      }
    }
  }
  const retained = new Set<string>();
  const retainedNodes: ObservationGraph["nodes"] = [];
  for (const id of referenced) {
    const nodeId = database.resolveNodeId(id);
    if (current.has(nodeId) || retained.has(nodeId) || retired.has(nodeId))
      continue;
    const storedTarget =
      !unownedTargets.has(nodeId) && nodeId.startsWith("address-")
        ? database.readAddressTarget(nodeId, at)
        : undefined;
    const address =
      unownedTargets.get(nodeId) ??
      (storedTarget === undefined
        ? undefined
        : boundAddress(storedTarget.binding, storedTarget.activatedAt));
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
  // Retired identifiers remain valid rule references so editing a bound check
  // can be classified as a warning instead of an unknown-node hard error.
  const retiredRefs: Record<string, string> = {};
  const retiredTitleOwners = new Map<string, Set<string>>();
  for (const nodeId of retired) {
    retiredRefs[nodeId] = nodeId;
    const retirement = database.readRetirement(nodeId, at);
    if (retirement === undefined) continue;
    const owners =
      retiredTitleOwners.get(retirement.title) ?? new Set<string>();
    owners.add(nodeId);
    retiredTitleOwners.set(retirement.title, owners);
  }
  for (const [title, owners] of retiredTitleOwners) {
    // A live node with this title, unique or ambiguous, owns the name now; an
    // ambiguous retired title must not silently pick one of its nodes either.
    if (owners.size !== 1 || references.has(title)) continue;
    retiredRefs[title] = [...owners][0]!;
  }
  function retiredRef(ref: string): string | undefined {
    const direct = retiredRefs[ref];
    if (direct !== undefined) return direct;
    const resolved = database.resolveNodeId(ref);
    return retired.has(resolved) ? resolved : undefined;
  }
  return {
    topology,
    retired,
    retiredRefs,
    retiredRef,
    retained,
    graphAt,
    boundAddress,
    scopeForBinding,
    nodeIdForNeighbor: evidence.nodeIdForNeighbor,
    anchorOwners: evidence.anchorOwners,
    selfAnchors: evidence.selfAnchors,
    observedNodes: new Map(observedNodes.map((node) => [node.nodeId, node])),
    nodes: new Map(topology.nodes.map((node) => [node.nodeId, node])),
    refs,
    collectorLeases,
    nextLeaseExpiryAt,
  };
}

export type ObservationFrame = ReturnType<typeof buildObservationFrame>;

export type ResolvedNodeAt =
  | {
      kind: "retired";
      nodeId: string;
      retirement: NonNullable<ReturnType<CenterDatabase["readRetirement"]>>;
      snapshot: NodeSurface;
    }
  | {
      kind: "active";
      nodeId: string;
    };

/** Resolves a canonical ID, alias, title, observerId, or identity anchor at `at`, deferring topology construction for direct numeric node IDs. */
export function resolveNodeAt(
  database: CenterDatabase,
  requestedId: string,
  at: number,
  getFrame: () => ObservationFrame,
): ResolvedNodeAt | undefined {
  function retiredMatch(candidateId: string): ResolvedNodeAt | undefined {
    const retirement = database.readRetirement(candidateId, at);
    if (retirement === undefined) return undefined;
    const snapshot = database.readRetirementSnapshot(retirement.nodeId);
    return snapshot === undefined
      ? undefined
      : {
          kind: "retired",
          nodeId: retirement.nodeId,
          retirement,
          snapshot,
        };
  }

  const aliasId = database.resolveNodeId(requestedId);
  const directRetired = retiredMatch(aliasId);
  if (directRetired !== undefined) return directRetired;

  const byObserver = database.nodeIdForObserver(requestedId);
  if (byObserver !== undefined) {
    const observerRetired = retiredMatch(byObserver);
    if (observerRetired !== undefined) return observerRetired;
  }

  if (/^n[0-9]{8,}$/u.test(aliasId)) {
    return database.hasObservedNode(aliasId)
      ? { kind: "active", nodeId: aliasId }
      : undefined;
  }
  if (aliasId.startsWith("gateway:") || aliasId.startsWith("address-")) {
    return getFrame().nodes.has(aliasId)
      ? { kind: "active", nodeId: aliasId }
      : undefined;
  }

  const frame = getFrame();
  let canonical = frame.refs[requestedId];
  if (
    canonical === undefined &&
    byObserver !== undefined &&
    frame.nodes.has(byObserver)
  ) {
    canonical = byObserver;
  }
  if (canonical === undefined) {
    const anchorCandidates = new Set<string>(
      frame.anchorOwners.get(requestedId) ?? [],
    );
    if (anchorCandidates.size === 0) {
      for (const observed of frame.observedNodes.values()) {
        if (observed.identityAnchor === requestedId) {
          anchorCandidates.add(observed.nodeId);
        }
      }
    }
    if (anchorCandidates.size === 1) {
      canonical = anchorCandidates.values().next().value;
    }
  }
  if (canonical !== undefined) {
    const retired = retiredMatch(canonical);
    if (retired !== undefined) return retired;
    return frame.nodes.has(canonical)
      ? { kind: "active", nodeId: canonical }
      : undefined;
  }

  const retiredByTitle = database.readRetiredNodeIdByTitle(requestedId, at);
  return retiredByTitle === undefined
    ? undefined
    : retiredMatch(retiredByTitle);
}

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
  active: readonly {
    path?: string;
    binding?: RuleBinding | { refs?: Record<string, string> };
  }[],
  extraProbeIds?: Iterable<string>,
  sinkNames: Iterable<string> = database.listNotificationSinkNames(),
): RuleCatalog {
  const attributes = new Map<string, Set<string>>();
  const metricKeys = new Set<string>();
  const nodeRefs = new Set(Object.keys(frame.refs));
  for (const ref of Object.keys(frame.retiredRefs)) nodeRefs.add(ref);
  const probeIds = new Set<string>(extraProbeIds);
  for (const entry of active) {
    if (entry.path?.startsWith("probes/")) {
      probeIds.add(entry.path.slice("probes/".length, -".ts".length));
    }
    const refs =
      entry.binding !== undefined &&
      "refs" in entry.binding &&
      entry.binding.refs !== undefined
        ? entry.binding.refs
        : {};
    for (const ref of Object.keys(refs)) nodeRefs.add(ref);
  }

  for (const node of frame.nodes.values()) {
    for (const key of database.listMetricKeys(node.nodeId, frame.topology.at))
      metricKeys.add(key);
    for (const [key, value] of Object.entries(node.attributes)) {
      const types = attributes.get(key) ?? new Set<string>();
      types.add(attributeType(value));
      attributes.set(key, types);
    }
  }
  return {
    nodeRefs,
    attributes,
    metricKeys,
    probeIds: [...probeIds].sort(),
    sinkNames: [...new Set(sinkNames)].sort(),
  };
}

/** Descriptors plus their latest samples for one node, shared by node detail and the metric catalog endpoint. */
export function readMetricCatalog(
  database: CenterDatabase,
  nodeId: string,
  at: number,
  now: number,
): MetricCatalogEntry[] {
  const latestByKey = new Map(
    database
      .readLatestMetricsWithProvenance(nodeId, at, now)
      .map((entry) => [entry.key, entry]),
  );
  return database.listMetricDescriptors(nodeId, at, now).map((descriptor) => {
    const latest = latestByKey.get(descriptor.key);
    return latest === undefined
      ? descriptor
      : {
          ...descriptor,
          latest: {
            value: latest.value,
            observedAt: latest.observedAt,
            provenance: latest.provenance,
          },
        };
  });
}

function resolveEndpointBinding<B extends CheckBinding | ProbeBinding>(
  kind: B["kind"],
  header: B["header"],
  frame: ObservationFrame,
  revision?: RuleRevision<B>,
  dependencies?: B["dependencies"],
): B {
  const previous = revision?.binding;
  function resolve(ref: string): string {
    if (Object.hasOwn(frame.refs, ref)) return frame.refs[ref]!;
    const retired = frame.retiredRef(ref);
    if (retired !== undefined) return retired;
    throw new Error(`Unknown or ambiguous node reference: ${ref}.`);
  }
  const sourceId =
    previous?.header.source === header.source
      ? previous.sourceId
      : resolve(header.source);
  const refs = { ...frame.refs, ...previous?.refs };
  refs[header.source] = sourceId;
  const bindingDependencies = dependencies ?? previous?.dependencies;
  const base = {
    kind,
    header,
    sourceId,
    refs,
    ...(bindingDependencies === undefined
      ? {}
      : { dependencies: bindingDependencies }),
  };
  if (header.target === undefined) return base as B;
  if ("node" in header.target) {
    const oldTarget = previous?.header.target;
    const ref = header.target.node;
    const targetId =
      oldTarget !== undefined && "node" in oldTarget && oldTarget.node === ref
        ? (previous?.targetId ?? resolve(ref))
        : resolve(ref);
    refs[ref] = targetId;
    return { ...base, targetId } as B;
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
      ...base,
      targetId: previous.targetId,
      targetAddress: {
        ...frame.boundAddress(previous, revision?.activatedAt)!,
        scopeResolved: true,
      },
    } as B;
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
      `Ambiguous ${kind} target address: ${address}. Specify its scope.`,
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
    ...base,
    targetId,
    targetAddress: { address, scopeKey, scopeResolved: true },
  } as B;
}

export function resolveCheckBinding(
  header: CheckHeader,
  frame: ObservationFrame,
  revision?: CheckRevision,
  dependencies?: CheckBinding["dependencies"],
): CheckBinding {
  return resolveEndpointBinding("check", header, frame, revision, dependencies);
}

export function resolveProbeBinding(
  header: ProbeHeader,
  frame: ObservationFrame,
  revision?: ProbeRevision,
  dependencies?: ProbeBinding["dependencies"],
): ProbeBinding {
  return resolveEndpointBinding("probe", header, frame, revision, dependencies);
}

export function resolveAlertBinding(
  header: AlertHeader,
  frame: ObservationFrame,
  dependencies?: AlertBinding["dependencies"],
): AlertBinding {
  let subjectNodeId: string | undefined;
  if (header.subject !== undefined) {
    if (Object.hasOwn(frame.refs, header.subject)) {
      subjectNodeId = frame.refs[header.subject]!;
    } else {
      const retired = frame.retiredRef(header.subject);
      if (retired !== undefined) subjectNodeId = retired;
      else
        throw new Error(
          `Unknown or ambiguous node reference: ${header.subject}.`,
        );
    }
  }
  return {
    kind: "alert",
    header,
    ...(subjectNodeId === undefined ? {} : { subjectNodeId }),
    ...(dependencies === undefined ? {} : { dependencies }),
  };
}

function checkTargetAddress(
  binding: CheckBinding | ProbeBinding,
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
  if (binding.kind === "alert") {
    return {
      nodeId:
        binding.subjectNodeId === undefined
          ? undefined
          : database.resolveNodeId(binding.subjectNodeId),
      targetAddress: undefined,
    };
  }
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
export type QueryDiagnostics = {
  graphBuilds: number;
  checkRuns: number;
  lensRuns: number;
  attributeReads: number;
  metricPointReads: number;
  metricListReads: number;
  metricWindowReads: number;
  onlineStateReads: number;
};

type MetricPointDetail = NonNullable<
  ReturnType<CenterDatabase["readMetricPoint"]>
>;
type MetricListReading = ReturnType<
  CenterDatabase["readLatestMetricsWithProvenance"]
>[number];

export type CheckEvaluationOutcome =
  | {
      status: "evaluated";
      sourceId: string;
      targetId?: string;
      ownerNodeId: string;
      targetAddress?: { address: string; scopeKey: string };
      verdict: CheckVerdict;
      signals: CheckSignal[];
    }
  | {
      status: "failed";
      sourceId: string;
      targetId?: string;
      ownerNodeId: string;
      targetAddress?: { address: string; scopeKey: string };
      error: string;
      signals: CheckSignal[];
    }
  | {
      status: "insufficient";
      sourceId: string;
      targetId?: string;
      ownerNodeId: string;
      targetAddress?: { address: string; scopeKey: string };
      retainedFrom: number;
      signals: CheckSignal[];
    }
  | {
      status: "inactive";
      sourceId: string;
      targetId?: string;
      ownerNodeId: string;
      retiredAt: number;
    };

/** Tiered lazy query context that shares one optional observation frame and caches raw lookups per request. */
export function createQueryContext(
  database: CenterDatabase,
  at: number,
  now: number,
  initialFrame?: ObservationFrame,
  snapshots?: SnapshotCache,
) {
  let cachedFrame = initialFrame;
  let cachedLeaseIndex: CollectorLeaseIndex | undefined =
    initialFrame?.collectorLeases;
  let validUntilNow = Number.POSITIVE_INFINITY;
  const resolvedIds = new Map<string, string>();
  const retirementCache = new Map<string, number | undefined>();
  const attributeCache = new Map<string, AttributeRevision | undefined>();
  const onlineStateCache = new Map<string, NodeSurface["onlineState"]>();
  const metricPointCache = new Map<string, MetricPointDetail | undefined>();
  const metricListCache = new Map<string, MetricListReading[]>();
  const metricWindowSummaryCache = new Map<
    string,
    MetricWindowSummary | undefined
  >();
  const metricSeriesCache = new Map<string, MetricSeriesData | undefined>();
  const metricBucketsCache = new Map<
    string,
    ReturnType<CenterDatabase["readMetricBuckets"]>
  >();
  const diagnostics: QueryDiagnostics = {
    graphBuilds: 0,
    checkRuns: 0,
    lensRuns: 0,
    attributeReads: 0,
    metricPointReads: 0,
    metricListReads: 0,
    metricWindowReads: 0,
    onlineStateReads: 0,
  };

  function frame(): ObservationFrame {
    if (cachedFrame === undefined) {
      diagnostics.graphBuilds++;
      cachedFrame = observationFrame(database, at, undefined, snapshots);
      cachedLeaseIndex = cachedFrame.collectorLeases;
    }
    return cachedFrame;
  }

  function collectorLeases(): CollectorLeaseIndex {
    if (cachedLeaseIndex === undefined) {
      cachedLeaseIndex = buildCollectorLeaseIndex(
        database.readActiveCollectorLeases(at),
      );
    }
    return cachedLeaseIndex;
  }

  function isProvenanceFresh(
    provenance: Pick<Provenance, "observerId" | "collectorId"> | undefined,
    effectiveAt: number | undefined,
    ttlSeconds?: number,
  ): boolean {
    return isReadingFresh(
      provenance,
      effectiveAt,
      at,
      collectorLeases(),
      ttlSeconds,
    );
  }

  function resolveKnownNodeId(id: string): string {
    let resolved = resolvedIds.get(id);
    if (resolved !== undefined) return resolved;
    resolved = /^n[0-9]{8,}$/u.test(id) ? database.resolveNodeId(id) : id;
    resolvedIds.set(id, resolved);
    return resolved;
  }

  function resolveEndpoint(id: string): string {
    if (
      /^n[0-9]{8,}$/u.test(id) ||
      id.startsWith("address-") ||
      id.startsWith("gateway:")
    )
      return resolveKnownNodeId(id);
    const fromFrame = frame().refs[id];
    if (fromFrame !== undefined) return fromFrame;
    return database.nodeIdForObserver(id) ?? id;
  }

  function retiredAt(nodeId: string): number | undefined {
    const canonical = resolveKnownNodeId(nodeId);
    if (retirementCache.has(canonical)) return retirementCache.get(canonical);
    const retired = database.readRetirement(canonical, at)?.retiredAt;
    retirementCache.set(canonical, retired);
    return retired;
  }

  function targetOf(
    rule: Pick<RuleActivation, "binding"> & { activatedAt?: number },
  ) {
    if (rule.binding.kind === "alert") {
      return {
        nodeId:
          rule.binding.subjectNodeId === undefined
            ? undefined
            : resolveEndpoint(rule.binding.subjectNodeId),
        targetAddress: undefined,
      };
    }
    if (rule.binding.targetAddress !== undefined)
      return checkTarget(rule, frame(), database);
    const { targetId } = rule.binding;
    return {
      nodeId: targetId === undefined ? undefined : resolveEndpoint(targetId),
      targetAddress: undefined,
    };
  }

  function readAttribute(
    nodeId: string,
    key: string,
    trustedEndpoint: boolean,
  ): AttributeRevision | undefined {
    const canonical = resolveKnownNodeId(nodeId);
    const cacheKey = JSON.stringify([canonical, key]);
    if (attributeCache.has(cacheKey)) return attributeCache.get(cacheKey);
    if (retiredAt(canonical) !== undefined) {
      attributeCache.set(cacheKey, undefined);
      return undefined;
    }
    let revision: AttributeRevision | undefined;
    if (cachedFrame !== undefined) {
      revision = cachedFrame.nodes.get(canonical)?.attributeRevisions[key];
    } else if (trustedEndpoint) {
      diagnostics.attributeReads++;
      revision = database.readNodeAttributeAt(canonical, key, at);
    } else {
      revision = frame().nodes.get(canonical)?.attributeRevisions[key];
    }
    attributeCache.set(cacheKey, revision);
    return revision;
  }

  function readOnlineState(
    nodeId: string,
    trustedEndpoint: boolean,
  ): NodeSurface["onlineState"] {
    const canonical = resolveKnownNodeId(nodeId);
    const cached = onlineStateCache.get(canonical);
    if (cached !== undefined) return cached;
    if (retiredAt(canonical) !== undefined) {
      onlineStateCache.set(canonical, "unmanaged");
      return "unmanaged";
    }
    let onlineState: NodeSurface["onlineState"];
    if (cachedFrame !== undefined) {
      onlineState =
        cachedFrame.nodes.get(canonical)?.onlineState ?? "unmanaged";
    } else if (trustedEndpoint) {
      diagnostics.onlineStateReads++;
      onlineState = database.readNodeOnlineStateAt(canonical, at);
    } else {
      onlineState = frame().nodes.get(canonical)?.onlineState ?? "unmanaged";
    }
    onlineStateCache.set(canonical, onlineState);
    return onlineState;
  }

  function trackMetricPointRetention(
    point: MetricPointDetail | undefined,
  ): void {
    if (point?.status === "available") {
      validUntilNow = Math.min(
        validUntilNow,
        point.sample.observedAt + rawRetentionMs,
      );
    } else if (point !== undefined) {
      validUntilNow = Math.min(validUntilNow, now + 1);
    }
  }

  function readMetricPointCached(
    nodeId: string,
    key: string,
  ): MetricPointDetail | undefined {
    const canonical = resolveKnownNodeId(nodeId);
    const cacheKey = JSON.stringify([canonical, key]);
    if (metricPointCache.has(cacheKey)) return metricPointCache.get(cacheKey);
    diagnostics.metricPointReads++;
    const point = database.readMetricPoint(canonical, key, at, now);
    trackMetricPointRetention(point);
    metricPointCache.set(cacheKey, point);
    return point;
  }

  function readLatestMetricCached(
    nodeId: string,
    key: string,
  ): MetricReading | undefined {
    const point = readMetricPointCached(nodeId, key);
    if (point?.status !== "available") return undefined;
    const { sample, key: metricKey, kind, unit } = point;
    return {
      key: metricKey,
      kind,
      unit,
      value: sample.value,
      observedAt: sample.observedAt,
      observerId: sample.provenance.observerId,
      collectorId: sample.provenance.collectorId,
      granularity: "raw",
    };
  }

  function readLatestMetricsCached(nodeId: string): MetricListReading[] {
    const canonical = resolveKnownNodeId(nodeId);
    const cached = metricListCache.get(canonical);
    if (cached !== undefined) return cached;
    diagnostics.metricListReads++;
    const list = database.readLatestMetricsWithProvenance(canonical, at, now);
    metricListCache.set(canonical, list);
    return list;
  }

  function readMetricWindowSummaryCached(
    nodeId: string,
    key: string,
    from: number,
  ): MetricWindowSummary | undefined {
    const canonical = resolveKnownNodeId(nodeId);
    const cacheKey = JSON.stringify([canonical, key, from]);
    if (metricWindowSummaryCache.has(cacheKey))
      return metricWindowSummaryCache.get(cacheKey);
    diagnostics.metricWindowReads++;
    validUntilNow = Math.min(
      validUntilNow,
      from < now - rawRetentionMs ? now + 1 : from + rawRetentionMs,
    );
    const windowResult = database.readMetricWindowSummary(canonical, key, {
      from,
      at,
      now,
    });
    metricWindowSummaryCache.set(cacheKey, windowResult);
    return windowResult;
  }

  function readMetricSeriesCached(
    nodeId: string,
    key: string,
    from: number,
  ): MetricSeriesData | undefined {
    const canonical = resolveKnownNodeId(nodeId);
    const cacheKey = JSON.stringify([canonical, key, from]);
    if (metricSeriesCache.has(cacheKey)) return metricSeriesCache.get(cacheKey);
    diagnostics.metricWindowReads++;
    const seriesResult = database.readMetricSeries(canonical, key, {
      from,
      at,
      now,
    });
    metricSeriesCache.set(cacheKey, seriesResult);
    return seriesResult;
  }

  function readMetricBucketsCached(
    nodeId: string,
    key: string,
    options: {
      from: number;
      bucketSeconds: number;
      transform?: SeriesTransform;
      scale?: number;
    },
  ): ReturnType<CenterDatabase["readMetricBuckets"]> {
    const canonical = resolveKnownNodeId(nodeId);
    const cacheKey = JSON.stringify([
      canonical,
      key,
      options.from,
      options.bucketSeconds,
      options.transform ?? "raw",
      options.scale ?? 1,
    ]);
    if (metricBucketsCache.has(cacheKey))
      return metricBucketsCache.get(cacheKey);
    diagnostics.metricWindowReads++;
    const result = database.readMetricBuckets(canonical, key, {
      ...options,
      at,
      now,
    });
    metricBucketsCache.set(cacheKey, result);
    return result;
  }

  function readCheckCatalog(nodeFilter?: string): CheckCatalogItem[] {
    const rules = database.readRules(at, "check");
    if (rules.length === 0) return [];
    const filterId =
      nodeFilter === undefined ? undefined : resolveEndpoint(nodeFilter);
    const items: CheckCatalogItem[] = [];
    for (const rule of rules) {
      const { binding, revisionId, activatedAt, path } = rule;
      const sourceId = resolveEndpoint(binding.sourceId);
      const { nodeId: targetId } = targetOf(rule);
      const ownerNodeId = targetId ?? sourceId;
      if (filterId !== undefined && ownerNodeId !== filterId) continue;
      if (
        retiredAt(sourceId) !== undefined ||
        (targetId !== undefined && retiredAt(targetId) !== undefined)
      )
        continue;
      const { header } = binding;
      items.push({
        checkId: path.slice("checks/".length, -".ts".length),
        revisionId,
        activatedAt,
        name: header.name,
        sourceId,
        ...(targetId === undefined ? {} : { targetId }),
        ...(header.target === undefined ? {} : { target: header.target }),
        ttlSeconds: header.ttlSeconds,
        debounce: header.debounce ?? 1,
      });
    }
    return items;
  }

  function readProbeCatalog(nodeFilter?: string): ProbeCatalogItem[] {
    const rules = database.readRules(at, "probe");
    if (rules.length === 0) return [];
    const filterId =
      nodeFilter === undefined ? undefined : resolveEndpoint(nodeFilter);
    const items: ProbeCatalogItem[] = [];
    for (const rule of rules) {
      const { binding, revisionId, activatedAt, path } = rule;
      const sourceId = resolveEndpoint(binding.sourceId);
      const { nodeId: targetId } = targetOf(rule);
      const ownerNodeId = targetId ?? sourceId;
      if (filterId !== undefined && ownerNodeId !== filterId) continue;
      if (
        retiredAt(sourceId) !== undefined ||
        (targetId !== undefined && retiredAt(targetId) !== undefined)
      )
        continue;
      const { header } = binding;
      items.push({
        probeId: path.slice("probes/".length, -".ts".length),
        revisionId,
        activatedAt,
        name: header.name,
        sourceId,
        ...(targetId === undefined ? {} : { targetId }),
        ...(header.target === undefined ? {} : { target: header.target }),
        ...(header.ttlSeconds === undefined
          ? {}
          : { ttlSeconds: header.ttlSeconds }),
      });
    }
    return items;
  }

  function incompleteMetricRetainedFrom(
    canonical: string,
    key: string,
    time: number,
    minValidAt?: number,
  ): number | undefined {
    const point =
      time === at
        ? readMetricPointCached(canonical, key)
        : database.readMetricPoint(canonical, key, time, now);
    if (time !== at) trackMetricPointRetention(point);
    if (
      point?.status !== "insufficient" ||
      point.reason === "before_first_sample"
    ) {
      return undefined;
    }
    if (minValidAt !== undefined) {
      if (point.reason === "hourly_summary_only") {
        return minValidAt < point.retainedFrom ||
          (point.hourlySummary?.hourTo ?? 0) > minValidAt
          ? point.retainedFrom
          : undefined;
      }
      return minValidAt < point.retainedFrom ? point.retainedFrom : undefined;
    }
    return point.retainedFrom;
  }

  function readObservedValueForCheck(
    { nodeId, kind, key, window }: CheckRead,
    {
      trustedEndpoints,
      ttlMs,
      onIncompleteHistory,
    }: {
      trustedEndpoints?: ReadonlySet<string>;
      ttlMs?: number;
      onIncompleteHistory?: (retainedFrom: number) => void;
    } = {},
  ): CheckReading | undefined {
    const canonical = resolveKnownNodeId(nodeId);
    const trusted = trustedEndpoints?.has(canonical) ?? false;
    if (kind === "health") {
      return {
        value: readOnlineState(canonical, trusted),
        observedAt: at,
      };
    }
    if (kind === "attr" || kind === "fresh") {
      const attr = readAttribute(canonical, key, trusted);
      if (attr !== undefined) {
        return { value: attr.value, observedAt: attr.lastConfirmedMs };
      }
      if (kind === "attr") return undefined;
    }
    if (kind === "metric" || kind === "fresh") {
      const metric = readLatestMetricCached(canonical, key);
      if (metric?.granularity === "raw") {
        return { value: metric.value, observedAt: metric.observedAt };
      }
      if (onIncompleteHistory !== undefined) {
        const minValidAt = ttlMs === undefined ? at : at - ttlMs;
        const retainedFrom =
          metric !== undefined
            ? now - rawRetentionMs
            : incompleteMetricRetainedFrom(canonical, key, at, minValidAt);
        if (retainedFrom !== undefined) {
          onIncompleteHistory(retainedFrom);
          return undefined;
        }
      }
      return metric === undefined
        ? undefined
        : { value: metric.value, observedAt: metric.observedAt };
    }
    if (kind !== "counter" || window === undefined) return undefined;
    const resetDay =
      "monthlyResetDayAttr" in window
        ? readAttribute(canonical, window.monthlyResetDayAttr, trusted)?.value
        : undefined;
    const from = counterWindowStart(at, window, resetDay);
    if (from === undefined) return undefined;
    const result = readMetricWindowSummaryCached(canonical, key, from);
    const rawRetainedFrom = now - rawRetentionMs;
    const hasGapBeforeRetention =
      from < rawRetainedFrom &&
      (result === undefined ||
        result.gaps.some(
          (gap) => gap.from < rawRetainedFrom && gap.from < gap.to,
        ));
    if (
      onIncompleteHistory !== undefined &&
      (at < rawRetainedFrom ||
        result?.status !== "available" ||
        hasGapBeforeRetention)
    ) {
      const boundaryRetainedFrom = hasGapBeforeRetention
        ? incompleteMetricRetainedFrom(
            canonical,
            key,
            Math.min(at, rawRetainedFrom - 1),
          )
        : undefined;
      const retainedFrom =
        incompleteMetricRetainedFrom(canonical, key, at) ??
        boundaryRetainedFrom ??
        (from < at
          ? incompleteMetricRetainedFrom(canonical, key, from)
          : undefined) ??
        result?.gaps
          .map((gap) => incompleteMetricRetainedFrom(canonical, key, gap.from))
          .find((value) => value !== undefined);
      if (retainedFrom !== undefined) {
        onIncompleteHistory(retainedFrom);
        return undefined;
      }
    }
    return result?.kind !== "counter" ||
      result.status !== "available" ||
      result.delta === undefined ||
      result.latestAt === undefined
      ? undefined
      : { value: result.delta, observedAt: result.latestAt };
  }

  function readProvenanceReading(
    request: CheckRead,
    options: {
      trustedEndpoints?: ReadonlySet<string>;
      ttlSeconds?: number;
      onIncompleteHistory?: (retainedFrom: number) => void;
    } = {},
  ):
    | (CheckReading & {
        stale: boolean;
        provenance?: Provenance;
      })
    | undefined {
    const canonical = resolveKnownNodeId(request.nodeId);
    const trusted = options.trustedEndpoints?.has(canonical) ?? false;
    if (request.kind === "health") {
      return {
        value: readOnlineState(canonical, trusted),
        observedAt: at,
        stale: false,
      };
    }
    if (request.kind === "attr" || request.kind === "fresh") {
      const attr = readAttribute(canonical, request.key, trusted);
      if (attr !== undefined) {
        const effectiveAt = attr.lastConfirmedMs ?? attr.provenance.observedAt;
        return {
          value: attr.value,
          observedAt: attr.lastConfirmedMs,
          provenance: attr.provenance,
          stale: !isProvenanceFresh(
            attr.provenance,
            effectiveAt,
            options.ttlSeconds,
          ),
        };
      }
      if (request.kind === "attr") return undefined;
    }
    if (request.kind === "metric" || request.kind === "fresh") {
      const point = readMetricPointCached(canonical, request.key);
      if (point?.status === "available") {
        return {
          value: point.sample.value,
          observedAt: point.sample.observedAt,
          provenance: point.sample.provenance,
          stale: !isProvenanceFresh(
            point.sample.provenance,
            point.sample.observedAt,
            options.ttlSeconds,
          ),
        };
      }
      if (options.onIncompleteHistory !== undefined) {
        const ttlMs =
          options.ttlSeconds === undefined
            ? undefined
            : options.ttlSeconds * 1000;
        const minValidAt = ttlMs === undefined ? at : at - ttlMs;
        const retainedFrom = incompleteMetricRetainedFrom(
          canonical,
          request.key,
          at,
          minValidAt,
        );
        if (retainedFrom !== undefined) {
          options.onIncompleteHistory(retainedFrom);
          return undefined;
        }
      }
      return undefined;
    }
    if (request.kind !== "counter" || request.window === undefined)
      return undefined;
    const resetDay =
      "monthlyResetDayAttr" in request.window
        ? readAttribute(canonical, request.window.monthlyResetDayAttr, trusted)
            ?.value
        : undefined;
    const from = counterWindowStart(at, request.window, resetDay);
    if (from === undefined) return undefined;
    const result = readMetricWindowSummaryCached(canonical, request.key, from);
    const rawRetainedFrom = now - rawRetentionMs;
    const hasGapBeforeRetention =
      from < rawRetainedFrom &&
      (result === undefined ||
        result.gaps.some(
          (gap) => gap.from < rawRetainedFrom && gap.from < gap.to,
        ));
    if (
      options.onIncompleteHistory !== undefined &&
      (at < rawRetainedFrom ||
        result?.status !== "available" ||
        hasGapBeforeRetention)
    ) {
      const boundaryRetainedFrom = hasGapBeforeRetention
        ? incompleteMetricRetainedFrom(
            canonical,
            request.key,
            Math.min(at, rawRetainedFrom - 1),
          )
        : undefined;
      const retainedFrom =
        incompleteMetricRetainedFrom(canonical, request.key, at) ??
        boundaryRetainedFrom ??
        (from < at
          ? incompleteMetricRetainedFrom(canonical, request.key, from)
          : undefined) ??
        result?.gaps
          .map((gap) =>
            incompleteMetricRetainedFrom(canonical, request.key, gap.from),
          )
          .find((value) => value !== undefined);
      if (retainedFrom !== undefined) {
        options.onIncompleteHistory(retainedFrom);
        return undefined;
      }
    }
    if (
      result?.kind !== "counter" ||
      result.status !== "available" ||
      result.delta === undefined ||
      result.latestAt === undefined
    ) {
      return undefined;
    }
    return {
      value: result.delta,
      observedAt: result.latestAt,
      ...(result.lastRawProvenance === undefined
        ? {}
        : { provenance: result.lastRawProvenance }),
      stale: !isProvenanceFresh(
        result.lastRawProvenance,
        result.latestAt,
        options.ttlSeconds,
      ),
    };
  }

  function evaluateCheckRule(
    rule: CheckRevision,
    report: Observability["checkEvaluationFinished"],
    {
      getRunner = () => checkRunnerFor(rule),
    }: {
      getRunner?: () => ReturnType<typeof checkRunnerFor>;
    } = {},
  ): CheckEvaluationOutcome {
    const sourceId = resolveEndpoint(rule.binding.sourceId);
    const { nodeId: targetId, targetAddress } = targetOf(rule);
    const ownerNodeId = targetId ?? sourceId;
    const retiredTimes = [
      retiredAt(sourceId),
      targetId === undefined ? undefined : retiredAt(targetId),
    ].filter((value): value is number => value !== undefined);
    if (retiredTimes.length > 0) {
      return {
        status: "inactive",
        sourceId,
        ...(targetId === undefined ? {} : { targetId }),
        ownerNodeId,
        retiredAt: Math.min(...retiredTimes),
      };
    }

    const trustedEndpoints = new Set<string>([
      sourceId,
      ...(targetId === undefined ? [] : [targetId]),
    ]);
    const dependencies = new Map<string, CheckSignal>();
    let incompleteFrom: number | undefined;
    diagnostics.checkRuns++;
    try {
      const { verdict } = executeCheck(
        rule,
        at,
        targetId,
        (id) => ({
          id: resolveEndpoint(id),
          onlineState: "unmanaged",
        }),
        (request) => {
          for (const signal of readSignals(request)) {
            dependencies.set(JSON.stringify(signal), signal);
          }
          return readObservedValueForCheck(request, {
            trustedEndpoints,
            ttlMs: rule.binding.header.ttlSeconds * 1000,
            onIncompleteHistory: (retainedFrom) => {
              incompleteFrom = retainedFrom;
            },
          });
        },
        report,
        getRunner,
        ruleStepBudget(frame().nodes.size),
      );
      const signals = [...dependencies.values()];
      if (incompleteFrom !== undefined) {
        return {
          status: "insufficient",
          sourceId,
          ...(targetId === undefined ? {} : { targetId }),
          ownerNodeId,
          ...(targetAddress === undefined ? {} : { targetAddress }),
          retainedFrom: incompleteFrom,
          signals,
        };
      }
      return {
        status: "evaluated",
        sourceId,
        ...(targetId === undefined ? {} : { targetId }),
        ownerNodeId,
        ...(targetAddress === undefined ? {} : { targetAddress }),
        verdict,
        signals,
      };
    } catch (error) {
      return {
        status: "failed",
        sourceId,
        ...(targetId === undefined ? {} : { targetId }),
        ownerNodeId,
        ...(targetAddress === undefined ? {} : { targetAddress }),
        error:
          error instanceof Error
            ? error.message
            : "The check could not be evaluated.",
        signals: [...dependencies.values()],
      };
    }
  }

  function probeNodeInfo(nodeId: string): ProbeNode {
    const resolved = resolveEndpoint(nodeId);
    const surface = frame().nodes.get(resolved);
    return {
      id: resolved,
      title: surface?.title ?? resolved,
      onlineState: surface?.onlineState ?? "unmanaged",
    };
  }

  function evaluateProbeRule(
    rule: ProbeRevision,
    report: Observability["probeEvaluationFinished"],
    {
      getRunner = () => probeRunnerFor(rule),
      onRead,
    }: {
      getRunner?: () => ReturnType<typeof probeRunnerFor>;
      onRead?: (read: ProbeRead) => void;
    } = {},
  ): ProbeEvaluationOutcome {
    const sourceId = resolveEndpoint(rule.binding.sourceId);
    const { nodeId: targetId, targetAddress } = targetOf(rule);
    const ownerNodeId = targetId ?? sourceId;
    const retiredTimes = [
      retiredAt(sourceId),
      targetId === undefined ? undefined : retiredAt(targetId),
    ].filter((value): value is number => value !== undefined);
    if (retiredTimes.length > 0) {
      return {
        status: "inactive",
        sourceId,
        ...(targetId === undefined ? {} : { targetId }),
        ownerNodeId,
        retiredAt: Math.min(...retiredTimes),
      };
    }

    const trustedEndpoints = new Set<string>([
      sourceId,
      ...(targetId === undefined ? [] : [targetId]),
    ]);
    const dependencies = new Map<string, ProbeSignal>();
    let incompleteFrom: number | undefined;
    let latestInputAt: number | undefined;
    diagnostics.checkRuns++;
    try {
      const { verdict, measurement } = executeProbe(
        rule,
        at,
        targetId,
        probeNodeInfo,
        () =>
          [...frame().nodes.values()].map((node) => ({
            id: node.nodeId,
            title: node.title,
            onlineState: node.onlineState,
          })),
        (request) => {
          onRead?.(request);
          for (const signal of readSignals(request)) {
            dependencies.set(JSON.stringify(signal), signal);
          }
          const headerTtl = rule.binding.header.ttlSeconds;
          const ttlSeconds =
            request.ttlSeconds === undefined
              ? headerTtl
              : headerTtl === undefined
                ? request.ttlSeconds
                : Math.min(request.ttlSeconds, headerTtl);
          const reading = readProvenanceReading(request, {
            trustedEndpoints,
            ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
            onIncompleteHistory: (retainedFrom) => {
              incompleteFrom = retainedFrom;
            },
          });
          if (reading === undefined) return undefined;
          if (request.kind !== "health") {
            const inputAt =
              reading.observedAt ?? reading.provenance?.observedAt;
            if (
              inputAt !== undefined &&
              (latestInputAt === undefined || inputAt > latestInputAt)
            ) {
              latestInputAt = inputAt;
            }
          }
          return {
            value: reading.value,
            observedAt: reading.observedAt,
            stale: reading.stale,
          };
        },
        report,
        getRunner,
        ruleStepBudget(frame().nodes.size),
      );
      const signals = [...dependencies.values()];
      if (incompleteFrom !== undefined) {
        return {
          status: "insufficient",
          sourceId,
          ...(targetId === undefined ? {} : { targetId }),
          ownerNodeId,
          ...(targetAddress === undefined ? {} : { targetAddress }),
          retainedFrom: incompleteFrom,
          signals,
          measurement,
          ...(latestInputAt === undefined ? {} : { latestInputAt }),
        };
      }
      return {
        status: "evaluated",
        sourceId,
        ...(targetId === undefined ? {} : { targetId }),
        ownerNodeId,
        ...(targetAddress === undefined ? {} : { targetAddress }),
        verdict,
        signals,
        measurement,
        ...(latestInputAt === undefined ? {} : { latestInputAt }),
      };
    } catch (error) {
      return {
        status: "failed",
        sourceId,
        ...(targetId === undefined ? {} : { targetId }),
        ownerNodeId,
        ...(targetAddress === undefined ? {} : { targetAddress }),
        error:
          error instanceof Error
            ? error.message
            : "The probe could not be evaluated.",
        signals: [...dependencies.values()],
        ...(latestInputAt === undefined ? {} : { latestInputAt }),
      };
    }
  }

  return {
    at,
    now,
    diagnostics,
    rawRetainedFrom: now - rawRetentionMs,
    validUntilNow: (): number => validUntilNow,
    frame,
    collectorLeases,
    isProvenanceFresh,
    readProvenanceReading,
    resolveEndpoint,
    resolveNodeFilter: resolveEndpoint,
    retiredAt,
    targetOf,
    readAttribute,
    readOnlineState,
    readLatestMetric: readLatestMetricCached,
    readMetricPoint: readMetricPointCached,
    readLatestMetrics: readLatestMetricsCached,
    readMetricWindowSummary: readMetricWindowSummaryCached,
    readMetricSeries: readMetricSeriesCached,
    readMetricBuckets: readMetricBucketsCached,
    readCheckCatalog,
    readProbeCatalog,
    evaluateCheckRule,
    evaluateProbeRule,
    recordLensRun() {
      diagnostics.lensRuns++;
    },
  };
}

export type QueryContext = ReturnType<typeof createQueryContext>;

export type ProbeEvaluationOutcome =
  | {
      status: "evaluated";
      sourceId: string;
      targetId?: string;
      ownerNodeId: string;
      targetAddress?: { address: string; scopeKey: string };
      verdict: ProbeVerdict;
      signals: ProbeSignal[];
      measurement: RuleMeasurement;
      latestInputAt?: number;
    }
  | {
      status: "failed";
      sourceId: string;
      targetId?: string;
      ownerNodeId: string;
      targetAddress?: { address: string; scopeKey: string };
      error: string;
      signals: ProbeSignal[];
      latestInputAt?: number;
    }
  | {
      status: "insufficient";
      sourceId: string;
      targetId?: string;
      ownerNodeId: string;
      targetAddress?: { address: string; scopeKey: string };
      retainedFrom: number;
      signals: ProbeSignal[];
      measurement: RuleMeasurement;
      latestInputAt?: number;
    }
  | {
      status: "inactive";
      sourceId: string;
      targetId?: string;
      ownerNodeId: string;
      retiredAt: number;
    };

function executeProbe(
  rule: RuleActivation<ProbeBinding>,
  at: number,
  target: string | undefined,
  resolveNode: (id: string) => ProbeNode,
  allNodes: () => ProbeNode[],
  read: (request: ProbeRead) => ProbeReading | undefined,
  report: Observability["probeEvaluationFinished"],
  getRunner: () => ReturnType<typeof probeRunnerFor>,
  stepBudget: number,
): { verdict: ProbeVerdict; measurement: RuleMeasurement } {
  const startedAt = performance.now();
  let errorCode: "probe_evaluation_failed" | null = null;
  let measurement: RuleMeasurement | undefined;
  let dbReads = 0;
  try {
    const runner = getRunner();
    const { binding } = rule;
    const execution = runner.evaluate(
      {
        at,
        self: resolveNode(binding.sourceId),
        target: target === undefined ? null : resolveNode(target),
        nodes: Object.fromEntries(
          Object.entries(binding.refs).map(([ref, id]) => [
            ref,
            resolveNode(id),
          ]),
        ),
        allNodes: allNodes(),
        ...(binding.header.ttlSeconds === undefined
          ? {}
          : { ttlSeconds: binding.header.ttlSeconds }),
      },
      (request) => {
        if (
          request.kind === "metric" ||
          request.kind === "counter" ||
          request.kind === "fresh"
        ) {
          dbReads++;
        }
        return read(request);
      },
      { stepBudget },
    );
    measurement = execution.measurement;
    if (!execution.ok) throw execution.error;
    return { verdict: execution.value, measurement };
  } catch (error) {
    errorCode = "probe_evaluation_failed";
    throw error;
  } finally {
    report({
      ruleId: rule.path,
      nodeId: target ?? rule.binding.sourceId,
      durationMs: measurement?.durationMs ?? performance.now() - startedAt,
      steps: measurement?.steps ?? 0,
      dbReads,
      errorCode,
    });
  }
}

export function evaluateProbe(
  database: CenterDatabase,
  frame: ObservationFrame,
  rule: RuleActivation<ProbeBinding>,
  now: number,
  report: Observability["probeEvaluationFinished"],
  {
    onRead,
    getRunner = () => probeRunnerFor(rule),
    query = createQueryContext(database, frame.topology.at, now, frame),
  }: {
    onRead?: (request: ProbeRead) => void;
    getRunner?: () => ReturnType<typeof probeRunnerFor>;
    query?: QueryContext;
  } = {},
): {
  verdict: ProbeVerdict;
  measurement: RuleMeasurement;
  signals: ProbeSignal[];
} {
  if (checkIsRetired(rule, frame, database)) {
    return {
      verdict: { state: "unknown" },
      measurement: { steps: 0, durationMs: 0, stepBudget: 0 },
      signals: [],
    };
  }
  const { nodeId: target } = checkTarget(rule, frame, database);
  const sourceId = database.resolveNodeId(rule.binding.sourceId);
  const trustedEndpoints = new Set<string>([
    sourceId,
    ...(target === undefined ? [] : [target]),
  ]);
  const dependencies = new Map<string, ProbeSignal>();
  const { verdict, measurement } = executeProbe(
    rule,
    frame.topology.at,
    target,
    (id) => {
      const nodeId = database.resolveNodeId(id);
      const surface = frame.nodes.get(nodeId);
      return {
        id: nodeId,
        title: surface?.title ?? nodeId,
        onlineState: surface?.onlineState ?? "unmanaged",
      };
    },
    () =>
      [...frame.nodes.values()].map((node) => ({
        id: node.nodeId,
        title: node.title,
        onlineState: node.onlineState,
      })),
    (request) => {
      onRead?.(request);
      for (const signal of readSignals(request)) {
        dependencies.set(JSON.stringify(signal), signal);
      }
      const headerTtl = rule.binding.header.ttlSeconds;
      const ttlSeconds =
        request.ttlSeconds === undefined
          ? headerTtl
          : headerTtl === undefined
            ? request.ttlSeconds
            : Math.min(request.ttlSeconds, headerTtl);
      const reading = query.readProvenanceReading(request, {
        trustedEndpoints,
        ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
      });
      if (reading === undefined) return undefined;
      return {
        value: reading.value,
        observedAt: reading.observedAt,
        stale: reading.stale,
      };
    },
    report,
    getRunner,
    ruleStepBudget(frame.nodes.size),
  );
  return {
    verdict,
    measurement,
    signals: [...dependencies.values()],
  };
}

export function evaluateAlert(
  database: CenterDatabase,
  frame: ObservationFrame,
  rule: RuleActivation<AlertBinding>,
  subjectNodeId: string | undefined,
  probes: readonly AlertProbeSnapshot[],
  now: number,
  report: Observability["alertEvaluationFinished"],
  {
    onRead,
    getRunner = () => alertRunnerFor(rule),
    query = createQueryContext(database, frame.topology.at, now, frame),
  }: {
    onRead?: (request: AlertRead) => void;
    getRunner?: () => ReturnType<typeof alertRunnerFor>;
    query?: QueryContext;
  } = {},
): {
  result: AlertEvaluationResult;
  measurement: RuleMeasurement;
  signals: AlertSignal[];
  nextExpiryAt: number;
} {
  const { binding } = rule;
  const resolveNode = (id: string): AlertNode => {
    const resolved = database.resolveNodeId(id);
    const surface = frame.nodes.get(resolved);
    return {
      id: resolved,
      title: surface?.title ?? resolved,
      onlineState: surface?.onlineState ?? "unmanaged",
    };
  };
  const selfNode: AlertNode =
    subjectNodeId === undefined
      ? { id: "", title: "", onlineState: "unmanaged" }
      : resolveNode(subjectNodeId);
  const allNodes: AlertNode[] = [...frame.nodes.values()].map((node) => ({
    id: node.nodeId,
    title: node.title,
    onlineState: node.onlineState,
  }));
  const nodesByRef: Record<string, AlertNode> = {};
  for (const [ref, id] of Object.entries(frame.refs)) {
    nodesByRef[ref] = resolveNode(id);
  }
  for (const node of allNodes) {
    nodesByRef[node.id] ??= node;
  }
  const trustedEndpoints = new Set<string>(
    subjectNodeId === undefined ? [] : [subjectNodeId],
  );
  const dependencies = new Map<string, AlertSignal>();
  if (binding.dependencies?.probes) {
    dependencies.set(JSON.stringify(["*", "probe", "*"]), {
      nodeId: "*",
      kind: "probe",
      key: "*",
    });
  }
  const startedAt = performance.now();
  let dbReads = 0;
  let errorCode: "alert_evaluation_failed" | null = null;
  let nextExpiryAt = Number.POSITIVE_INFINITY;
  let measurement: RuleMeasurement = {
    steps: 0,
    durationMs: 0,
    stepBudget: ruleStepBudget(allNodes.length),
  };
  try {
    const runner = getRunner();
    const execution = runner.evaluate(
      {
        at: frame.topology.at,
        self: selfNode,
        nodes: nodesByRef,
        allNodes,
        probes,
        ...(binding.header.ttlSeconds === undefined
          ? {}
          : { ttlSeconds: binding.header.ttlSeconds }),
      },
      (request) => {
        onRead?.(request);
        if (
          request.kind === "metric" ||
          request.kind === "counter" ||
          request.kind === "fresh"
        ) {
          dbReads++;
        }
        for (const signal of readSignals(request)) {
          const wildcardSelf =
            binding.header.scope === "node" &&
            subjectNodeId !== undefined &&
            signal.nodeId === subjectNodeId;
          const storedSignal: AlertSignal = wildcardSelf
            ? { ...signal, nodeId: "*" }
            : signal;
          dependencies.set(
            JSON.stringify([
              storedSignal.nodeId,
              storedSignal.kind,
              storedSignal.key,
            ]),
            storedSignal,
          );
        }
        const headerTtl = binding.header.ttlSeconds;
        const ttlSeconds =
          request.ttlSeconds === undefined
            ? headerTtl
            : headerTtl === undefined
              ? request.ttlSeconds
              : Math.min(request.ttlSeconds, headerTtl);
        const reading = query.readProvenanceReading(request, {
          trustedEndpoints,
          ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
        });
        if (reading === undefined) return undefined;
        if (!reading.stale) {
          const effectiveAt =
            reading.observedAt ?? reading.provenance?.observedAt;
          if (ttlSeconds !== undefined && effectiveAt !== undefined) {
            nextExpiryAt = Math.min(
              nextExpiryAt,
              effectiveAt + ttlSeconds * 1000 + 1,
            );
          }
          if (reading.provenance !== undefined) {
            const lease = frame.collectorLeases.get(
              `${reading.provenance.observerId}\0${reading.provenance.collectorId}`,
            );
            if (lease !== undefined && lease.validTo > frame.topology.at) {
              nextExpiryAt = Math.min(nextExpiryAt, lease.validTo);
            }
          }
        }
        return {
          value: reading.value,
          observedAt: reading.observedAt,
          stale: reading.stale,
        };
      },
      { stepBudget: ruleStepBudget(allNodes.length) },
    );
    measurement = execution.measurement;
    if (!execution.ok) {
      errorCode = "alert_evaluation_failed";
      return {
        result: {
          status: "failed",
          errorCode: execution.errorCode,
          error: execution.error.message,
        },
        measurement,
        signals: [...dependencies.values()],
        nextExpiryAt,
      };
    }
    return {
      result: { status: "evaluated", verdict: execution.value },
      measurement,
      signals: [...dependencies.values()],
      nextExpiryAt,
    };
  } catch (error) {
    errorCode = "alert_evaluation_failed";
    return {
      result: {
        status: "failed",
        errorCode: "rule_failed",
        error:
          error instanceof Error ? error.message : "Alert evaluation failed.",
      },
      measurement,
      signals: [...dependencies.values()],
      nextExpiryAt,
    };
  } finally {
    report({
      ruleId: rule.path,
      ...(subjectNodeId === undefined ? {} : { nodeId: subjectNodeId }),
      durationMs: measurement.durationMs || performance.now() - startedAt,
      steps: measurement.steps,
      dbReads,
      errorCode,
    });
  }
}

function executeCheck(
  rule: RuleActivation<CheckBinding>,
  at: number,
  target: string | undefined,
  resolveNode: (id: string) => CheckNode,
  read: (request: CheckRead) => CheckReading | undefined,
  report: Observability["checkEvaluationFinished"],
  getRunner: () => ReturnType<typeof checkRunnerFor>,
  stepBudget: number,
): { verdict: CheckVerdict; measurement: RuleMeasurement } {
  const startedAt = performance.now();
  let errorCode: "check_evaluation_failed" | null = null;
  let measurement: RuleMeasurement | undefined;
  let dbReads = 0;
  try {
    const runner = getRunner();
    const { binding } = rule;
    const execution = runner.evaluate(
      {
        at,
        self: resolveNode(binding.sourceId),
        target: target === undefined ? null : resolveNode(target),
        nodes: Object.fromEntries(
          Object.entries(binding.refs).map(([ref, id]) => [
            ref,
            resolveNode(id),
          ]),
        ),
        ttlSeconds: binding.header.ttlSeconds,
      },
      (request) => {
        // Attribute and health reads are served from the in-memory frame;
        // metric and counter reads are database-backed.
        if (
          request.kind === "metric" ||
          request.kind === "counter" ||
          request.kind === "fresh"
        )
          dbReads++;
        return read(request);
      },
      { stepBudget },
    );
    measurement = execution.measurement;
    if (!execution.ok) throw execution.error;
    return { verdict: execution.value, measurement };
  } catch (error) {
    errorCode = "check_evaluation_failed";
    throw error;
  } finally {
    report({
      ruleId: rule.path,
      nodeId: target ?? rule.binding.sourceId,
      durationMs: measurement?.durationMs ?? performance.now() - startedAt,
      steps: measurement?.steps ?? 0,
      dbReads,
      errorCode,
    });
  }
}

export function checkIsRetired(
  rule: RuleActivation,
  frame: ObservationFrame,
  database: CenterDatabase,
  retired = frame.retired,
): boolean {
  if (retired.size === 0) return false;
  if (rule.binding.kind === "alert") {
    return (
      rule.binding.subjectNodeId !== undefined &&
      retired.has(database.resolveNodeId(rule.binding.subjectNodeId))
    );
  }
  const { nodeId } = checkTarget(rule, frame, database);
  return (
    retired.has(database.resolveNodeId(rule.binding.sourceId)) ||
    (nodeId !== undefined && retired.has(nodeId))
  );
}

export function evaluateCheck(
  database: CenterDatabase,
  frame: ObservationFrame,
  rule: RuleActivation<CheckBinding>,
  now: number,
  report: Observability["checkEvaluationFinished"],
  {
    onRead,
    onIncompleteHistory,
    getRunner = () => checkRunnerFor(rule),
  }: {
    onRead?: (request: CheckRead) => void;
    onIncompleteHistory?: () => void;
    getRunner?: () => ReturnType<typeof checkRunnerFor>;
  } = {},
): { verdict: CheckVerdict; measurement: RuleMeasurement } {
  if (checkIsRetired(rule, frame, database))
    return {
      verdict: {
        state: "unknown",
        detail: "This node is retired.",
      },
      measurement: { steps: 0, durationMs: 0, stepBudget: 0 },
    } satisfies { verdict: CheckVerdict; measurement: RuleMeasurement };
  const { nodeId: target } = checkTarget(rule, frame, database);
  return executeCheck(
    rule,
    frame.topology.at,
    target,
    (id) => {
      const nodeId = database.resolveNodeId(id);
      return {
        id: nodeId,
        onlineState:
          frame.nodes.get(nodeId)?.onlineState ?? ("unmanaged" as const),
      };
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
    report,
    getRunner,
    ruleStepBudget(frame.nodes.size),
  );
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
    const point = database.readMetricPoint(nodeId, key, at, now);
    // An hour summary cannot reconstruct a point read at an arbitrary time in that hour.
    if (onIncompleteHistory !== undefined && point?.status !== "available") {
      onIncompleteHistory();
      return undefined;
    }
    return point?.status === "available"
      ? { value: point.sample.value, observedAt: point.sample.observedAt }
      : undefined;
  }
  if (kind !== "counter" || window === undefined) return undefined;
  const resetDay =
    "monthlyResetDayAttr" in window
      ? node?.attributes[window.monthlyResetDayAttr]
      : undefined;
  const from = counterWindowStart(at, window, resetDay);
  if (from === undefined) return undefined;
  const result = database.readMetricWindowSummary(nodeId, key, {
    from,
    at,
    now,
  });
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

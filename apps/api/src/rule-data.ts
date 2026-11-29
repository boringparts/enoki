import { createHash } from "node:crypto";

import {
  buildObservationGraph,
  counterWindowStart,
  networkAddressSchema,
  projectTopologySurface,
  type CheckHeader,
  type NodeSurface,
} from "@enoki/core";
import type { CenterDatabase, CheckBinding, RuleActivation } from "@enoki/db";
import {
  attributeType,
  createCheckRunner,
  type CheckRead,
  type CheckReading,
  type RuleCatalog,
} from "@enoki/engine";

export function observationFrame(
  database: CenterDatabase,
  at: number,
  includeRetiredNode?: string,
) {
  const retired = database.readRetiredNodeIds(at);
  if (includeRetiredNode !== undefined) retired.delete(includeRetiredNode);
  const graph = buildObservationGraph(
    at,
    database.readObservations(at),
    retired,
  );
  const topology = projectTopologySurface(
    graph,
    undefined,
    database.readGuardrails(),
  );
  const references = new Map<string, Set<string>>();
  for (const { nodeId, title } of topology.nodes) {
    const observed = graph.nodes.find((node) => node.nodeId === nodeId);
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
    nodes: new Map(topology.nodes.map((node) => [node.nodeId, node])),
    refs,
  };
}

export type ObservationFrame = ReturnType<typeof observationFrame>;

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
  previous?: CheckBinding,
): CheckBinding {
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
  const source = frame.nodes.get(sourceId);
  const scope = header.target.scope;
  const matches = (scopeKey: string, kind: string) =>
    scope === undefined
      ? kind === "global" ||
        (source?.lanScopes.includes(scopeKey) ?? false) ||
        scopeKey === `host:${sourceId}`
      : scopeKey === scope ||
        (kind === scope && (source?.lanScopes.includes(scopeKey) ?? false)) ||
        (scope === "host" && scopeKey === `host:${sourceId}`);
  const matched = [...frame.nodes.values()].flatMap((node) =>
    node.addresses.filter(
      (entry) =>
        entry.addressRole === "owned" &&
        entry.address === address &&
        matches(entry.scopeKey, entry.scope),
    ),
  );
  const knownScopes = [...new Set(matched.map(({ scopeKey }) => scopeKey))];
  if (knownScopes.length > 1)
    throw new Error(
      `Ambiguous check target address: ${address}. Specify its scope.`,
    );

  const scopeKey =
    knownScopes[0] ??
    (scope === "host"
      ? `host:${sourceId}`
      : scope === "lan" ||
          (scope === undefined && source?.lanScopes.length === 1)
        ? (source?.lanScopes[0] ?? `lan:${sourceId}`)
        : (scope ?? "global"));
  const targetId = `address-${createHash("sha256")
    .update(JSON.stringify([scopeKey, address]))
    .digest("hex")
    .slice(0, 24)}`;
  return { ...binding, targetId, targetAddress: { address, scopeKey } };
}

export function checkTarget(
  binding: CheckBinding,
  frame: ObservationFrame,
  database: CenterDatabase,
): string | undefined {
  const { targetId, targetAddress } = binding;
  if (targetAddress !== undefined) {
    const matched = [...frame.nodes.values()].filter(({ addresses }) =>
      addresses.some(
        ({ address, scopeKey, addressRole }) =>
          addressRole === "owned" &&
          address === targetAddress.address &&
          scopeKey === targetAddress.scopeKey,
      ),
    );
    if (matched.length === 1) return matched[0]?.nodeId;
  }
  return targetId === undefined ? undefined : database.resolveNodeId(targetId);
}

export function evaluateCheck(
  database: CenterDatabase,
  frame: ObservationFrame,
  rule: RuleActivation,
  now: number,
  {
    onRead,
    onIncompleteHistory,
    runner = createCheckRunner(rule.javascript),
  }: {
    onRead?: (request: CheckRead) => void;
    onIncompleteHistory?: () => void;
    runner?: ReturnType<typeof createCheckRunner>;
  } = {},
) {
  const at = frame.topology.at;
  const { binding } = rule;
  const target = checkTarget(binding, frame, database);
  const reader = (id: string) => {
    const nodeId = database.resolveNodeId(id);
    return {
      id: nodeId,
      healthState: frame.nodes.get(nodeId)?.healthState ?? ("unknown" as const),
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
    return { value: node?.healthState ?? "unknown", observedAt: at };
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

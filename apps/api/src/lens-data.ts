import type { LensPreview, NodeSurface, ViewBlock } from "@enoki/core";
import type { CenterDatabase, LensActivation } from "@enoki/db";
import { createLensRunner, type LensNode, type LensRead } from "@enoki/engine";

import { readObservedValue, type ObservationFrame } from "./rule-data.ts";

const freshnessMs = 300_000;

type LensRunner = ReturnType<typeof createLensRunner>;
type Projection = ReturnType<LensRunner["project"]>;

function lensNode(node: NodeSurface): LensNode {
  const results = node.checks.map(({ verdict }) => verdict.state);
  return {
    id: node.nodeId,
    title: node.title,
    healthState: node.healthState,
    coverageState: results.some(
      (state) => state === "down" || state === "degraded",
    )
      ? "violated"
      : results.includes("unknown")
        ? "unknown"
        : results.length > 0
          ? "verified"
          : "unchecked",
  };
}

/** Shares live observations and lookup caches across all projections in one request. */
export function createLensProjection(
  database: CenterDatabase,
  frame: ObservationFrame,
  now: number,
) {
  const at = frame.topology.at;
  const nodes = frame.topology.nodes.map(lensNode);
  const readers = new Map(nodes.map((node) => [node.id, node]));
  const cache = new Map<string, ReturnType<typeof read>>();
  function read({ kind, nodeId, key, ...rest }: LensRead) {
    const expired = (observedAt: number): boolean =>
      at - observedAt > freshnessMs ||
      frame.nodes.get(nodeId)?.healthState !== "up";
    if (kind === "list")
      return database.readLatestMetrics(nodeId, at, now).map((metric) => ({
        ...metric,
        stale: expired(metric.observedAt),
      }));
    const result = readObservedValue(database, frame, now, {
      kind,
      nodeId,
      key,
      ...rest,
    });
    return result === undefined
      ? undefined
      : { ...result, stale: expired(result.observedAt) };
  }
  function project(
    runner: LensRunner,
    rule: LensActivation,
    nodeId?: string,
    onRead?: (request: LensRead) => void,
  ): Projection {
    return runner.project(
      at,
      {
        path: rule.path,
        self: nodeId === undefined ? undefined : readers.get(nodeId),
        nodes,
        refs: Object.fromEntries(
          Object.entries({ ...frame.refs, ...rule.binding.refs }).map(
            ([ref, id]) => [ref, database.resolveNodeId(id)],
          ),
        ),
      },
      (request) => {
        onRead?.(request);
        const key = JSON.stringify(request);
        if (!cache.has(key)) cache.set(key, read(request));
        const result = cache.get(key);
        return Array.isArray(result)
          ? result.filter((metric) => metric.key.startsWith(request.key))
          : result;
      },
    );
  }
  return {
    project,
    preview(
      rule: LensActivation,
      onRead?: (request: LensRead) => void,
      runner = createLensRunner(rule.javascript),
    ): LensPreview {
      if (rule.binding.scope === "global")
        return {
          scope: "global",
          blocks: project(runner, rule, undefined, onRead).blocks,
        };
      return {
        scope: "node",
        nodes: nodes.map(({ id, title }) => ({
          nodeId: id,
          title,
          blocks: project(runner, rule, id, onRead).blocks,
        })),
      };
    },
  };
}

export function projectNodeLenses(
  database: CenterDatabase,
  frame: ObservationFrame,
  now: number,
  onError: () => void,
  targetId?: string,
) {
  const rules = database.readLenses();
  const projection = createLensProjection(database, frame, now);
  const compiled = rules.map((rule) => ({
    rule,
    runner: createLensRunner(rule.javascript),
  }));
  const consumed = new Map<string, Set<string>>();
  function blocksFor(
    scope: LensActivation["binding"]["scope"],
    nodeId?: string,
  ): ViewBlock[] {
    return compiled.flatMap(({ rule, runner }) => {
      if (rule.binding.scope !== scope) return [];
      try {
        const { blocks, consumed: reads } = projection.project(
          runner,
          rule,
          nodeId,
        );
        for (const { nodeId: owner, key } of reads) {
          const keys = consumed.get(owner) ?? new Set<string>();
          keys.add(key);
          consumed.set(owner, keys);
        }
        return blocks;
      } catch {
        onError();
        return [];
      }
    });
  }
  const nodes = frame.topology.nodes.map((node) =>
    targetId === undefined || targetId === node.nodeId
      ? { ...node, blocks: blocksFor("node", node.nodeId) }
      : node,
  );
  return { nodes, consumed, globalBlocks: () => blocksFor("global") };
}

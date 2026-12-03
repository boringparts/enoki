import {
  projectLensSurface,
  type LensPreview,
  type NodeSurface,
  type TopologySurface,
} from "@enoki/core";
import type { CenterDatabase, LensActivation } from "@enoki/db";
import { createLensRunner, type LensNode, type LensRead } from "@enoki/engine";

import type { Observability } from "./observability.ts";
import {
  observationFrame,
  readObservedValue,
  type ObservationFrame,
} from "./rule-data.ts";

const freshnessMs = 300_000;

type LensRunner = ReturnType<typeof createLensRunner>;
type Projection = ReturnType<LensRunner["project"]>;

function lensNode(node: NodeSurface): LensNode {
  return {
    id: node.nodeId,
    title: node.title,
    onlineState: node.onlineState,
    nodeCheckState: node.nodeCheckState,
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
      frame.nodes.get(nodeId)?.onlineState !== "up";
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
            ([ref, id]) => {
              const resolved = database.resolveNodeId(id);
              // A retired node remains in scope on its own archived detail surface.
              const hidden =
                frame.retired.has(resolved) && !readers.has(resolved);
              return [ref, hidden ? null : resolved];
            },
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
  topology: TopologySurface,
  telemetry: Observability,
  targetId?: string,
  includeGlobal = false,
  cachedFrame?: ObservationFrame,
) {
  const rules = database.readLenses();
  const frame = cachedFrame ?? observationFrame(database, topology.at);
  const projection = createLensProjection(
    database,
    {
      ...frame,
      topology,
      nodes: new Map(topology.nodes.map((node) => [node.nodeId, node])),
    },
    telemetry.clock.now(),
  );
  const results: (Projection & { nodeId?: string })[] = [];
  for (const rule of rules) {
    const runner = createLensRunner(rule.javascript);
    const project = (nodeId?: string) => {
      try {
        results.push({
          ...projection.project(runner, rule, nodeId),
          ...(nodeId === undefined ? {} : { nodeId }),
        });
      } catch {
        telemetry.internalError("lens_projection_failed", performance.now());
      }
    };
    if (rule.binding.scope === "global") {
      if (includeGlobal) project();
    } else {
      for (const node of topology.nodes) {
        if (targetId === undefined || node.nodeId === targetId)
          project(node.nodeId);
      }
    }
  }
  return projectLensSurface(topology, results);
}

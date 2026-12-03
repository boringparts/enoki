import {
  projectLensSurface,
  type LensBlockKind,
  type LensCardOutcome,
  type LensCatalogEntry,
  type LensPreview,
  type LensScope,
  type NodeSurface,
  type TopologySurface,
} from "@enoki/core";
import type { CenterDatabase, LensActivation } from "@enoki/db";
import {
  createLensRunner,
  type LensNode,
  type LensRead,
  type LensReading,
} from "@enoki/engine";

import type { Observability } from "./observability.ts";
import {
  observationFrame,
  readObservedValue,
  type ObservationFrame,
} from "./rule-data.ts";

const freshnessMs = 300_000;

type LensRunner = ReturnType<typeof createLensRunner>;

export function lensIdForPath(path: string): string {
  return path.slice("lenses/".length, -".ts".length);
}

/** Extracts single-card static metadata from the binding, falling back to compiled code for legacy rows. */
export function lensMetadata(rule: LensActivation): LensCatalogEntry {
  const lensId = lensIdForPath(rule.path);
  const { binding } = rule;
  let scope: LensScope = binding.scope;
  let kind: LensBlockKind | undefined = binding.blockKind;
  let id: string | undefined = binding.id;
  let title: string | undefined = binding.title;
  if (kind === undefined || id === undefined || title === undefined) {
    try {
      const header = createLensRunner(rule.javascript).header(0);
      scope = header.scope;
      kind = header.kind;
      id = header.id ?? lensId;
      title = header.title;
    } catch {
      kind ??= "stat";
      id ??= lensId;
      title ??= lensId;
    }
  }
  return {
    lensId,
    path: rule.path,
    scope,
    kind,
    id,
    title,
    hash: rule.hash,
  };
}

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
    if (result === undefined) return undefined;
    const node = frame.nodes.get(nodeId);
    const provenance =
      kind === "attr" &&
      node !== undefined &&
      Object.hasOwn(node.attributeRevisions, key)
        ? node.attributeRevisions[key]!.provenance
        : undefined;
    return {
      ...result,
      stale: expired(result.observedAt),
      ...(provenance === undefined ? {} : { provenance }),
    } satisfies LensReading;
  }
  function project(
    runner: LensRunner,
    rule: LensActivation,
    nodeId?: string,
    onRead?: (request: LensRead) => void,
  ): LensCardOutcome {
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
  function projectOutcome(
    runner: LensRunner,
    rule: LensActivation,
    nodeId?: string,
    onRead?: (request: LensRead) => void,
  ): LensCardOutcome {
    try {
      return project(runner, rule, nodeId, onRead);
    } catch (error) {
      const meta = lensMetadata(rule);
      return {
        status: "failed",
        lensId: meta.lensId,
        blockId: JSON.stringify([rule.path, nodeId ?? null, meta.id]),
        scope: meta.scope,
        ...(nodeId === undefined ? {} : { nodeId }),
        kind: meta.kind,
        title: meta.title,
        errorCode: "lens_evaluation_failed",
        error:
          error instanceof Error && error.message
            ? error.message
            : "Lens evaluation failed.",
      };
    }
  }
  return {
    project,
    projectOutcome,
    preview(
      rule: LensActivation,
      onRead?: (request: LensRead) => void,
      runner = createLensRunner(rule.javascript),
    ): LensPreview {
      if (rule.binding.scope === "global")
        return {
          scope: "global",
          outcome: project(runner, rule, undefined, onRead),
        };
      return {
        scope: "node",
        nodes: nodes.map(({ id, title }) => ({
          nodeId: id,
          title,
          outcome: project(runner, rule, id, onRead),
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
  const results: Array<{
    nodeId?: string;
    blocks: Extract<LensCardOutcome, { status: "available" }>["block"][];
    consumed: readonly { nodeId: string; key: string }[];
  }> = [];
  for (const rule of rules) {
    const runner = createLensRunner(rule.javascript);
    const project = (nodeId?: string) => {
      const outcome = projection.projectOutcome(runner, rule, nodeId);
      if (outcome.status === "failed") {
        telemetry.internalError("lens_projection_failed", performance.now());
        return;
      }
      results.push({
        ...(nodeId === undefined ? {} : { nodeId }),
        blocks: outcome.status === "available" ? [outcome.block] : [],
        consumed:
          outcome.status === "available"
            ? outcome.presentedMetrics
            : outcome.status === "insufficient"
              ? (outcome.presentedMetrics ?? [])
              : [],
      });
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

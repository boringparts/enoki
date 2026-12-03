import {
  counterWindowStart,
  projectLensSurface,
  seriesPoints,
  type LensBlockKind,
  type LensCardOutcome,
  type LensCatalogEntry,
  type LensInputEvidence,
  type LensMetricRef,
  type LensPreview,
  type LensScope,
  type MetricUnit,
  type NodeSurface,
  type Provenance,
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
import { createQueryContext, type ObservationFrame } from "./rule-data.ts";
import { seriesWindowFrom, type SeriesSpec } from "./series-surface.ts";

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

function lensNode(node: NodeSurface, deferCheckState = false): LensNode {
  return {
    id: node.nodeId,
    title: node.title,
    onlineState: node.onlineState,
    ...(deferCheckState ? {} : { nodeCheckState: node.nodeCheckState }),
  };
}

/** Shares live observations and lookup caches across all projections while tracking evidence per card. */
export function createLensProjection(
  database: CenterDatabase,
  frame: ObservationFrame,
  now: number,
  query = createQueryContext(database, frame.topology.at, now, frame),
  resolveCheckState?: (
    nodeId: string,
  ) => LensNode["nodeCheckState"] | undefined,
) {
  const at = frame.topology.at;
  const deferCheckState = resolveCheckState !== undefined;
  const nodes = frame.topology.nodes.map((node) =>
    lensNode(node, deferCheckState),
  );
  const readers = new Map(nodes.map((node) => [node.id, node]));
  const resolvedIdCache = new Map<string, string>();
  const resolveCachedNodeId = (id: string): string => {
    let resolved = resolvedIdCache.get(id);
    if (resolved === undefined) {
      resolved = database.resolveNodeId(id);
      resolvedIdCache.set(id, resolved);
    }
    return resolved;
  };
  const resolveRefs = (rawRefs: Readonly<Record<string, string>>) =>
    Object.fromEntries(
      Object.entries(rawRefs).map(([ref, id]) => {
        const resolved = resolveCachedNodeId(id);
        // A retired node remains in scope on its own archived detail surface.
        const hidden = frame.retired.has(resolved) && !readers.has(resolved);
        return [ref, hidden ? null : resolved];
      }),
    );
  const baseRefs = resolveRefs(frame.refs);
  const ruleRefsCache = new Map<string, Record<string, string | null>>();

  function expired(nodeId: string, observedAt: number): boolean {
    return (
      at - observedAt > freshnessMs ||
      frame.nodes.get(nodeId)?.onlineState !== "up"
    );
  }

  function read(request: LensRead) {
    const { kind, nodeId, key } = request;
    if (kind === "checkState") {
      return (
        resolveCheckState?.(nodeId) ??
        frame.nodes.get(nodeId)?.nodeCheckState ??
        "unchecked"
      );
    }
    if (kind === "list") {
      return query.readLatestMetrics(nodeId).map((metric) => ({
        ...metric,
        stale: expired(nodeId, metric.observedAt),
      }));
    }
    const node = frame.nodes.get(nodeId);
    if (kind === "attr") {
      if (node === undefined || !Object.hasOwn(node.attributeRevisions, key))
        return undefined;
      const attr = node.attributeRevisions[key]!;
      return {
        value: attr.value,
        observedAt: attr.lastConfirmedMs,
        stale: expired(nodeId, attr.lastConfirmedMs),
        provenance: attr.provenance,
      } satisfies LensReading;
    }
    if (kind === "metric") {
      const point = query.readMetricPoint(nodeId, key);
      if (point?.status !== "available") return undefined;
      return {
        value: point.sample.value,
        observedAt: point.sample.observedAt,
        stale: expired(nodeId, point.sample.observedAt),
        provenance: point.sample.provenance,
      } satisfies LensReading;
    }
    if (kind !== "counter" || request.window === undefined) return undefined;
    const resetDay =
      "monthlyResetDayAttr" in request.window
        ? node?.attributeRevisions[request.window.monthlyResetDayAttr]?.value
        : undefined;
    const from = counterWindowStart(at, request.window, resetDay);
    if (from === undefined) return undefined;
    const result = query.readMetricWindow(nodeId, key, from);
    if (
      result?.kind !== "counter" ||
      result.status !== "available" ||
      result.delta === undefined ||
      result.latestAt === undefined
    ) {
      return undefined;
    }
    const lastSegment = result.segments.at(-1);
    const lastRawPoint =
      lastSegment?.granularity === "raw"
        ? lastSegment.points.at(-1)
        : undefined;
    let provenance: Provenance | undefined;
    if (lastRawPoint !== undefined) {
      const point = query.readMetricPoint(nodeId, key);
      provenance =
        point?.status === "available" &&
        point.sample.observedAt === lastRawPoint.observedAt
          ? point.sample.provenance
          : query.readMetricSampleProvenance(
              nodeId,
              key,
              lastRawPoint.sampleRef,
            );
    }
    return {
      value: result.delta,
      observedAt: result.latestAt,
      stale: expired(nodeId, result.latestAt),
      window: { from: result.from, to: result.to },
      ...(provenance === undefined ? {} : { provenance }),
    } satisfies LensReading;
  }

  function reconcileSeriesOutcome(
    outcome: Extract<LensCardOutcome, { status: "available" | "insufficient" }>,
    lines: SeriesSpec["lines"],
    unit: MetricUnit,
    mode: "line" | "area" | undefined,
    initialStale: boolean,
  ): LensCardOutcome {
    const from = seriesWindowFrom(at);
    const inputMap = new Map<string, LensInputEvidence>(
      (outcome.inputs ?? []).map((entry) => [
        JSON.stringify([
          entry.nodeId,
          entry.kind,
          entry.key,
          entry.window ?? null,
        ]),
        entry,
      ]),
    );
    const presented = new Map<string, LensMetricRef>();
    let stale = initialStale;
    let allAvailable = true;

    for (const line of lines) {
      const window = query.readMetricWindow(line.nodeId, line.metricKey, from);
      const points =
        window === undefined ? [] : seriesPoints(window, line.transform);
      const hasPoints = points.some(([, value]) => value !== null);
      const lineAvailable =
        window !== undefined &&
        hasPoints &&
        (line.transform === "raw" || window.status === "available");

      const plainKey = JSON.stringify([
        line.nodeId,
        "metric",
        line.metricKey,
        null,
      ]);
      const windowKey = JSON.stringify([
        line.nodeId,
        "metric",
        line.metricKey,
        { from, to: at },
      ]);
      const existing = inputMap.get(plainKey);
      if (existing !== undefined) {
        inputMap.delete(plainKey);
        inputMap.set(windowKey, { ...existing, window: { from, to: at } });
      } else if (!inputMap.has(windowKey) && window?.latestAt !== undefined) {
        const lineStale = expired(line.nodeId, window.latestAt);
        if (lineStale) stale = true;
        inputMap.set(windowKey, {
          nodeId: line.nodeId,
          kind: "metric",
          key: line.metricKey,
          stale: lineStale,
          window: { from, to: at },
        });
      }

      if (hasPoints) {
        presented.set(JSON.stringify([line.nodeId, line.metricKey]), {
          nodeId: line.nodeId,
          key: line.metricKey,
        });
      }
      if (!lineAvailable) {
        allAvailable = false;
      }
    }

    const inputs = [...inputMap.values()];
    const presentedMetrics = [...presented.values()];
    if (outcome.status === "available" && allAvailable) {
      return {
        ...outcome,
        block: { ...outcome.block, stale },
        inputs,
        presentedMetrics,
      };
    }
    return {
      status: "insufficient",
      lensId: outcome.lensId,
      blockId: outcome.blockId,
      scope: outcome.scope,
      ...(outcome.nodeId === undefined ? {} : { nodeId: outcome.nodeId }),
      kind: "series",
      title: outcome.title,
      stale,
      partial: {
        unit,
        ...(mode === undefined ? {} : { mode }),
        lines: [...lines],
      },
      inputs,
      presentedMetrics,
    };
  }

  function project(
    runner: LensRunner,
    rule: LensActivation,
    nodeId?: string,
    onRead?: (request: LensRead) => void,
  ): LensCardOutcome {
    let refs = ruleRefsCache.get(rule.path);
    if (refs === undefined) {
      const ruleRefs = rule.binding.refs;
      refs =
        Object.keys(ruleRefs).length === 0
          ? baseRefs
          : { ...baseRefs, ...resolveRefs(ruleRefs) };
      ruleRefsCache.set(rule.path, refs);
    }
    return runner.project(
      at,
      {
        path: rule.path,
        self: nodeId === undefined ? undefined : readers.get(nodeId),
        nodes,
        refs,
      },
      (request) => {
        onRead?.(request);
        const result = read(request);
        return Array.isArray(result)
          ? result.filter((metric) => metric.key.startsWith(request.key))
          : result;
      },
    );
  }

  function reconcileOutcome(outcome: LensCardOutcome): LensCardOutcome {
    if (outcome.status === "available" && outcome.block.kind === "series") {
      return reconcileSeriesOutcome(
        outcome,
        outcome.block.lines,
        outcome.block.unit,
        outcome.block.mode,
        outcome.block.stale,
      );
    }
    if (
      outcome.status === "insufficient" &&
      outcome.kind === "series" &&
      outcome.partial?.lines !== undefined &&
      outcome.partial.lines.length > 0
    ) {
      return reconcileSeriesOutcome(
        outcome,
        outcome.partial.lines,
        outcome.partial.unit ?? "count",
        outcome.partial.mode,
        outcome.stale ?? false,
      );
    }
    return outcome;
  }

  function projectOutcome(
    runner: LensRunner,
    rule: LensActivation,
    nodeId?: string,
    onRead?: (request: LensRead) => void,
  ): LensCardOutcome {
    query.recordLensRun();
    try {
      return reconcileOutcome(project(runner, rule, nodeId, onRead));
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
    query,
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
          outcome: reconcileOutcome(project(runner, rule, undefined, onRead)),
        };
      return {
        scope: "node",
        nodes: nodes.map(({ id, title }) => ({
          nodeId: id,
          title,
          outcome: reconcileOutcome(project(runner, rule, id, onRead)),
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
  query = createQueryContext(
    database,
    topology.at,
    telemetry.clock.now(),
    cachedFrame,
  ),
) {
  const rules = database.readLenses();
  const frame = cachedFrame ?? query.frame();
  const projection = createLensProjection(
    database,
    {
      ...frame,
      topology,
      nodes: new Map(topology.nodes.map((node) => [node.nodeId, node])),
    },
    telemetry.clock.now(),
    query,
  );
  const results: Array<{
    nodeId?: string;
    blocks: Extract<LensCardOutcome, { status: "available" }>["block"][];
    outcomes: LensCardOutcome[];
    consumed: readonly { nodeId: string; key: string }[];
  }> = [];
  for (const rule of rules) {
    const runner = createLensRunner(rule.javascript);
    const project = (nodeId?: string) => {
      const outcome = projection.projectOutcome(runner, rule, nodeId);
      if (outcome.status === "failed") {
        telemetry.internalError("lens_projection_failed", performance.now());
        results.push({
          ...(nodeId === undefined ? {} : { nodeId }),
          blocks: [],
          outcomes: [outcome],
          consumed: [],
        });
        return;
      }
      if (outcome.status === "not_applicable") return;
      results.push({
        ...(nodeId === undefined ? {} : { nodeId }),
        blocks: outcome.status === "available" ? [outcome.block] : [],
        outcomes: [outcome],
        consumed:
          outcome.status === "available"
            ? outcome.presentedMetrics
            : (outcome.presentedMetrics ?? []),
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

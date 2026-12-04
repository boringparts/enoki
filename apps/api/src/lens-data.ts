import {
  buildEmptySeriesBuckets,
  counterWindowStart,
  hydrateSeriesPoints,
  projectLensSurface,
  type LensBlockKind,
  type LensCardOutcome,
  type LensCatalogEntry,
  type LensInputEvidence,
  type LensMetricRef,
  type LensPreview,
  type LensScope,
  type NodeSurface,
  type Provenance,
  type TopologySurface,
  type UnitFormat,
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
import type { SeriesSpec } from "./series-surface.ts";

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
    spec: {
      lines: SeriesSpec["lines"];
      unit: UnitFormat;
      windowSeconds?: number;
      bucketSeconds?: number;
      relation?: SeriesSpec["relation"];
      capacity?: SeriesSpec["capacity"];
    },
    initialStale: boolean,
  ): LensCardOutcome {
    const effectiveWindowSeconds = spec.windowSeconds ?? 86_400;
    const from = Math.max(
      -8_640_000_000_000_000,
      at - effectiveWindowSeconds * 1000,
    );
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
    const hydratedLines: SeriesSpec["lines"] = [];

    for (const line of spec.lines) {
      const transform = line.transform ?? "raw";
      const scale = line.scale ?? 1;
      let latestAt: number | undefined;
      let hasValues = false;
      let lineAvailable = false;

      if (spec.bucketSeconds !== undefined) {
        const bucketed = query.readMetricBuckets(line.nodeId, line.metricKey, {
          from,
          bucketSeconds: spec.bucketSeconds,
          transform,
          scale,
        });
        const buckets =
          bucketed === undefined
            ? buildEmptySeriesBuckets(from, at, spec.bucketSeconds)
            : bucketed.buckets;
        latestAt = bucketed?.latestAt;
        hasValues = bucketed?.hasValues ?? false;
        lineAvailable =
          bucketed !== undefined &&
          hasValues &&
          (transform === "raw" ||
            (!bucketed.uncertain && bucketed.hasAnyDelta));
        hydratedLines.push({
          ...line,
          status: lineAvailable ? "available" : "insufficient",
          buckets,
        });
      } else {
        const seriesData = query.readMetricSeries(
          line.nodeId,
          line.metricKey,
          from,
        );
        const points =
          seriesData === undefined
            ? []
            : hydrateSeriesPoints(seriesData, transform, scale);
        latestAt = seriesData?.latestAt;
        hasValues = points.some(([, value]) => value !== null);
        lineAvailable =
          seriesData !== undefined &&
          hasValues &&
          (transform === "raw" || seriesData.status === "available");
        hydratedLines.push({
          ...line,
          status: lineAvailable ? "available" : "insufficient",
          points,
        });
      }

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
      } else if (!inputMap.has(windowKey) && latestAt !== undefined) {
        const lineStale = expired(line.nodeId, latestAt);
        if (lineStale) stale = true;
        inputMap.set(windowKey, {
          nodeId: line.nodeId,
          kind: "metric",
          key: line.metricKey,
          stale: lineStale,
          window: { from, to: at },
        });
      }

      if (hasValues) {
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
    const sharedMeta = {
      unit: spec.unit,
      from,
      to: at,
      ...(spec.windowSeconds === undefined
        ? {}
        : { windowSeconds: spec.windowSeconds }),
      ...(spec.bucketSeconds === undefined
        ? {}
        : { bucketSeconds: spec.bucketSeconds }),
      ...(spec.relation === undefined ? {} : { relation: spec.relation }),
      ...(spec.capacity === undefined ? {} : { capacity: spec.capacity }),
      lines: hydratedLines,
    };
    if (
      outcome.status === "available" &&
      outcome.block.kind === "series" &&
      allAvailable
    ) {
      return {
        ...outcome,
        block: {
          ...outcome.block,
          ...sharedMeta,
          kind: "series",
          stale,
        },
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
      partial: sharedMeta,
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
        {
          lines: outcome.block.lines,
          unit: outcome.block.unit,
          ...(outcome.block.windowSeconds === undefined
            ? {}
            : { windowSeconds: outcome.block.windowSeconds }),
          ...(outcome.block.bucketSeconds === undefined
            ? {}
            : { bucketSeconds: outcome.block.bucketSeconds }),
          ...(outcome.block.relation === undefined
            ? {}
            : { relation: outcome.block.relation }),
          ...(outcome.block.capacity === undefined
            ? {}
            : { capacity: outcome.block.capacity }),
        },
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
        {
          lines: outcome.partial.lines,
          unit: outcome.partial.unit ?? "count",
          ...(outcome.partial.windowSeconds === undefined
            ? {}
            : { windowSeconds: outcome.partial.windowSeconds }),
          ...(outcome.partial.bucketSeconds === undefined
            ? {}
            : { bucketSeconds: outcome.partial.bucketSeconds }),
          ...(outcome.partial.relation === undefined
            ? {}
            : { relation: outcome.partial.relation }),
          ...(outcome.partial.capacity === undefined
            ? {}
            : { capacity: outcome.partial.capacity }),
        },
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

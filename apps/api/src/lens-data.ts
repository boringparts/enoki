import {
  buildEmptySeriesBuckets,
  counterWindowStart,
  hydrateSeriesPoints,
  projectLensSurface,
  type LensBlockKind,
  type LensBlockOutcome,
  type LensCatalogEntry,
  type LensInputEvidence,
  type LensPreview,
  type LensScope,
  type NodeIndicator,
  type NodeSurface,
  type Provenance,
  type TopologySurface,
  type ViewBlock,
} from "@enoki/core";
import type { CenterDatabase, LensActivation } from "@enoki/db";
import {
  type AlertProbeSnapshot,
  type LensAlertSnapshot,
  type LensNode,
  type LensRead,
  type LensReading,
  type RuleExecution,
  type RuleMeasurement,
} from "@enoki/engine";

import type { AlertService } from "./alert-service.ts";
import type { LensEvaluationReport, Observability } from "./observability.ts";
import type { ProbeService } from "./probe-service.ts";
import { createQueryContext, type ObservationFrame } from "./rule-data.ts";
import { lensDependencies, lensRunnerFor } from "./rule-runners.ts";

export type LensPreloadedLayers = {
  readonly probes?: readonly AlertProbeSnapshot[];
  readonly alerts?: readonly LensAlertSnapshot[];
  readonly alertsByNode?: ReadonlyMap<string, readonly LensAlertSnapshot[]>;
  readonly indicatorsByNode?: ReadonlyMap<string, NodeIndicator>;
};

export function createHostLensLayerLoader({
  at,
  now,
  query,
  probes,
  alerts,
}: {
  at: number;
  now: number;
  query: ReturnType<typeof createQueryContext>;
  probes?: ProbeService | undefined;
  alerts?: AlertService | undefined;
}): () => LensPreloadedLayers {
  let loaded: LensPreloadedLayers | undefined;
  return () => {
    if (loaded !== undefined) return loaded;
    if (alerts !== undefined) {
      loaded = alerts.readLensInputs(at, now, query);
      return loaded;
    }
    if (probes !== undefined) {
      const hostProbes = probes.readProbesAt(at, now, query);
      loaded = {
        probes: hostProbes.map((probe) => ({
          id: probe.probeId,
          name: probe.name,
          sourceId: probe.sourceId,
          ...(probe.targetId === undefined ? {} : { targetId: probe.targetId }),
          ownerNodeId: probe.ownerNodeId,
          status: probe.status,
          state:
            probe.status === "evaluated" ? probe.verdict!.state : "unknown",
          ...(probe.reading === undefined ? {} : { reading: probe.reading }),
          consecutiveFailures: probe.consecutiveFailures,
          availability: probe.availability.availability,
        })),
      };
      return loaded;
    }
    loaded = {};
    return loaded;
  };
}

type SeriesSpec = Extract<ViewBlock, { kind: "series" }>;

type LensRunner = ReturnType<typeof lensRunnerFor>;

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
  let description = binding.description;
  if (kind === undefined || id === undefined || title === undefined) {
    try {
      const header = lensRunnerFor(rule).header(0);
      scope = header.scope;
      kind = header.kind;
      id = header.id ?? lensId;
      title = header.title;
      description = header.description;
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
    ...(description === undefined ? {} : { description }),
    hash: rule.hash,
  };
}

function lensNode(node: NodeSurface, layers?: LensPreloadedLayers): LensNode {
  return {
    id: node.nodeId,
    title: node.title,
    onlineState: node.onlineState,
    nodeIndicator:
      layers?.indicatorsByNode?.get(node.nodeId) ?? node.nodeIndicator,
    alerts:
      layers?.alertsByNode?.get(node.nodeId) ??
      node.activeAlerts.map((alert) => ({
        alertKey: alert.alertKey,
        alertId: alert.alertId,
        kind: alert.kind,
        scope: alert.scope,
        title: alert.title,
        severity: alert.severity,
        ...(alert.subjectNodeId === undefined
          ? {}
          : { subjectNodeId: alert.subjectNodeId }),
        ...(alert.reading === undefined ? {} : { reading: alert.reading }),
        activeSince: alert.activeSince,
      })),
  };
}

/** Shares live observations and lookup caches across all projections while tracking evidence per card. */
export function createLensProjection(
  database: CenterDatabase,
  frame: ObservationFrame,
  now: number,
  query = createQueryContext(database, frame.topology.at, now, frame),
  loadLayers?: LensPreloadedLayers | (() => LensPreloadedLayers),
  reportEvaluation?: LensEvaluationReport,
) {
  const at = frame.topology.at;
  let resolvedLayers =
    typeof loadLayers === "function" ? undefined : loadLayers;
  function ensureLayers(
    dependencies: ReturnType<typeof lensDependencies>,
  ): LensPreloadedLayers | undefined {
    if (
      resolvedLayers === undefined &&
      typeof loadLayers === "function" &&
      (dependencies.probes ||
        dependencies.alerts ||
        dependencies.nodeIndicator ||
        dependencies.nodeCheckState)
    ) {
      resolvedLayers = loadLayers();
    }
    return resolvedLayers;
  }
  const nodesFor = (layers?: LensPreloadedLayers) => {
    const nodes = frame.topology.nodes.map((node) => lensNode(node, layers));
    return {
      nodes,
      readers: new Map(nodes.map((node) => [node.id, node])),
    };
  };
  const baseNodes = nodesFor(resolvedLayers);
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
        const hidden =
          frame.retired.has(resolved) && !baseNodes.readers.has(resolved);
        return [ref, hidden ? null : resolved];
      }),
    );
  const baseRefs = resolveRefs(frame.refs);
  const ruleRefsCache = new Map<string, Record<string, string | null>>();
  // Database-backed host reads executed for the current synchronous evaluation.
  // They feed the diagnostics `dbReads` counter without piercing the database layer.
  let readCount = 0;

  function isProvenanceStale(
    provenance: Pick<Provenance, "observerId" | "collectorId"> | undefined,
    effectiveAt: number | undefined,
  ): boolean {
    return !query.isProvenanceFresh(provenance, effectiveAt);
  }

  function read(request: LensRead) {
    // Attribute reads come from the prepared frame. Metric, counter, and list
    // reads are the database-backed lookups for this card.
    if (
      request.kind === "metric" ||
      request.kind === "counter" ||
      request.kind === "list"
    )
      readCount++;
    const { kind, nodeId, key } = request;
    if (kind === "list") {
      return query.readLatestMetrics(nodeId).map((metric) => ({
        ...metric,
        stale: isProvenanceStale(metric.provenance, metric.observedAt),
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
        stale: isProvenanceStale(
          attr.provenance,
          attr.lastConfirmedMs ?? attr.provenance.observedAt,
        ),
        provenance: attr.provenance,
      } satisfies LensReading;
    }
    if (kind === "metric") {
      const point = query.readMetricPoint(nodeId, key);
      if (point?.status !== "available") return undefined;
      return {
        value: point.sample.value,
        observedAt: point.sample.observedAt,
        stale: isProvenanceStale(
          point.sample.provenance,
          point.sample.observedAt,
        ),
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
    const result = query.readMetricWindowSummary(nodeId, key, from);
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
      stale: isProvenanceStale(result.lastRawProvenance, result.latestAt),
      window: { from: result.from, to: result.to },
      ...(result.lastRawProvenance === undefined
        ? {}
        : { provenance: result.lastRawProvenance }),
    } satisfies LensReading;
  }

  function reconcileSeriesOutcome(
    outcome: Extract<
      LensBlockOutcome,
      { status: "available" | "insufficient" }
    >,
    spec: {
      lines: SeriesSpec["lines"];
      unit?: SeriesSpec["unit"];
      windowSeconds?: number;
      bucketSeconds?: number;
      relation?: SeriesSpec["relation"];
      capacity?: SeriesSpec["capacity"];
    },
    initialStale: boolean,
  ): LensBlockOutcome {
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
    let stale = initialStale;
    let allAvailable = true;
    const hydratedLines: SeriesSpec["lines"] = [];

    for (const line of spec.lines) {
      const transform = line.transform ?? "raw";
      const scale = line.scale ?? 1;
      let latestAt: number | undefined;
      let seriesProvenance:
        | Pick<Provenance, "observerId" | "collectorId">
        | undefined;
      let hasValues = false;
      let lineAvailable = false;

      if (spec.bucketSeconds !== undefined) {
        readCount++;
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
        if (bucketed !== undefined) {
          seriesProvenance = {
            observerId: bucketed.observerId,
            collectorId: bucketed.collectorId,
          };
        }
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
        readCount++;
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
        if (
          seriesData?.observerId !== undefined &&
          seriesData?.collectorId !== undefined
        ) {
          seriesProvenance = {
            observerId: seriesData.observerId,
            collectorId: seriesData.collectorId,
          };
        }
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
        const lineStale = isProvenanceStale(seriesProvenance, latestAt);
        if (lineStale) stale = true;
        inputMap.set(windowKey, {
          nodeId: line.nodeId,
          kind: "metric",
          key: line.metricKey,
          stale: lineStale,
          window: { from, to: at },
        });
      }

      if (!lineAvailable) {
        allAvailable = false;
      }
    }

    const inputs = [...inputMap.values()];
    const sharedMeta = {
      ...(spec.unit === undefined ? {} : { unit: spec.unit }),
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
    };
  }

  function project(
    runner: LensRunner,
    rule: LensActivation,
    nodeId?: string,
    onRead?: (request: LensRead) => void,
  ): RuleExecution<LensBlockOutcome> {
    let refs = ruleRefsCache.get(rule.path);
    if (refs === undefined) {
      const ruleRefs = rule.binding.refs;
      refs =
        Object.keys(ruleRefs).length === 0
          ? baseRefs
          : { ...baseRefs, ...resolveRefs(ruleRefs) };
      ruleRefsCache.set(rule.path, refs);
    }
    const deps = lensDependencies(rule);
    const layers = ensureLayers(deps);
    const prepared = layers === undefined ? baseNodes : nodesFor(layers);
    return runner.project(
      at,
      {
        path: rule.path,
        header: lensMetadata(rule),
        self: nodeId === undefined ? undefined : prepared.readers.get(nodeId),
        nodes: prepared.nodes,
        refs,
        ...(layers?.probes === undefined ? {} : { probes: layers.probes }),
        ...(layers?.alerts === undefined ? {} : { alerts: layers.alerts }),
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

  function reconcileOutcome(outcome: LensBlockOutcome): LensBlockOutcome {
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
          unit: outcome.partial.unit,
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

  function failedOutcome(
    rule: LensActivation,
    nodeId: string | undefined,
    error: unknown,
  ): LensBlockOutcome {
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

  function projectOutcome(
    runner: LensRunner,
    rule: LensActivation,
    nodeId?: string,
    onRead?: (request: LensRead) => void,
  ): LensBlockOutcome {
    query.recordLensRun();
    const startedAt = performance.now();
    const readsBefore = readCount;
    let measurement: RuleMeasurement | undefined;
    let outcome: LensBlockOutcome;
    let errorCode: "lens_evaluation_failed" | null = null;
    try {
      const execution = project(runner, rule, nodeId, onRead);
      measurement = execution.measurement;
      if (!execution.ok) {
        errorCode = "lens_evaluation_failed";
        outcome = failedOutcome(rule, nodeId, execution.error);
      } else {
        outcome = reconcileOutcome(execution.value);
      }
    } catch (error) {
      errorCode = "lens_evaluation_failed";
      outcome = failedOutcome(rule, nodeId, error);
    } finally {
      reportEvaluation?.({
        ruleId: rule.path,
        ...(nodeId === undefined ? {} : { nodeId }),
        durationMs: measurement?.durationMs ?? performance.now() - startedAt,
        steps: measurement?.steps ?? 0,
        dbReads: readCount - readsBefore,
        errorCode,
      });
    }
    return outcome;
  }

  return {
    query,
    project,
    projectOutcome,
    preview(
      rule: LensActivation,
      onRead?: (request: LensRead) => void,
      runner = lensRunnerFor(rule),
    ): { preview: LensPreview; measurement: RuleMeasurement } {
      const { description, scope } = lensMetadata(rule);
      const metadata = description === undefined ? {} : { description };
      const measurement = { steps: 0, durationMs: 0, stepBudget: 0 };
      function outcomeFor(nodeId?: string): LensBlockOutcome {
        const execution = project(runner, rule, nodeId, onRead);
        measurement.steps += execution.measurement.steps;
        measurement.durationMs += execution.measurement.durationMs;
        measurement.stepBudget += execution.measurement.stepBudget;
        if (!execution.ok) throw execution.error;
        return reconcileOutcome(execution.value);
      }
      if (scope === "global")
        return {
          preview: {
            scope: "global",
            ...metadata,
            outcome: outcomeFor(),
          },
          measurement,
        };
      return {
        preview: {
          scope: "node",
          ...metadata,
          nodes: baseNodes.nodes.map(({ id, title }) => ({
            nodeId: id,
            title,
            outcome: outcomeFor(id),
          })),
        },
        measurement,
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
    telemetry.snapshots,
  ),
  probes?: ProbeService,
  alerts?: AlertService,
) {
  const rules = database.readLenses();
  const frame = cachedFrame ?? query.frame();
  const now = telemetry.clock.now();
  const projection = createLensProjection(
    database,
    {
      ...frame,
      topology,
      nodes: new Map(topology.nodes.map((node) => [node.nodeId, node])),
    },
    now,
    query,
    createHostLensLayerLoader({
      at: topology.at,
      now,
      query,
      probes,
      alerts,
    }),
    telemetry.lensEvaluationFinished,
  );
  const results: Array<{
    nodeId?: string;
    outcomes: LensBlockOutcome[];
  }> = [];
  for (const rule of rules) {
    const runner = lensRunnerFor(rule);
    const project = (nodeId?: string) => {
      const outcome = projection.projectOutcome(runner, rule, nodeId);
      if (outcome.status === "failed") {
        telemetry.internalError("lens_projection_failed", performance.now());
        results.push({
          ...(nodeId === undefined ? {} : { nodeId }),
          outcomes: [outcome],
        });
        return;
      }
      if (outcome.status === "not_applicable") return;
      results.push({
        ...(nodeId === undefined ? {} : { nodeId }),
        outcomes: [outcome],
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

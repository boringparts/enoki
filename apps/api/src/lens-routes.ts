import {
  fallbackGroups,
  lensBlockKindSchema,
  projectCharts,
  rulePathSchema,
  type FallbackSeriesResponse,
  type LensBlockKind,
  type LensCardOutcome,
  type LensResultResponse,
  type LensResultsCollection,
  type LensScope,
  type MetricReading,
  type MetricWindow,
  type NodeSurface,
  type SeriesSurface,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { createLensRunner, type LensNode } from "@enoki/engine";
import { Hono, type Context } from "hono";

import type { CheckService } from "./check-service.ts";
import {
  emptyQuery,
  failure,
  observedTime,
  scalarQuery,
  type Env,
} from "./http.ts";
import { createLensProjection, lensMetadata } from "./lens-data.ts";
import type { Observability } from "./observability.ts";
import { createQueryContext, observationFrame } from "./rule-data.ts";
import {
  hydrateSeriesBlock,
  seriesSpecFromOutcome,
  seriesWindowFrom,
} from "./series-surface.ts";
import { readNodeAt } from "./surface-routes.ts";

function parseCsvSet<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
): { ok: true; values: Set<T> } | { ok: false } {
  if (raw === undefined) return { ok: true, values: new Set() };
  const parts = raw.split(",");
  if (
    parts.length === 0 ||
    parts.some((part) => !allowed.includes(part as T)) ||
    new Set(parts).size !== parts.length
  ) {
    return { ok: false };
  }
  return { ok: true, values: new Set(parts as T[]) };
}

function parseKinds(
  raw: string | undefined,
): { ok: true; kinds?: Set<LensBlockKind> } | { ok: false } {
  if (raw === undefined) return { ok: true };
  const parsed = parseCsvSet(raw, lensBlockKindSchema.options);
  return parsed.ok ? { ok: true, kinds: parsed.values } : { ok: false };
}

function createLazyCheckStateResolver(
  checks: CheckService,
  effectiveAt: number,
  now: number,
  query: ReturnType<typeof createQueryContext>,
  targetNode?: NodeSurface,
): (nodeId: string) => LensNode["nodeCheckState"] {
  let allStates: Map<string, LensNode["nodeCheckState"]> | undefined;
  let singleState: LensNode["nodeCheckState"] | undefined;
  return (nodeId) => {
    if (targetNode !== undefined && nodeId === targetNode.nodeId) {
      if (targetNode.lifecycle === "retired") return targetNode.nodeCheckState;
      if (allStates !== undefined) return allStates.get(nodeId) ?? "unchecked";
      if (singleState === undefined) {
        const status = checks.readNodeStatus(
          nodeId,
          effectiveAt,
          now,
          "checks",
        );
        singleState =
          status !== undefined && "nodeCheckState" in status
            ? status.nodeCheckState
            : "unchecked";
      }
      return singleState;
    }
    if (allStates === undefined) {
      const topology = checks.read(effectiveAt, now, false, query);
      allStates = new Map(
        topology.nodes.map((entry) => [entry.nodeId, entry.nodeCheckState]),
      );
    }
    return allStates.get(nodeId) ?? "unchecked";
  };
}

function resolveLensScopeContext(
  context: Context<Env>,
  database: CenterDatabase,
  checks: CheckService,
  now: number,
  at: number,
  scope: LensScope,
  requestedNode: string | undefined,
) {
  if (scope === "global" || requestedNode === undefined) {
    const query = createQueryContext(database, at, now);
    const topology = checks.readDirectory(
      at,
      now,
      { status: false, checkLinks: false },
      query,
    );
    const frame = query.frame();
    return {
      effectiveAt: at,
      frame: {
        ...frame,
        topology,
        nodes: new Map(topology.nodes.map((node) => [node.nodeId, node])),
      },
      targetNodes: scope === "global" ? ([] as NodeSurface[]) : topology.nodes,
      fallbackNodes: topology.nodes,
      fallbackGlobal: true,
      query,
      resolveCheckState: createLazyCheckStateResolver(checks, at, now, query),
    };
  }
  const found = readNodeAt(
    context,
    database,
    checks,
    now,
    requestedNode,
    String(at),
    false,
  );
  if (found instanceof Response) return found;
  const { node, at: effectiveAt, topology, frame: cachedFrame } = found;
  const query = createQueryContext(database, effectiveAt, now, cachedFrame);
  const frame =
    cachedFrame ??
    observationFrame(
      database,
      effectiveAt,
      node.lifecycle === "retired" ? node.nodeId : undefined,
    );
  return {
    effectiveAt,
    frame: {
      ...frame,
      topology,
      nodes: new Map(topology.nodes.map((entry) => [entry.nodeId, entry])),
    },
    targetNodes: [node],
    fallbackNodes: [node],
    fallbackGlobal: false,
    query,
    resolveCheckState: createLazyCheckStateResolver(
      checks,
      effectiveAt,
      now,
      query,
      node,
    ),
  };
}

function evaluateCollection(
  database: CenterDatabase,
  telemetry: Observability,
  scope: LensScope,
  effectiveAt: number,
  now: number,
  frame: ReturnType<typeof observationFrame>,
  targetNodes: readonly NodeSurface[],
  fallbackNodes: readonly NodeSurface[],
  fallbackGlobal: boolean,
  query: ReturnType<typeof createQueryContext>,
  resolveCheckState: (nodeId: string) => LensNode["nodeCheckState"],
  kinds: ReadonlySet<LensBlockKind> | undefined,
  includeSeries: boolean,
  includeFallback: boolean,
) {
  const projection = createLensProjection(
    database,
    frame,
    now,
    query,
    resolveCheckState,
  );
  const rules = database
    .readLenses()
    .filter((rule) => lensMetadata(rule).scope === scope)
    .filter(
      (rule) => kinds === undefined || kinds.has(lensMetadata(rule).kind),
    );
  const runners = new Map(
    rules.map((rule) => [rule.path, createLensRunner(rule.javascript)]),
  );

  const items: LensCardOutcome[] = [];
  const consumed = new Map<string, Set<string>>();
  function recordOutcome(outcome: LensCardOutcome): void {
    if (outcome.status === "failed") {
      telemetry.internalError("lens_projection_failed", performance.now());
    }
    if (outcome.status === "not_applicable") return;
    items.push(outcome);
    if (outcome.status === "available" || outcome.status === "insufficient") {
      for (const { nodeId, key } of outcome.presentedMetrics ?? []) {
        const used = consumed.get(nodeId) ?? new Set<string>();
        used.add(key);
        consumed.set(nodeId, used);
      }
    }
  }

  if (scope === "global") {
    for (const rule of rules) {
      recordOutcome(projection.projectOutcome(runners.get(rule.path)!, rule));
    }
  } else {
    for (const node of targetNodes) {
      for (const rule of rules) {
        recordOutcome(
          projection.projectOutcome(runners.get(rule.path)!, rule, node.nodeId),
        );
      }
    }
  }

  const series: SeriesSurface[] = [];
  if (includeSeries) {
    for (const item of items) {
      const spec = seriesSpecFromOutcome(item);
      if (spec !== undefined) {
        series.push(
          hydrateSeriesBlock(database, spec, effectiveAt, now, query),
        );
      }
    }
  }

  let fallbackMetrics: FallbackSeriesResponse["fallbackMetrics"] | undefined;
  if (includeFallback) {
    const latest = new Map<string, readonly MetricReading[]>(
      fallbackNodes.map((node) => [
        node.nodeId,
        query.readLatestMetrics(node.nodeId),
      ]),
    );
    const groups = fallbackGroups(
      fallbackNodes,
      latest,
      consumed,
      effectiveAt,
      fallbackGlobal,
    );
    const windows = new Map<string, MetricWindow | undefined>();
    const from = seriesWindowFrom(effectiveAt);
    for (const group of groups) {
      for (const chart of group.series) {
        for (const { nodeId, metricKey } of chart.lines) {
          const key = JSON.stringify([nodeId, metricKey]);
          if (!windows.has(key)) {
            windows.set(key, query.readMetricWindow(nodeId, metricKey, from));
          }
        }
      }
    }
    fallbackMetrics = projectCharts([], groups, windows).fallbackMetrics;
  }

  return { items, series, fallbackMetrics };
}

/** Exposes current lens definitions, single-card projections, batch collections, and fallback series. */
export function lensRouter(
  database: CenterDatabase | undefined,
  checks: CheckService | undefined,
  telemetry: Observability,
) {
  return new Hono<Env>()
    .get("/lenses", scalarQuery("scope"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const { scope } = context.req.valid("query");
      if (scope !== undefined && scope !== "node" && scope !== "global") {
        return failure(context, 400, "invalid_query");
      }
      return database.withReadSnapshot(() => {
        const lenses = database
          .readLenses()
          .map(lensMetadata)
          .filter((entry) => scope === undefined || entry.scope === scope);
        return context.json({ versionScope: "current" as const, lenses }, 200);
      });
    })
    .get("/lenses/:lensId", emptyQuery, (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const path = `lenses/${context.req.param("lensId")}.ts`;
      if (!rulePathSchema.safeParse(path).success)
        return failure(context, 404, "lens_not_found");
      return database.withReadSnapshot(() => {
        const lens = database.readLens(path);
        if (lens === undefined) return failure(context, 404, "lens_not_found");
        return context.json(
          {
            versionScope: "current" as const,
            ...lensMetadata(lens),
            source: lens.source,
          },
          200,
        );
      });
    })
    .get(
      "/lenses/:lensId/result",
      scalarQuery("at", "node", "include"),
      (context) => {
        if (database === undefined || checks === undefined)
          return failure(context, 503, "database_unavailable");
        const now = telemetry.clock.now();
        const {
          at: time,
          node: requestedNode,
          include: rawInclude,
        } = context.req.valid("query");
        const at = time === undefined ? now : observedTime(time);
        if (at === undefined)
          return failure(context, 400, "invalid_observation_time");
        const include = parseCsvSet(rawInclude, ["series"] as const);
        if (!include.ok) return failure(context, 400, "invalid_query");

        const path = `lenses/${context.req.param("lensId")}.ts`;
        if (!rulePathSchema.safeParse(path).success)
          return failure(context, 404, "lens_not_found");
        return database.withReadSnapshot(() => {
          const lens = database.readLens(path);
          if (lens === undefined)
            return failure(context, 404, "lens_not_found");
          const meta = lensMetadata(lens);

          if (meta.scope === "global" && requestedNode !== undefined)
            return failure(context, 400, "invalid_lens_target");
          if (
            meta.scope === "node" &&
            (requestedNode === undefined || requestedNode === "")
          )
            return failure(context, 400, "invalid_lens_target");

          const runner = createLensRunner(lens.javascript);
          const resolved = resolveLensScopeContext(
            context,
            database,
            checks,
            now,
            at,
            meta.scope,
            requestedNode,
          );
          if (resolved instanceof Response) return resolved;

          const projection = createLensProjection(
            database,
            resolved.frame,
            now,
            resolved.query,
            resolved.resolveCheckState,
          );
          const item = projection.projectOutcome(
            runner,
            lens,
            resolved.targetNodes[0]?.nodeId,
          );
          if (item.status === "failed") {
            telemetry.internalError(
              "lens_projection_failed",
              performance.now(),
            );
          }
          const spec = include.values.has("series")
            ? seriesSpecFromOutcome(item)
            : undefined;
          const series =
            spec === undefined
              ? undefined
              : hydrateSeriesBlock(
                  database,
                  spec,
                  resolved.effectiveAt,
                  now,
                  resolved.query,
                );
          const body: LensResultResponse = {
            at,
            versionScope: "current",
            item,
            ...(series === undefined ? {} : { series }),
          };
          return context.json(body, 200);
        });
      },
    )
    .get(
      "/lens-results",
      scalarQuery("at", "scope", "node", "kinds", "include"),
      (context) => {
        if (database === undefined || checks === undefined)
          return failure(context, 503, "database_unavailable");
        const now = telemetry.clock.now();
        const {
          at: time,
          scope,
          node: requestedNode,
          kinds: rawKinds,
          include: rawInclude,
        } = context.req.valid("query");
        const at = time === undefined ? now : observedTime(time);
        if (at === undefined)
          return failure(context, 400, "invalid_observation_time");
        if (scope !== "node" && scope !== "global")
          return failure(context, 400, "invalid_query");
        if (scope === "global" && requestedNode !== undefined)
          return failure(context, 400, "invalid_lens_target");
        if (scope === "node" && requestedNode === "")
          return failure(context, 400, "invalid_lens_target");
        const kinds = parseKinds(rawKinds);
        if (!kinds.ok) return failure(context, 400, "invalid_query");
        const include = parseCsvSet(rawInclude, [
          "series",
          "fallback",
        ] as const);
        if (!include.ok) return failure(context, 400, "invalid_query");

        return database.withReadSnapshot(() => {
          const resolved = resolveLensScopeContext(
            context,
            database,
            checks,
            now,
            at,
            scope,
            requestedNode,
          );
          if (resolved instanceof Response) return resolved;

          const includeSeries = include.values.has("series");
          const includeFallback = include.values.has("fallback");
          const { items, series, fallbackMetrics } = evaluateCollection(
            database,
            telemetry,
            scope,
            resolved.effectiveAt,
            now,
            resolved.frame,
            resolved.targetNodes,
            resolved.fallbackNodes,
            resolved.fallbackGlobal,
            resolved.query,
            resolved.resolveCheckState,
            kinds.kinds,
            includeSeries,
            includeFallback,
          );
          const body: LensResultsCollection = {
            at,
            scope,
            versionScope: "current",
            items,
            ...(includeSeries ? { series } : {}),
            ...(includeFallback ? { fallbackMetrics } : {}),
          };
          return context.json(body, 200);
        });
      },
    )
    .get("/fallback-series", scalarQuery("at", "scope", "node"), (context) => {
      if (database === undefined || checks === undefined)
        return failure(context, 503, "database_unavailable");
      const now = telemetry.clock.now();
      const {
        at: time,
        scope,
        node: requestedNode,
      } = context.req.valid("query");
      const at = time === undefined ? now : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      if (scope !== "node" && scope !== "global")
        return failure(context, 400, "invalid_query");
      if (scope === "global" && requestedNode !== undefined)
        return failure(context, 400, "invalid_lens_target");
      if (scope === "node" && requestedNode === "")
        return failure(context, 400, "invalid_lens_target");

      return database.withReadSnapshot(() => {
        const resolved = resolveLensScopeContext(
          context,
          database,
          checks,
          now,
          at,
          scope,
          requestedNode,
        );
        if (resolved instanceof Response) return resolved;

        const { fallbackMetrics } = evaluateCollection(
          database,
          telemetry,
          scope,
          resolved.effectiveAt,
          now,
          resolved.frame,
          resolved.targetNodes,
          resolved.fallbackNodes,
          resolved.fallbackGlobal,
          resolved.query,
          resolved.resolveCheckState,
          undefined,
          false,
          true,
        );
        const body: FallbackSeriesResponse = {
          at,
          scope,
          fallbackMetrics: fallbackMetrics ?? [],
        };
        return context.json(body, 200);
      });
    });
}

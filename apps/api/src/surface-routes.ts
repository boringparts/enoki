import {
  projectFleetSurface,
  projectGlobalSurface,
  projectNodeDetail,
  type LensCardOutcome,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { Hono, type Context } from "hono";

import type { CheckService } from "./check-service.ts";
import { failure, observedTime, scalarQuery, type Env } from "./http.ts";
import { projectNodeLenses } from "./lens-data.ts";
import type { Observability } from "./observability.ts";
import { createQueryContext } from "./rule-data.ts";
import {
  readCharts,
  seriesSpecFromOutcome,
  type SeriesSpec,
} from "./series-surface.ts";

function collectSeriesSpecs(
  outcomes: readonly LensCardOutcome[] | undefined,
  blocks: readonly { kind: string }[],
): SeriesSpec[] {
  if (outcomes !== undefined) {
    return outcomes
      .map(seriesSpecFromOutcome)
      .filter((spec): spec is SeriesSpec => spec !== undefined);
  }
  return blocks.filter((block): block is SeriesSpec => block.kind === "series");
}

function readTopologyAt(
  context: Context<Env>,
  checks: CheckService | undefined,
  now: number,
  time: string | undefined,
  includeUptime = false,
  query?: ReturnType<typeof createQueryContext>,
) {
  if (checks === undefined)
    return failure(context, 503, "database_unavailable");
  const at = time === undefined ? now : observedTime(time);
  if (at === undefined)
    return failure(context, 400, "invalid_observation_time");
  return checks.read(at, now, includeUptime, query);
}

/** Node detail and metric windows both follow aliases and read retired nodes at their snapshot time. */
export function readNodeAt(
  context: Context<Env>,
  _database: CenterDatabase,
  checks: CheckService | undefined,
  now: number,
  requestedId: string,
  time: string | undefined,
) {
  if (checks === undefined)
    return failure(context, 503, "database_unavailable");
  const at = time === undefined ? now : observedTime(time);
  if (at === undefined)
    return failure(context, 400, "invalid_observation_time");
  const found = checks.readForNode(requestedId, at, now);
  return found ?? failure(context, 404, "node_not_found");
}

export function surfaceRouter(
  database: CenterDatabase | undefined,
  checks: CheckService | undefined,
  telemetry: Observability,
) {
  function fleetAt(
    context: Context<Env>,
    time: string | undefined,
    global: boolean,
  ) {
    if (database === undefined)
      return failure(context, 503, "database_unavailable");
    const now = telemetry.clock.now();
    const at = time === undefined ? now : observedTime(time);
    if (at === undefined)
      return failure(context, 400, "invalid_observation_time");
    const query = createQueryContext(database, at, now);
    const topology = readTopologyAt(context, checks, now, time, global, query);
    if (topology instanceof Response) return topology;
    const lenses = projectNodeLenses(
      database,
      topology,
      telemetry,
      undefined,
      global,
      query.frame(),
      query,
    );
    return { database, lenses, query, now };
  }

  return new Hono<Env>()
    .get("/global", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      return database.withReadSnapshot(() => {
        const fleet = fleetAt(context, context.req.valid("query").at, true);
        if (fleet instanceof Response) return fleet;
        const { database: db, lenses, query, now } = fleet;
        const charts = readCharts(
          db,
          lenses.topology.nodes,
          collectSeriesSpecs(lenses.globalOutcomes, lenses.globalBlocks),
          lenses.consumed,
          lenses.topology.at,
          now,
          true,
          query,
        );
        return context.json(
          projectGlobalSurface(
            lenses.topology,
            db.readCaseIndex(),
            lenses.globalBlocks,
            charts,
            lenses.globalOutcomes,
          ),
          200,
        );
      });
    })
    .get("/topology", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      return database.withReadSnapshot(() => {
        const fleet = fleetAt(context, context.req.valid("query").at, false);
        if (fleet instanceof Response) return fleet;
        return context.json(fleet.lenses.topology, 200);
      });
    })
    .get("/nodes/:nodeId", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const now = telemetry.clock.now();
      return database.withReadSnapshot(() => {
        const found = readNodeAt(
          context,
          database,
          checks,
          now,
          context.req.param("nodeId"),
          context.req.valid("query").at,
        );
        if (found instanceof Response) return found;
        const { node, at, topology, frame } = found;
        const query = createQueryContext(database, at, now, frame);
        const lenses = projectNodeLenses(
          database,
          topology,
          telemetry,
          node.nodeId,
          false,
          frame,
          query,
        );
        const projected = lenses.topology.nodes.find(
          ({ nodeId }) => nodeId === node.nodeId,
        )!;
        const charts = readCharts(
          database,
          [projected],
          collectSeriesSpecs(projected.lensOutcomes, projected.blocks),
          lenses.consumed,
          at,
          now,
          false,
          query,
        );
        const metrics = database.listMetricDescriptors(node.nodeId, at);
        const uptime = node.checks.map((check) => {
          const path = `checks/${check.checkId}.ts`;
          const uptimeSummary = database.readCheckUptime(path, at, now);
          return {
            ...check,
            counts: uptimeSummary.counts,
            days: uptimeSummary.days,
            recent: database.readRecentCheckEvaluations(path, at, now, 60),
            uptime: uptimeSummary,
          };
        });
        const blame =
          node.lifecycle === "retired"
            ? {}
            : database.readNodeBlame(node.nodeId, at);
        return context.json(
          projectNodeDetail(
            { ...projected, ...blame },
            at,
            database.readCaseIndex(),
            metrics,
            lenses.consumed.get(node.nodeId),
            uptime,
            charts,
          ),
          200,
        );
      });
    })
    .get("/nodes", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      return database.withReadSnapshot(() => {
        const fleet = fleetAt(context, context.req.valid("query").at, false);
        if (fleet instanceof Response) return fleet;
        return context.json(projectFleetSurface(fleet.lenses.topology), 200);
      });
    });
}

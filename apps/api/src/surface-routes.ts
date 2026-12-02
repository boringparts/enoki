import { projectFleetSurface, projectGlobalSurface } from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { Hono, type Context } from "hono";

import type { CheckService } from "./check-service.ts";
import { failure, observedTime, scalarQuery, type Env } from "./http.ts";
import { projectNodeLenses } from "./lens-data.ts";
import type { Observability } from "./observability.ts";
import { readCharts } from "./series-surface.ts";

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
    if (database === undefined || checks === undefined)
      return failure(context, 503, "database_unavailable");
    const now = telemetry.clock.now();
    const at = time === undefined ? now : observedTime(time);
    if (at === undefined)
      return failure(context, 400, "invalid_observation_time");
    const topology = checks.read(at, now, time !== undefined, global);
    const lenses = projectNodeLenses(
      database,
      topology,
      telemetry,
      undefined,
      global,
    );
    return { database, lenses };
  }

  return new Hono<Env>()
    .get("/global", scalarQuery("at"), (context) => {
      const fleet = fleetAt(context, context.req.valid("query").at, true);
      if (fleet instanceof Response) return fleet;
      const { database, lenses } = fleet;
      const charts = readCharts(
        database,
        lenses.topology.nodes,
        lenses.globalBlocks,
        lenses.consumed,
        lenses.topology.at,
        telemetry.clock.now(),
        true,
      );
      return context.json(
        projectGlobalSurface(
          lenses.topology,
          database.readCaseIndex(),
          lenses.globalBlocks,
          charts,
        ),
        200,
      );
    })
    .get("/nodes", scalarQuery("at"), (context) => {
      const fleet = fleetAt(context, context.req.valid("query").at, false);
      if (fleet instanceof Response) return fleet;
      return context.json(projectFleetSurface(fleet.lenses.topology), 200);
    });
}

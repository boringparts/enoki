import { projectCaseSurface } from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { Hono } from "hono";

import { attributeRouter } from "./attribute-routes.ts";
import { checkRouter } from "./check-routes.ts";
import type { CheckService } from "./check-service.ts";
import { edgeTokenRouter } from "./edge-token-routes.ts";
import {
  emptyQuery,
  failure,
  observedTime,
  scalarQuery,
  type Env,
} from "./http.ts";
import { lensRouter } from "./lens-routes.ts";
import { metricRouter } from "./metric-routes.ts";
import type { Observability } from "./observability.ts";
import { surfaceRouter } from "./surface-routes.ts";
import { timelineRouter } from "./timeline-routes.ts";
import { topologyRouter } from "./topology-routes.ts";

/** Mount the Web reads before other endpoints so their RPC contract includes only these routes. */
export function mountWebRoutes(
  app: Hono<Env>,
  database: CenterDatabase | undefined,
  checks: CheckService | undefined,
  telemetry: Observability,
) {
  const { clock } = telemetry;
  const routes = new Hono<Env>()
    .route("/", surfaceRouter(database, checks, telemetry))
    .route("/", lensRouter(database, checks, telemetry))
    .route("/", metricRouter(database, telemetry))
    .route("/", checkRouter(database, checks, telemetry))
    .route("/", topologyRouter(database, checks, telemetry))
    .route("/", attributeRouter(database, telemetry))
    .route("/", timelineRouter(database, telemetry))
    .route("/", edgeTokenRouter(database))
    .get("/session", emptyQuery, (context) => context.body(null, 204))
    .get("/cases", scalarQuery("at", "node"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const { at: time, node } = context.req.valid("query");
      const at = time === undefined ? clock.now() : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const all = database.readCases();
      const nodeId =
        node === undefined ? undefined : database.resolveNodeId(node);
      const titles = new Map<string, string>();
      for (const id of new Set(all.flatMap((file) => file.nodeIds))) {
        const retirement = database.readRetirement(id, at);
        if (retirement !== undefined) titles.set(id, retirement.title);
      }
      return context.json(
        projectCaseSurface(
          all,
          nodeId,
          checks?.read(at, clock.now()).nodes ?? [],
          titles,
          database.readGuardrails(),
        ),
        200,
      );
    });
  return app.route("/api", routes);
}

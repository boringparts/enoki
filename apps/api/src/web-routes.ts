import { projectCaseSurface, rulePathSchema } from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { Hono } from "hono";

import type { CheckService } from "./check-service.ts";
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
    .get("/session", emptyQuery, (context) => context.body(null, 204))
    .get("/checks/:checkId", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const checkId = context.req.param("checkId");
      const path = `checks/${checkId}.ts`;
      const { at: time } = context.req.valid("query");
      const at = time === undefined ? clock.now() : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      if (!rulePathSchema.safeParse(path).success)
        return failure(context, 404, "check_not_found");
      const revisions = database
        .readRuleHistory(path, at)
        .map(({ revisionId, activatedAt, source }) => ({
          revisionId,
          activatedAt,
          source,
        }));
      return revisions.length === 0
        ? failure(context, 404, "check_not_found")
        : context.json({ checkId, revisions }, 200);
    })
    .get("/timeline", scalarQuery("at", "from", "limit"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const {
        at: time,
        from: fromQuery,
        limit: limitQuery,
      } = context.req.valid("query");
      const at = time === undefined ? clock.now() : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const from =
        fromQuery === undefined
          ? -8_640_000_000_000_000
          : observedTime(fromQuery);
      const limit = limitQuery === undefined ? 100 : Number(limitQuery);
      if (
        from === undefined ||
        from > at ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 1000
      )
        return failure(context, 400, "invalid_timeline_window");
      return context.json(
        {
          at,
          events: database.readTimeline(from, at, limit),
        },
        200,
      );
    })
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

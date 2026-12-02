import { projectCaseSurface } from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { Hono } from "hono";
import { validator } from "hono/validator";

import type { CheckService } from "./check-service.ts";
import { failure, observedTime, scalarQuery, type Env } from "./http.ts";
import type { Observability } from "./observability.ts";
import { surfaceRouter } from "./surface-routes.ts";

const emptyQuery = validator("query", (_value, context) => {
  if (new URL(context.req.url).searchParams.size > 0)
    return failure(context, 400, "invalid_query");
  const query: Record<string, undefined> = {};
  return query;
});

export function webRouter(
  database: CenterDatabase | undefined,
  checks: CheckService | undefined,
  telemetry: Observability,
) {
  const { clock } = telemetry;
  return new Hono<Env>()
    .basePath("/api")
    .route("/", surfaceRouter(database, checks, telemetry))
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
          checks?.read(at, clock.now(), time !== undefined).nodes ?? [],
          titles,
          database.readGuardrails(),
        ),
        200,
      );
    });
}

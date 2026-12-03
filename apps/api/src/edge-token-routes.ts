import { observerIdSchema } from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { Hono } from "hono";

import { emptyQuery, failure, type Env } from "./http.ts";

/** Read-only endpoints for observer credential metadata and the configured notification sink. */
export function edgeTokenRouter(database: CenterDatabase | undefined) {
  return new Hono<Env>()
    .get("/edge-tokens", emptyQuery, (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      return context.json({ tokens: database.listEdgeTokens() }, 200);
    })
    .get("/edge-tokens/:observerId", emptyQuery, (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const observerId = context.req.param("observerId");
      if (!observerIdSchema.safeParse(observerId).success) {
        return failure(context, 400, "invalid_observer");
      }
      const token = database.readEdgeToken(observerId);
      if (token === undefined) {
        return failure(context, 404, "edge_token_not_found");
      }
      return context.json(token, 200);
    })
    .get("/notification-sink", emptyQuery, (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      return context.json({ url: database.readNotificationSink() }, 200);
    });
}

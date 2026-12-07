import type { CenterDatabase } from "@enoki/db";
import { Hono } from "hono";

import { alertRouter } from "./alert-routes.ts";
import type { AlertService } from "./alert-service.ts";
import { createAlertService } from "./alert-service.ts";
import { attributeRouter } from "./attribute-routes.ts";
import { caseRouter } from "./case-routes.ts";
import { edgeTokenRouter } from "./edge-token-routes.ts";
import { emptyQuery, type Env } from "./http.ts";
import { lensRouter } from "./lens-routes.ts";
import { metricRouter } from "./metric-routes.ts";
import type { Observability } from "./observability.ts";
import { probeRouter } from "./probe-routes.ts";
import { createProbeService, type ProbeService } from "./probe-service.ts";
import { surfaceRouter } from "./surface-routes.ts";
import {
  createSurfaceService,
  type SurfaceService,
} from "./surface-service.ts";
import { timelineRouter } from "./timeline-routes.ts";
import { topologyRouter } from "./topology-routes.ts";

/** Mount the Web reads before other endpoints so their RPC contract includes only these routes. */
export function mountWebRoutes(
  app: Hono<Env>,
  database: CenterDatabase | undefined,
  surfaces: SurfaceService | undefined = database === undefined
    ? undefined
    : createSurfaceService(database),
  telemetry: Observability,
  probes: ProbeService | undefined = database === undefined
    ? undefined
    : createProbeService(
        database,
        telemetry.probeEvaluationFinished,
        telemetry.snapshots,
      ),
  alerts: AlertService | undefined = database === undefined
    ? undefined
    : createAlertService({
        database,
        probes,
        reportEvaluation: telemetry.alertEvaluationFinished,
        snapshots: telemetry.snapshots,
      }),
) {
  const routes = new Hono<Env>()
    .route("/", surfaceRouter(database, surfaces, telemetry, probes, alerts))
    .route("/", lensRouter(database, surfaces, telemetry, probes, alerts))
    .route("/", metricRouter(database, telemetry))
    .route("/", probeRouter(database, probes, telemetry))
    .route("/", alertRouter(database, alerts, telemetry))
    .route("/", caseRouter(database, telemetry))
    .route("/", topologyRouter(database, surfaces, telemetry, probes, alerts))
    .route("/", attributeRouter(database, telemetry))
    .route("/", timelineRouter(database, telemetry))
    .route("/", edgeTokenRouter(database))
    .get("/session", emptyQuery, (context) => context.body(null, 204));
  return app.route("/api", routes);
}

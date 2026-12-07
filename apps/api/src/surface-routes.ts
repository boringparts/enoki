import {
  createBrief,
  projectNodeDetail,
  projectNodeDirectory,
  projectNodeDirectoryWithStatus,
  projectTopologyGraphWithIncludes,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { Hono, type Context } from "hono";

import { createAlertService, type AlertService } from "./alert-service.ts";
import {
  failure,
  observedTime,
  parseInclude,
  scalarQuery,
  type Env,
} from "./http.ts";
import { projectNodeLenses } from "./lens-data.ts";
import type { Observability } from "./observability.ts";
import { createProbeService, type ProbeService } from "./probe-service.ts";
import { createQueryContext, readMetricCatalog } from "./rule-data.ts";
import {
  createSurfaceService,
  type SurfaceService,
} from "./surface-service.ts";

/** Node detail and metric windows both follow aliases and read retired nodes at their snapshot time. */
export function readNodeAt(
  context: Context<Env>,
  _database: CenterDatabase,
  surfaces: SurfaceService | undefined,
  now: number,
  requestedId: string,
  time: string | undefined,
) {
  if (surfaces === undefined)
    return failure(context, 503, "database_unavailable");
  const at = time === undefined ? now : observedTime(time);
  if (at === undefined)
    return failure(context, 400, "invalid_observation_time");
  const found = surfaces.readForNode(requestedId, at, now);
  return found ?? failure(context, 404, "node_not_found");
}

export function surfaceRouter(
  database: CenterDatabase | undefined,
  surfaces: SurfaceService | undefined,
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
  return new Hono<Env>()
    .get("/topology", scalarQuery("at", "include"), (context) => {
      if (database === undefined || surfaces === undefined)
        return failure(context, 503, "database_unavailable");
      const now = telemetry.clock.now();
      const { at: atQuery, include: rawInclude } = context.req.valid("query");
      const at = atQuery === undefined ? now : observedTime(atQuery);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const includes = parseInclude(rawInclude, [
        "status",
        "probeLinks",
      ] as const);
      if (includes === undefined) return failure(context, 400, "invalid_query");
      return database.withReadSnapshot(() => {
        const query = createQueryContext(
          database,
          at,
          now,
          undefined,
          telemetry.snapshots,
        );
        const options = {
          status: includes.has("status"),
          probeLinks: includes.has("probeLinks"),
        };
        const base = surfaces.readDirectory(at, now, query);
        const withProbes =
          options.probeLinks && probes !== undefined
            ? {
                ...base,
                probeLinks: probes.readProbeLinks(at, now, undefined, query),
              }
            : base;
        const topology =
          options.status && alerts !== undefined
            ? alerts.projectTopology(withProbes, at, now, query)
            : withProbes;
        return context.json(
          projectTopologyGraphWithIncludes(topology, options),
          200,
        );
      });
    })
    .get("/nodes/:nodeId", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const now = telemetry.clock.now();
      const surfaceService =
        surfaces ?? createSurfaceService(database, telemetry.snapshots);
      return database.withReadSnapshot(() => {
        const found = readNodeAt(
          context,
          database,
          surfaceService,
          now,
          context.req.param("nodeId"),
          context.req.valid("query").at,
        );
        if (found instanceof Response) return found;
        const { node, at, requestedAt, topology: baseTopology, frame } = found;
        const query =
          found.query ??
          createQueryContext(database, at, now, frame, telemetry.snapshots);
        const topology =
          alerts === undefined
            ? baseTopology
            : alerts.projectTopology(baseTopology, at, now, query);
        const lenses = projectNodeLenses(
          database,
          topology,
          telemetry,
          node.nodeId,
          false,
          frame,
          query,
          probes,
          alerts,
        );
        const projected = lenses.topology.nodes.find(
          ({ nodeId }) => nodeId === node.nodeId,
        )!;
        const metrics = readMetricCatalog(database, node.nodeId, at, now);
        const blame =
          node.lifecycle === "retired"
            ? {}
            : database.readNodeBlame(node.nodeId, at);
        return context.json(
          projectNodeDetail(
            { ...projected, ...blame },
            requestedAt,
            database.readCasesAt(requestedAt, {
              includeEntries: false,
              includeResolution: false,
            }),
            metrics,
          ),
          200,
        );
      });
    })
    .get("/nodes", scalarQuery("at", "include"), (context) => {
      if (database === undefined || surfaces === undefined)
        return failure(context, 503, "database_unavailable");
      const now = telemetry.clock.now();
      const { at: atQuery, include: rawInclude } = context.req.valid("query");
      const at = atQuery === undefined ? now : observedTime(atQuery);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const includes = parseInclude(rawInclude, ["status"] as const);
      if (includes === undefined) return failure(context, 400, "invalid_query");
      const withStatus = includes.has("status");
      return database.withReadSnapshot(() => {
        const query = createQueryContext(
          database,
          at,
          now,
          undefined,
          telemetry.snapshots,
        );
        const baseTopology = surfaces.readDirectory(at, now, query);
        const topology =
          withStatus && alerts !== undefined
            ? alerts.projectTopology(baseTopology, at, now, query)
            : baseTopology;
        return context.json(
          withStatus
            ? projectNodeDirectoryWithStatus(topology)
            : projectNodeDirectory(topology),
          200,
        );
      });
    })
    .get("/brief", scalarQuery("at", "includeHost"), (context) => {
      if (database === undefined || surfaces === undefined)
        return failure(context, 503, "database_unavailable");
      const now = telemetry.clock.now();
      const { at: atQuery, includeHost: rawIncludeHost } =
        context.req.valid("query");
      const at = atQuery === undefined ? now : observedTime(atQuery);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      if (
        rawIncludeHost !== undefined &&
        rawIncludeHost !== "true" &&
        rawIncludeHost !== "false"
      ) {
        return failure(context, 400, "invalid_query");
      }
      const includeHost = rawIncludeHost === "true";
      return context.json(
        database.withReadSnapshot(() => {
          const query = createQueryContext(
            database,
            at,
            now,
            undefined,
            telemetry.snapshots,
          );
          const base = surfaces.readDirectory(at, now, query);
          const withProbes =
            probes === undefined
              ? base
              : {
                  ...base,
                  probeLinks: probes.readProbeLinks(at, now, undefined, query),
                };
          const projected =
            alerts === undefined
              ? withProbes
              : alerts.projectTopology(withProbes, at, now, query);
          const activeAlerts =
            alerts === undefined
              ? []
              : alerts.readActiveAlertsAt(at, now, undefined, query);
          return createBrief(
            projected,
            database.readCasesAt(at, {
              includeEntries: false,
              includeResolution: false,
            }),
            includeHost,
            activeAlerts,
          );
        }),
        200,
      );
    });
}

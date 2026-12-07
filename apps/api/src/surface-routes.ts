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
import type { CheckService } from "./check-service.ts";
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

/** Node detail and metric windows both follow aliases and read retired nodes at their snapshot time. */
export function readNodeAt(
  context: Context<Env>,
  _database: CenterDatabase,
  checks: CheckService | undefined,
  now: number,
  requestedId: string,
  time: string | undefined,
  evaluateChecks = true,
  evaluateAllChecks = false,
) {
  if (checks === undefined)
    return failure(context, 503, "database_unavailable");
  const at = time === undefined ? now : observedTime(time);
  if (at === undefined)
    return failure(context, 400, "invalid_observation_time");
  const found = checks.readForNode(
    requestedId,
    at,
    now,
    evaluateChecks,
    evaluateAllChecks,
  );
  return found ?? failure(context, 404, "node_not_found");
}

export function surfaceRouter(
  database: CenterDatabase | undefined,
  checks: CheckService | undefined,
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
      if (database === undefined || checks === undefined)
        return failure(context, 503, "database_unavailable");
      const now = telemetry.clock.now();
      const { at: atQuery, include: rawInclude } = context.req.valid("query");
      const at = atQuery === undefined ? now : observedTime(atQuery);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const includes = parseInclude(rawInclude, [
        "status",
        "checkLinks",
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
          checkLinks: includes.has("checkLinks"),
          probeLinks: includes.has("probeLinks"),
        };
        const base = checks.readDirectory(at, now, options, query);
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
      return database.withReadSnapshot(() => {
        const found = readNodeAt(
          context,
          database,
          checks,
          now,
          context.req.param("nodeId"),
          context.req.valid("query").at,
          true,
          false,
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
        const checkItems = node.checks.map((check) => {
          const path = `checks/${check.checkId}.ts`;
          return {
            ...check,
            availability: database.readCheckAvailability(path, at, now),
            recent: database.readRecentCheckEvaluations(path, at, now),
          };
        });
        const blame =
          node.lifecycle === "retired"
            ? {}
            : database.readNodeBlame(node.nodeId, at);
        return context.json(
          projectNodeDetail(
            { ...projected, ...blame, checks: checkItems },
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
      if (database === undefined || checks === undefined)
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
        const baseTopology = checks.readDirectory(
          at,
          now,
          { status: withStatus, checkLinks: false },
          query,
        );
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
      if (database === undefined || checks === undefined)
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
          const base = checks.read(at, now);
          const projected =
            alerts === undefined
              ? base
              : alerts.projectTopology(base, at, now, query);
          return createBrief(
            projected,
            database.readCasesAt(at, {
              includeEntries: false,
              includeResolution: false,
            }),
            includeHost,
          );
        }),
        200,
      );
    });
}

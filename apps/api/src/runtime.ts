import { randomBytes } from "node:crypto";
import { posix } from "node:path";

import {
  counterWindowStart,
  observationBatchSchema,
  observationEnvelopeSchema,
  observedAtSchema,
  observerIdSchema,
  workspacePushSchema,
  notificationSinkSchema,
  rulePathSchema,
  type TopologySurface,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { routePath } from "hono/route";

import { bearerToken, matchesToken, tokenHash } from "./auth.ts";
import type { CheckService } from "./check-service.ts";
import { atFor, failure, observedTime, readJson, type Env } from "./http.ts";
import { knowledgeRouter } from "./knowledge-routes.ts";
import { projectNodeLenses } from "./lens-data.ts";
import type { NotificationSink } from "./notification-sink.ts";
import type { Observability } from "./observability.ts";
import { observationFrame } from "./rule-data.ts";
import { createSeriesSurface, seriesPoints } from "./series-surface.ts";
import { pullWorkspace, pushWorkspace } from "./workspace.ts";

function isObserverId(input: unknown): input is string {
  return observerIdSchema.safeParse(input).success;
}

function isApiPath(path: string): boolean {
  return path === "/api" || path.startsWith("/api/");
}

export function createApp(
  database: CenterDatabase | undefined,
  adminHash: Buffer,
  telemetry: Observability,
  webRoot?: string,
  checks?: CheckService,
  notifications?: NotificationSink,
) {
  function topologyFor(context: Context<Env>, includeUptime = false) {
    if (checks === undefined)
      return failure(context, 503, "database_unavailable");
    const at = atFor(context, telemetry.clock.now());
    if (at === undefined)
      return failure(context, 400, "invalid_observation_time");
    return checks.read(
      at,
      telemetry.clock.now(),
      context.req.query("at") !== undefined,
      includeUptime,
    );
  }

  function findNode(context: Context<Env>) {
    const topology = topologyFor(context);
    if (topology instanceof Response) return topology;
    const requestedId = context.req.param("nodeId") ?? "";
    const nodeId = database?.resolveNodeId(requestedId) ?? requestedId;
    const retirement = database?.readRetirement(nodeId, topology.at);
    if (retirement !== undefined) {
      const archived = checks!.read(
        retirement.snapshotAt,
        telemetry.clock.now(),
        true,
        false,
        nodeId,
      );
      const previous = archived.nodes.find((entry) => entry.nodeId === nodeId);
      if (previous !== undefined) {
        const node = {
          ...previous,
          title: retirement.title,
          lifecycle: "retired" as const,
          healthState: "unknown" as const,
          nodeIndicator: "unknown" as const,
          retiredAt: retirement.retiredAt,
        };
        return {
          node,
          at: archived.at,
          topology: {
            ...archived,
            nodes: archived.nodes.map((entry) =>
              entry.nodeId === nodeId ? node : entry,
            ),
          },
        };
      }
    }
    const node = topology.nodes.find((entry) => entry.nodeId === nodeId);
    return node === undefined
      ? failure(context, 404, "node_not_found")
      : { node, at: topology.at, topology };
  }

  function lensesFor(topology: TopologySurface, targetId?: string) {
    const store = database!;
    const frame = observationFrame(store, topology.at);
    return projectNodeLenses(
      store,
      {
        ...frame,
        topology,
        nodes: new Map(topology.nodes.map((node) => [node.nodeId, node])),
      },
      telemetry.clock.now(),
      () =>
        telemetry.internalError("lens_projection_failed", performance.now()),
      targetId,
    );
  }

  function fleetFor(context: Context<Env>, includeUptime = false) {
    const topology = topologyFor(context, includeUptime);
    if (topology instanceof Response) return topology;
    const lenses = lensesFor(topology);
    const fleet = {
      at: topology.at,
      nodes: lenses.nodes,
      uptime: topology.uptime,
    };
    if (!includeUptime) return context.json(fleet);
    const blocks = lenses.globalBlocks();
    const charts = createSeriesSurface(
      database!,
      topology.at,
      telemetry.clock.now(),
    );
    return context.json({
      ...fleet,
      ...openCaseCount(),
      blocks,
      series: charts.resolve(blocks),
      fallbackMetrics: charts.fallback(lenses.nodes, lenses.consumed, true),
    });
  }

  function openCaseCount(nodeId?: string) {
    const count = database!
      .readCaseIndex()
      .filter(
        ({ archivedAt, nodeIds }) =>
          archivedAt === undefined &&
          (nodeId === undefined || nodeIds.includes(nodeId)),
      ).length;
    return count === 0 ? {} : { openCaseCount: count };
  }

  const app = new Hono<Env>()
    .onError((_error, context) => {
      telemetry.internalError("request_failed", context.get("startedAt"));
      return failure(context, 500, "internal_error");
    })
    .use("*", async (context, next) => {
      context.set("startedAt", performance.now());
      const finished = telemetry.requestStarted(context.req.method);
      try {
        await next();
      } finally {
        const { status } = context.res;
        // Only log registered route templates. The actual URL can contain secrets.
        const path = routePath(context) || "*";
        finished(
          path,
          status,
          context.get("errorCode") ?? (status >= 400 ? `http_${status}` : null),
        );
      }
    })
    .use("*", async (context, next) => {
      const { method, path } = context.req;
      if (isApiPath(path) && !(method === "GET" && path === "/api/health")) {
        context.header("Cache-Control", "no-store");
        const token = bearerToken(context.req.header("Authorization"));
        if (method === "POST" && path === "/api/ingest") {
          const observerId =
            token === undefined
              ? undefined
              : database?.edgeObserver(tokenHash(token).toString("hex"));
          if (observerId !== undefined) {
            context.set("observerId", observerId);
            return await next();
          }
        } else if (token !== undefined && matchesToken(token, adminHash)) {
          return await next();
        }
        context.header("WWW-Authenticate", "Bearer");
        return failure(context, 401, "unauthorized");
      }
      return await next();
    })
    .get("/api/health", (context) => {
      context.header("Cache-Control", "no-store");
      try {
        database?.checkReady();
        if (database !== undefined) {
          telemetry.diagnostics();
          return context.json({ ok: true }, 200);
        }
      } catch {
        telemetry.internalError(
          "database_probe_failed",
          context.get("startedAt"),
        );
      }
      context.set("errorCode", "database_unavailable");
      telemetry.diagnostics();
      return context.json({ ok: false }, 503);
    })
    .get("/api/session", (context) => context.body(null, 204))
    .post("/api/edge-tokens", async (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const body = await readJson(context.req.raw);
      if (
        typeof body !== "object" ||
        body === null ||
        !("observerId" in body) ||
        !isObserverId(body.observerId)
      ) {
        return failure(context, 400, "invalid_observer");
      }
      const { observerId } = body;
      const edgeToken = randomBytes(32).toString("base64url");
      const createdAt = telemetry.clock.now();
      if (
        !database.issueEdgeToken({
          observerId,
          hash: tokenHash(edgeToken).toString("hex"),
          createdAt,
        })
      ) {
        return failure(context, 409, "edge_token_exists");
      }
      return context.json({ observerId, createdAt, edgeToken }, 201);
    })
    .get("/api/edge-tokens", (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      return context.json({ tokens: database.listEdgeTokens() });
    })
    .delete("/api/edge-tokens/:observerId", (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      if (!database.revokeEdgeToken(context.req.param("observerId"))) {
        return failure(context, 404, "edge_token_not_found");
      }
      return context.body(null, 204);
    })
    .get("/api/workspace/pull", (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      return context.json(pullWorkspace(database, telemetry.clock.now()));
    })
    .post("/api/workspace/push", async (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const request = workspacePushSchema.safeParse(
        await readJson(context.req.raw),
      );
      if (!request.success) return failure(context, 400, "invalid_workspace");
      const now = telemetry.clock.now();
      const result = pushWorkspace(
        database,
        request.data,
        now,
        telemetry.checkEvaluationFinished,
        (path, revision) => checks?.activate(path, revision, now),
        checks === undefined
          ? undefined
          : (at) => checks.read(at, now, at !== now),
      );
      if ("status" in result) {
        const { status, code, diagnostics } = result;
        context.set("errorCode", code);
        return context.json({ code, diagnostics }, status);
      }
      if (request.data.dryRun !== true) notifications?.flush();
      return context.json(result.result);
    })
    .get("/api/notification-sink", (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      return context.json({ url: database.readNotificationSink() });
    })
    .put("/api/notification-sink", async (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const sink = notificationSinkSchema.safeParse(
        await readJson(context.req.raw),
      );
      if (!sink.success)
        return failure(context, 400, "invalid_notification_sink");
      database.setNotificationSink(sink.data.url);
      return context.body(null, 204);
    })
    .get("/api/checks/:checkId", (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const checkId = context.req.param("checkId");
      const path = `checks/${checkId}.ts`;
      const at = atFor(context, telemetry.clock.now());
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
        : context.json({ checkId, revisions });
    })
    .route("/api", knowledgeRouter(database, checks, telemetry.clock))
    .get("/api/topology", (context) => {
      const topology = topologyFor(context);
      return topology instanceof Response
        ? topology
        : context.json({ ...topology, nodes: lensesFor(topology).nodes });
    })
    .get("/api/global", (context) => fleetFor(context, true))
    .get("/api/nodes", (context) => fleetFor(context))
    .get("/api/nodes/:nodeId", (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const found = findNode(context);
      if (found instanceof Response) return found;
      const { node, at, topology } = found;
      const lenses = lensesFor(topology, node.nodeId);
      const projected = lenses.nodes.find(
        ({ nodeId }) => nodeId === node.nodeId,
      )!;
      const charts = createSeriesSurface(database, at, telemetry.clock.now());
      const metrics = database.listMetricDescriptors(node.nodeId, at);
      const used = lenses.consumed.get(node.nodeId);
      const fallback = metrics.filter(({ key }) => !used?.has(key));
      const resetDay = node.attributes["billing.reset_day"];
      const uptime = node.checks.map((check) => ({
        ...check,
        ...database.readCheckUptime(`checks/${check.checkId}.ts`, at),
      }));
      return context.json({
        ...projected,
        ...openCaseCount(node.nodeId),
        ...database.readNodeBlame(node.nodeId, at),
        series: charts.resolve(projected.blocks),
        fallbackMetrics: charts.fallback([projected], lenses.consumed),
        metricWindows: {
          metrics: fallback,
          billingAvailable:
            counterWindowStart(
              at,
              { monthlyResetDayAttr: "billing.reset_day" },
              resetDay,
            ) !== undefined,
        },
        ...(metrics?.length ? { metrics } : {}),
        ...(uptime?.length ? { uptime } : {}),
      });
    })
    .get("/api/nodes/:nodeId/metrics/:key", (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const found = findNode(context);
      if (found instanceof Response) return found;
      const { node, at } = found;
      const {
        from: fromQuery,
        windowSeconds,
        monthlyResetDayAttr: requestedResetDay,
        window,
        view,
      } = context.req.query();
      if (
        window !== undefined &&
        (window !== "billing" || requestedResetDay !== undefined)
      )
        return failure(context, 400, "invalid_metric_window");
      const monthlyResetDayAttr =
        window === "billing" ? "billing.reset_day" : requestedResetDay;
      if (
        [fromQuery, windowSeconds, monthlyResetDayAttr].filter(
          (value) => value !== undefined,
        ).length > 1
      )
        return failure(context, 400, "invalid_metric_window");
      const from =
        fromQuery !== undefined
          ? observedTime(fromQuery)
          : monthlyResetDayAttr !== undefined
            ? counterWindowStart(
                at,
                { monthlyResetDayAttr },
                node.attributes[monthlyResetDayAttr],
              )
            : counterWindowStart(at, {
                windowSeconds:
                  windowSeconds === undefined ? 86_400 : Number(windowSeconds),
              });
      if (
        from === undefined ||
        from > at ||
        !observedAtSchema.safeParse(from).success
      )
        return failure(context, 400, "invalid_metric_window");
      const result = database.readMetricWindow(
        node.nodeId,
        context.req.param("key"),
        {
          from,
          at,
          now: telemetry.clock.now(),
        },
      );
      if (result === undefined)
        return failure(context, 404, "metric_not_found");
      if (view !== "chart") return context.json(result);
      return context.json({
        ...result,
        series: {
          kind: "series" as const,
          blockId: JSON.stringify([node.nodeId, result.key, "window"]),
          title: result.key,
          unit: result.unit,
          stale:
            result.latestAt !== undefined && at - result.latestAt > 300_000,
          lines: [
            {
              label: result.key,
              nodeId: node.nodeId,
              metricKey: result.key,
              points: seriesPoints(
                result,
                result.kind === "counter" ? "cumulative_delta" : "raw",
              ),
            },
          ],
        },
      });
    })
    .get("/api/timeline", (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const at = atFor(context, telemetry.clock.now());
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const { from: fromQuery, limit: limitQuery } = context.req.query();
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
      return context.json({
        at,
        events: database.readTimeline(from, at, limit),
      });
    })
    .post("/api/ingest", async (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const body = await readJson(context.req.raw);
      const single = observationEnvelopeSchema.safeParse(body);
      const batch = single.success
        ? { envelopes: [single.data], disconnectionRecord: undefined }
        : observationBatchSchema.safeParse(body).data;
      if (batch === undefined) return failure(context, 400, "invalid_envelope");
      const observerId = context.get("observerId");
      if (batch.envelopes.some((entry) => entry.observerId !== observerId))
        return failure(context, 403, "observer_mismatch");
      const now = telemetry.clock.now();
      const accepted = database.appendObservations(
        batch.envelopes,
        now,
        batch.disconnectionRecord === undefined
          ? undefined
          : { observerId, report: batch.disconnectionRecord },
        (observations) =>
          checks?.accept(
            observations,
            now,
            batch.disconnectionRecord !== undefined ||
              batch.envelopes.length > 1,
          ),
      );
      if (accepted.length > 0) notifications?.flush();
      return context.json({ ok: true }, 202);
    });
  if (webRoot !== undefined) {
    const assets = serveStatic({ root: webRoot });
    const html = serveStatic({ root: webRoot, path: "index.html" });
    app.use("/assets/*", assets);
    app.use("*", async (context, next) => {
      const { path } = context.req;
      if (
        isApiPath(path) ||
        (posix.extname(path) !== "" && !/^\/nodes\/[^/]+$/u.test(path)) ||
        !(path === "/" || context.req.header("Accept")?.includes("text/html"))
      ) {
        return await next();
      }
      return await html(context, next);
    });
  }
  return app;
}

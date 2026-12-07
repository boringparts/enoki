import { randomBytes } from "node:crypto";
import { posix } from "node:path";

import {
  notificationPolicyPath,
  notificationSinkConfigSchema,
  notificationSinkNameSchema,
  observationBatchSchema,
  observationEnvelopeSchema,
  observerIdSchema,
  workspacePushSchema,
  notificationSinkSchema,
  type ObservationEnvelope,
} from "@enoki/core";
import type { CenterDatabase, NeighborCorrection } from "@enoki/db";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { routePath } from "hono/route";

import type { AlertService } from "./alert-service.ts";
import { bearerToken, matchesToken, tokenHash } from "./auth.ts";
import type { CatchupQueue } from "./catchup.ts";
import type { CheckService } from "./check-service.ts";
import { emptyQuery, failure, readJson, type Env } from "./http.ts";
import { readIngestJson } from "./ingest-body.ts";
import { knowledgeRouter } from "./knowledge-routes.ts";
import {
  sendNotificationSinkTest,
  type NotificationService,
} from "./notification-service.ts";
import type { NotificationSink } from "./notification-sink.ts";
import type { Observability } from "./observability.ts";
import type { ProbeService } from "./probe-service.ts";
import { mountWebRoutes } from "./web-routes.ts";
import { pullWorkspace, pushWorkspace } from "./workspace.ts";

function isObserverId(input: unknown): input is string {
  return observerIdSchema.safeParse(input).success;
}

function hasDistinctCollectorStreams(
  envelopes: readonly ObservationEnvelope[],
): boolean {
  const seen = new Set<string>();
  for (const { observerId, collectorId } of envelopes) {
    const key = `${observerId}\0${collectorId}`;
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function allLeasesCover(
  envelopes: readonly ObservationEnvelope[],
  at: number,
): boolean {
  return envelopes.every(
    ({ observedAt, leaseMs }) =>
      leaseMs !== undefined && observedAt <= at && at < observedAt + leaseMs,
  );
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
  catchup?: CatchupQueue,
  probes?: ProbeService,
  alerts?: AlertService,
  alertNotifications?: NotificationService,
) {
  const middleware = new Hono<Env>()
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
            context.header("X-Center-Time", String(telemetry.clock.now()));
            return await next();
          }
        } else if (token !== undefined && matchesToken(token, adminHash)) {
          context.header("X-Center-Time", String(telemetry.clock.now()));
          return await next();
        }
        context.header("WWW-Authenticate", "Bearer");
        return failure(context, 401, "unauthorized");
      }
      return await next();
    })
    .get("*", compress());
  const app = mountWebRoutes(
    middleware,
    database,
    checks,
    telemetry,
    probes,
    alerts,
  )
    .get("/api/diagnostics", (context) =>
      context.json(telemetry.diagnosticsSnapshot()),
    )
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
        telemetry,
        (path, revision) => {
          if (
            revision?.binding.kind === "probe" ||
            path.startsWith("probes/")
          ) {
            probes?.activate(
              path,
              revision as Parameters<ProbeService["activate"]>[1],
              now,
            );
            return;
          }
          if (
            revision?.binding.kind === "alert" ||
            path.startsWith("alerts/")
          ) {
            alerts?.activate(
              path,
              revision as Parameters<AlertService["activate"]>[1],
              now,
            );
            return;
          }
          checks?.activate(
            path,
            revision as Parameters<CheckService["activate"]>[1],
            now,
          );
        },
        checks === undefined ? undefined : (at) => checks.read(at, now),
        (changed) => {
          if (changed.has(notificationPolicyPath)) {
            if (alertNotifications !== undefined) {
              alertNotifications.onPolicyUpdated(now);
            } else {
              alerts?.recordExternalRuleFailure(
                notificationPolicyPath,
                undefined,
                null,
                now,
              );
            }
          }
          if ([...changed].some((path) => path.startsWith("probes/"))) {
            alerts?.reconcileProbeDependents(now, changed);
          }
        },
      );
      if ("status" in result) {
        const { status, code, diagnostics, changedWarnings } = result;
        context.set("errorCode", code);
        return context.json(
          {
            code,
            diagnostics,
            ...(changedWarnings === undefined ? {} : { changedWarnings }),
          },
          status,
        );
      }
      if (request.data.dryRun !== true) {
        notifications?.flush();
        alertNotifications?.flush();
      }
      return context.json(result.result);
    })
    .get("/api/notification-sinks", emptyQuery, (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      return context.json({ sinks: database.listNotificationSinks() }, 200);
    })
    .put("/api/notification-sinks/:name", emptyQuery, async (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const nameParsed = notificationSinkNameSchema.safeParse(
        context.req.param("name"),
      );
      if (!nameParsed.success)
        return failure(context, 400, "invalid_notification_sink_name");
      const configParsed = notificationSinkConfigSchema.safeParse(
        await readJson(context.req.raw),
      );
      if (!configParsed.success)
        return failure(context, 400, "invalid_notification_sink");
      const summary = database.upsertNotificationSink(
        nameParsed.data,
        configParsed.data,
        telemetry.clock.now(),
      );
      return context.json(summary, 200);
    })
    .delete("/api/notification-sinks/:name", emptyQuery, (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const nameParsed = notificationSinkNameSchema.safeParse(
        context.req.param("name"),
      );
      if (!nameParsed.success)
        return failure(context, 400, "invalid_notification_sink_name");
      if (!database.deleteNotificationSink(nameParsed.data)) {
        return failure(context, 404, "notification_sink_not_found");
      }
      return context.body(null, 204);
    })
    .post("/api/notification-sinks/:name/test", emptyQuery, async (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const nameParsed = notificationSinkNameSchema.safeParse(
        context.req.param("name"),
      );
      if (!nameParsed.success)
        return failure(context, 400, "invalid_notification_sink_name");
      if (database.readNotificationSinkSummary(nameParsed.data) === undefined) {
        return failure(context, 404, "notification_sink_not_found");
      }
      try {
        const res =
          alertNotifications !== undefined
            ? await alertNotifications.sendTest(nameParsed.data)
            : await sendNotificationSinkTest(
                database,
                nameParsed.data,
                telemetry,
              );
        return context.json(res, 200);
      } catch (error) {
        context.set("errorCode", "notification_delivery_failed");
        return context.json(
          {
            code: "notification_delivery_failed",
            message:
              error instanceof Error
                ? error.message
                : "Notification delivery failed.",
          },
          502,
        );
      }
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
    .route("/api", knowledgeRouter(database, checks, telemetry.clock))
    .post("/api/ingest", async (context) => {
      const ingestStartedAt = performance.now();
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const body = await readIngestJson(context.req.raw);
      if (!body.ok) return failure(context, body.status, body.code);
      const single = observationEnvelopeSchema.safeParse(body.value);
      const batch = single.success
        ? { envelopes: [single.data], disconnectionRecord: undefined }
        : observationBatchSchema.safeParse(body.value).data;
      if (batch === undefined) return failure(context, 400, "invalid_envelope");
      const observerId = context.get("observerId");
      if (batch.envelopes.some((entry) => entry.observerId !== observerId))
        return failure(context, 403, "observer_mismatch");
      const now = telemetry.clock.now();
      let deferred:
        | {
            readonly observations: readonly ObservationEnvelope[];
            readonly corrections: readonly NeighborCorrection[];
            readonly reachesLiveFrontier: boolean;
          }
        | undefined;
      let flushedSync = false;
      const accepted = database.appendObservations(
        batch.envelopes,
        now,
        batch.disconnectionRecord === undefined
          ? undefined
          : { observerId, report: batch.disconnectionRecord },
        (observations, corrections) => {
          const reachesLiveFrontier =
            batch.disconnectionRecord !== undefined ||
            observations.some(
              ({ observedAt, leaseMs }) =>
                leaseMs !== undefined &&
                observedAt <= now &&
                now < observedAt + leaseMs,
            );
          const isLiveRealTimeBatch =
            batch.disconnectionRecord === undefined &&
            corrections.length === 0 &&
            hasDistinctCollectorStreams(observations) &&
            allLeasesCover(observations, now);
          if (!isLiveRealTimeBatch && catchup !== undefined) {
            deferred = { observations, corrections, reachesLiveFrontier };
            return;
          }
          checks?.accept(
            observations,
            now,
            !isLiveRealTimeBatch,
            corrections,
            reachesLiveFrontier,
          );
          probes?.accept(
            observations,
            now,
            !isLiveRealTimeBatch,
            corrections,
            reachesLiveFrontier,
          );
          alerts?.accept(
            observations,
            now,
            !isLiveRealTimeBatch,
            corrections,
            reachesLiveFrontier,
          );
          flushedSync = true;
        },
      );
      if (deferred !== undefined) {
        catchup?.enqueue({
          envelopes: deferred.observations,
          corrections: deferred.corrections,
          acceptedAt: now,
          bytes: body.bytes,
          reachesLiveFrontier: deferred.reachesLiveFrontier,
        });
      } else if (flushedSync && accepted.length > 0) {
        notifications?.flush();
        alertNotifications?.flush();
      }
      telemetry.ingestFinished({
        startedAt: ingestStartedAt,
        envelopes: batch.envelopes.length,
        accepted: accepted.length,
      });
      return context.json({ ok: true }, 202);
    });
  if (webRoot !== undefined) {
    const assets = serveStatic({ root: webRoot });
    const html = serveStatic({ root: webRoot, path: "index.html" });
    app.use("/assets/*", async (context, next) => {
      const response = await assets(context, next);
      if (response?.ok)
        response.headers.set(
          "Cache-Control",
          "public, max-age=31536000, immutable",
        );
      return response;
    });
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

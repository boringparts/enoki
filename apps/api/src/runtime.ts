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
  type ObservationEnvelope,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { routePath } from "hono/route";

import type { AlertService } from "./alert-service.ts";
import { bearerToken, matchesToken, tokenHash } from "./auth.ts";
import { CatchupOverCapacity, type CatchupQueue } from "./catchup.ts";
import { emptyQuery, failure, readJson, type Env } from "./http.ts";
import { readIngestJson } from "./ingest-body.ts";
import { knowledgeRouter } from "./knowledge-routes.ts";
import { resolveCaseNodeTitle } from "./knowledge.ts";
import {
  sendNotificationSinkTest,
  type NotificationService,
} from "./notification-service.ts";
import type { Observability } from "./observability.ts";
import type { ProbeService } from "./probe-service.ts";
import {
  createSurfaceService,
  type SurfaceService,
} from "./surface-service.ts";
import type { WebDocument } from "./web-document.ts";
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
  web?: WebDocument,
  surfaces: SurfaceService | undefined = database === undefined
    ? undefined
    : createSurfaceService(database, telemetry.snapshots),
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
    surfaces,
    telemetry,
    probes,
    alerts,
  )
    .get("/api/diagnostics", (context) => {
      const snapshot = telemetry.diagnosticsSnapshot();
      if (database === undefined) return context.json(snapshot);
      const at = telemetry.clock.now();
      const edgeAgents = database.withReadSnapshot(() =>
        database.readOnlineEdgeSelfObservations(at, at).map((agent) => ({
          ...agent,
          title: resolveCaseNodeTitle(database, agent.nodeId, at),
        })),
      );
      return context.json({ ...snapshot, edgeAgents });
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
          }
        },
        surfaces === undefined
          ? undefined
          : (at) => surfaces.readDirectory(at, now),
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
    .route("/api", knowledgeRouter(database, surfaces, telemetry.clock))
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
      let deferred: Parameters<CatchupQueue["enqueue"]>[0] | undefined;
      let isLiveRealTimeBatch = false;
      let reachesLiveFrontier = false;
      let accepted: ObservationEnvelope[];
      try {
        accepted = database.appendObservations(
          batch.envelopes,
          now,
          batch.disconnectionRecord === undefined
            ? undefined
            : { observerId, report: batch.disconnectionRecord },
          (observations) => {
            if (deferred !== undefined) return;
            probes?.accept(
              observations,
              now,
              !isLiveRealTimeBatch,
              reachesLiveFrontier,
            );
            alerts?.accept(
              observations,
              now,
              !isLiveRealTimeBatch,
              reachesLiveFrontier,
              observerId,
            );
          },
          (observations, recoveryInserted) => {
            isLiveRealTimeBatch =
              !recoveryInserted &&
              hasDistinctCollectorStreams(observations) &&
              allLeasesCover(observations, now);
            reachesLiveFrontier =
              recoveryInserted ||
              observations.some(
                ({ observedAt, leaseMs }) =>
                  leaseMs !== undefined &&
                  observedAt <= now &&
                  now < observedAt + leaseMs,
              );
            if (isLiveRealTimeBatch || catchup === undefined) return;
            const bytes =
              observations.length === batch.envelopes.length
                ? body.bytes
                : Buffer.byteLength(
                    JSON.stringify({
                      envelopes: observations,
                      disconnectionRecord: batch.disconnectionRecord,
                    }),
                  );
            const job = {
              envelopes: observations,
              acceptedAt: now,
              bytes,
              reachesLiveFrontier,
              observerId,
            };
            if (catchup.admit(job)) deferred = job;
          },
        );
      } catch (error) {
        if (!(error instanceof CatchupOverCapacity)) throw error;
        catchup?.reject();
        context.header("Retry-After", "5");
        return failure(context, 503, "catchup_over_capacity");
      }
      // Admission, commit, and enqueue run synchronously on the same event loop.
      if (deferred !== undefined) {
        catchup?.enqueue(deferred);
      } else if (accepted.length > 0) {
        alertNotifications?.flush();
      }
      telemetry.ingestFinished({
        startedAt: ingestStartedAt,
        envelopes: batch.envelopes.length,
        accepted: accepted.length,
      });
      return context.json({ ok: true }, 202);
    });
  if (web !== undefined) {
    const assets = serveStatic({ root: web.root });
    const html = serveStatic({
      root: web.root,
      path: "index.html",
      onFound: (_, context) => context.header("Cache-Control", "no-cache"),
    });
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
      const { method, path } = context.req;
      if (
        (method !== "GET" && method !== "HEAD") ||
        isApiPath(path) ||
        (posix.extname(path) !== "" && !/^\/nodes\/[^/]+$/u.test(path)) ||
        !(path === "/" || context.req.header("Accept")?.includes("text/html"))
      ) {
        return await next();
      }
      if (web.index === undefined) return await html(context, next);
      return context.html(web.index, 200, { "Cache-Control": "no-cache" });
    });
  }
  return app;
}

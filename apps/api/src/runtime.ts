import { randomBytes } from "node:crypto";
import { posix } from "node:path";

import {
  buildObservationGraph,
  observationEnvelopeSchema,
  observedAtSchema,
  observerIdSchema,
  projectTopologySurface,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { routePath } from "hono/route";
import type { ContentfulStatusCode } from "hono/utils/http-status";

import { bearerToken, matchesToken, tokenHash } from "./auth.ts";
import type { Observability } from "./observability.ts";

type Env = {
  Variables: { observerId: string; errorCode: string; startedAt: number };
};

function failure<T extends ContentfulStatusCode>(
  context: Context<Env>,
  status: T,
  code: string,
) {
  context.set("errorCode", code);
  return context.json({ code }, status);
}

function isObserverId(input: unknown): input is string {
  return observerIdSchema.safeParse(input).success;
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

function isApiPath(path: string): boolean {
  return path === "/api" || path.startsWith("/api/");
}

export function createApp(
  database: CenterDatabase | undefined,
  adminHash: Buffer,
  telemetry: Observability,
  webRoot?: string,
) {
  function topologyFor(context: Context<Env>) {
    if (database === undefined)
      return failure(context, 503, "database_unavailable");
    const query = context.req.query("at");
    const at = query === undefined ? telemetry.clock.now() : Number(query);
    if (
      (query !== undefined && !/^-?\d+$/u.test(query)) ||
      !observedAtSchema.safeParse(at).success
    )
      return failure(context, 400, "invalid_observation_time");
    return projectTopologySurface(
      buildObservationGraph(at, database.readObservations(at)),
    );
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
    .get("/api/topology", (context) => {
      const topology = topologyFor(context);
      return topology instanceof Response ? topology : context.json(topology);
    })
    .get("/api/nodes", (context) => {
      const topology = topologyFor(context);
      return topology instanceof Response
        ? topology
        : context.json({ at: topology.at, nodes: topology.nodes });
    })
    .get("/api/nodes/:nodeId", (context) => {
      const topology = topologyFor(context);
      if (topology instanceof Response) return topology;
      const requestedId = context.req.param("nodeId");
      const nodeId = database?.resolveNodeId(requestedId) ?? requestedId;
      const node = topology.nodes.find((entry) => entry.nodeId === nodeId);
      return node === undefined
        ? failure(context, 404, "node_not_found")
        : context.json(node);
    })
    .post("/api/ingest", async (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const parsed = observationEnvelopeSchema.safeParse(
        await readJson(context.req.raw),
      );
      if (!parsed.success) return failure(context, 400, "invalid_envelope");
      const observation = parsed.data;
      if (context.get("observerId") !== observation.observerId) {
        return failure(context, 403, "observer_mismatch");
      }
      database.appendObservation(observation);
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

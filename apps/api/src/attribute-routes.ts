import {
  decodeAttributeObservationCursor,
  decodeAttributeObservationRef,
  decodeAttributeRevisionCursor,
  decodeAttributeRevisionRef,
  isCollectorErrorAttributeKey,
  type AttributeCoverageGap,
} from "@enoki/core";
import { rawRetentionMs, type CenterDatabase } from "@enoki/db";
import { Hono, type Context } from "hono";

import {
  emptyQuery,
  failure,
  observedTime,
  parsePagedWindow,
  scalarQuery,
  type Env,
} from "./http.ts";
import type { Observability } from "./observability.ts";
import {
  observationFrame,
  resolveNodeAt,
  type ObservationFrame,
} from "./rule-data.ts";
import type { SnapshotCache } from "./snapshot-cache.ts";

function retentionCutoff(now: number): number {
  return now <= Number.MIN_SAFE_INTEGER + rawRetentionMs
    ? Number.MIN_SAFE_INTEGER
    : now - rawRetentionMs;
}

function resolveAttributeNode(
  database: CenterDatabase,
  requestedId: string,
  at: number,
  snapshots?: SnapshotCache,
) {
  let cachedFrame: ObservationFrame | undefined;
  const getFrame = () =>
    (cachedFrame ??= observationFrame(database, at, undefined, snapshots));
  const found = resolveNodeAt(database, requestedId, at, getFrame);
  if (found === undefined) return undefined;
  if (found.kind === "retired") {
    return {
      nodeId: found.nodeId,
      effectiveAt: found.retirement.snapshotAt,
      retirement: found.retirement,
    };
  }
  if (
    /^n[0-9]{8,}$/u.test(found.nodeId) &&
    !database.hasSelfObservationAt(found.nodeId, at) &&
    database.activeNeighborObservedAt(found.nodeId, at) === undefined &&
    !getFrame().nodes.has(found.nodeId)
  ) {
    return undefined;
  }
  return {
    nodeId: found.nodeId,
    effectiveAt: at,
    retirement: undefined,
  };
}

function retirementFields(
  retirement: { retiredAt: number; snapshotAt: number } | undefined,
) {
  return retirement === undefined
    ? {}
    : { retiredAt: retirement.retiredAt, snapshotAt: retirement.snapshotAt };
}

function attributeWindowCoverage(
  fromQuery: string | undefined,
  from: number,
  effectiveAt: number,
  firstObservedAt: number,
) {
  const gaps: AttributeCoverageGap[] = [];
  if (effectiveAt < firstObservedAt) {
    gaps.push({
      from: fromQuery === undefined ? effectiveAt : from,
      to: effectiveAt,
      reason: "before_first_observation",
    });
  } else if (fromQuery !== undefined && from < firstObservedAt) {
    gaps.push({
      from,
      to: firstObservedAt,
      reason: "before_first_observation",
    });
  }
  const status: "available" | "partial" | "insufficient" =
    effectiveAt < firstObservedAt
      ? "insufficient"
      : gaps.length > 0
        ? "partial"
        : "available";
  return { status, gaps };
}

function resolveAttributeKey(
  context: Context<Env>,
  database: CenterDatabase,
  at: number,
  requestedId: string,
  key: string,
  snapshots?: SnapshotCache,
) {
  const found = resolveAttributeNode(database, requestedId, at, snapshots);
  if (found === undefined)
    return { error: failure(context, 404, "node_not_found") } as const;
  const knownBefore =
    found.retirement === undefined
      ? Number.MAX_SAFE_INTEGER
      : found.retirement.snapshotAt;
  const firstObservedAt = database.firstAttributeObservationAt(
    found.nodeId,
    key,
    knownBefore,
  );
  if (firstObservedAt === undefined)
    return { error: failure(context, 404, "attribute_not_found") } as const;
  return { found, key, firstObservedAt } as const;
}

function parseWindowRequest<Cursor>(
  context: Context<Env>,
  now: number,
  query: {
    at?: string | undefined;
    from?: string | undefined;
    limit?: string | undefined;
    cursor?: string | undefined;
  },
  decodeCursor: (cursor: string) => Cursor | undefined,
) {
  const at = query.at === undefined ? now : observedTime(query.at);
  if (at === undefined)
    return {
      error: failure(context, 400, "invalid_observation_time"),
    } as const;
  const window = parsePagedWindow(query.from, query.limit, at);
  if (window === undefined)
    return {
      error: failure(context, 400, "invalid_attribute_window"),
    } as const;
  const cursor =
    query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  if (query.cursor !== undefined && cursor === undefined)
    return { error: failure(context, 400, "invalid_cursor") } as const;
  return { at, fromQuery: query.from, window, cursor } as const;
}

/** Serves node attribute key catalogs, point values, raw observations, and derived revisions inside read snapshots. */
export function attributeRouter(
  database: CenterDatabase | undefined,
  telemetry: Observability,
) {
  const { clock } = telemetry;

  return new Hono<Env>()
    .get("/nodes/:nodeId/attributes", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const now = clock.now();
      const { at: atQuery } = context.req.valid("query");
      const at = atQuery === undefined ? now : observedTime(atQuery);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      return database.withReadSnapshot(() => {
        const found = resolveAttributeNode(
          database,
          context.req.param("nodeId"),
          at,
          telemetry.snapshots,
        );
        if (found === undefined) return failure(context, 404, "node_not_found");
        const keys = database
          .listAttributeKeys(found.nodeId, found.effectiveAt)
          .map((key) => ({
            key,
            isCollectorError: isCollectorErrorAttributeKey(key),
          }));
        return context.json(
          {
            at,
            nodeId: found.nodeId,
            ...retirementFields(found.retirement),
            keys,
          },
          200,
        );
      });
    })
    .get("/nodes/:nodeId/attributes/:key", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const now = clock.now();
      const { at: atQuery } = context.req.valid("query");
      const at = atQuery === undefined ? now : observedTime(atQuery);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      return database.withReadSnapshot(() => {
        const resolved = resolveAttributeKey(
          context,
          database,
          at,
          context.req.param("nodeId"),
          context.req.param("key"),
          telemetry.snapshots,
        );
        if ("error" in resolved) return resolved.error;
        const { found, key, firstObservedAt } = resolved;
        const retirementMeta = retirementFields(found.retirement);
        const current = database.readNodeAttributeRevisionWithRefAt(
          found.nodeId,
          key,
          found.effectiveAt,
        );
        if (current !== undefined) {
          return context.json(
            {
              at,
              nodeId: found.nodeId,
              key,
              ...retirementMeta,
              status: "available" as const,
              revisionRef: current.revisionRef,
              ...current.revision,
            },
            200,
          );
        }
        const retainedFrom = retentionCutoff(now);
        if (found.effectiveAt < retainedFrom) {
          return context.json(
            {
              at,
              nodeId: found.nodeId,
              key,
              ...retirementMeta,
              status: "insufficient" as const,
              reason: "retention_expired" as const,
              firstObservedAt,
              retainedFrom,
              gaps: [
                {
                  from: found.effectiveAt,
                  to: Math.min(firstObservedAt, retainedFrom),
                  reason: "retention" as const,
                },
              ],
            },
            200,
          );
        }
        return context.json(
          {
            at,
            nodeId: found.nodeId,
            key,
            ...retirementMeta,
            status: "insufficient" as const,
            reason: "before_first_observation" as const,
            firstObservedAt,
            gaps: [
              {
                from: found.effectiveAt,
                to: firstObservedAt,
                reason: "before_first_observation" as const,
              },
            ],
          },
          200,
        );
      });
    })
    .get(
      "/nodes/:nodeId/attributes/:key/observations",
      scalarQuery("at", "from", "limit", "cursor"),
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const parsed = parseWindowRequest(
          context,
          clock.now(),
          context.req.valid("query"),
          decodeAttributeObservationCursor,
        );
        if ("error" in parsed) return parsed.error;
        const { at, fromQuery, window, cursor } = parsed;
        return database.withReadSnapshot(() => {
          const resolved = resolveAttributeKey(
            context,
            database,
            at,
            context.req.param("nodeId"),
            context.req.param("key"),
            telemetry.snapshots,
          );
          if ("error" in resolved) return resolved.error;
          const { found, key, firstObservedAt } = resolved;
          const page = database.readAttributeObservations(found.nodeId, key, {
            from: window.from,
            at: found.effectiveAt,
            limit: window.limit,
            cursor,
          });
          const coverage = attributeWindowCoverage(
            fromQuery,
            window.from,
            found.effectiveAt,
            firstObservedAt,
          );
          return context.json(
            {
              at,
              from: window.from,
              nodeId: found.nodeId,
              key,
              ...retirementFields(found.retirement),
              ...coverage,
              observations: page.observations,
              ...(page.nextCursor === undefined
                ? {}
                : { nextCursor: page.nextCursor }),
            },
            200,
          );
        });
      },
    )
    .get(
      "/nodes/:nodeId/attributes/:key/observations/:observationRef",
      emptyQuery,
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const observationRef = context.req.param("observationRef");
        const decoded = decodeAttributeObservationRef(observationRef);
        if (decoded === undefined)
          return failure(context, 400, "invalid_observation_ref");
        const now = clock.now();
        return database.withReadSnapshot(() => {
          const found = resolveAttributeNode(
            database,
            context.req.param("nodeId"),
            now,
            telemetry.snapshots,
          );
          if (found === undefined)
            return failure(context, 404, "node_not_found");
          const key = context.req.param("key");
          const observation = database.readAttributeObservationByRef(
            found.nodeId,
            key,
            decoded,
          );
          if (
            observation === undefined ||
            (found.retirement !== undefined &&
              observation.provenance.observedAt > found.retirement.snapshotAt)
          ) {
            return failure(context, 404, "attribute_observation_not_found");
          }
          return context.json(
            {
              nodeId: found.nodeId,
              key,
              ...observation,
            },
            200,
          );
        });
      },
    )
    .get(
      "/nodes/:nodeId/attributes/:key/revisions",
      scalarQuery("at", "from", "limit", "cursor"),
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const parsed = parseWindowRequest(
          context,
          clock.now(),
          context.req.valid("query"),
          decodeAttributeRevisionCursor,
        );
        if ("error" in parsed) return parsed.error;
        const { at, fromQuery, window, cursor } = parsed;
        return database.withReadSnapshot(() => {
          const resolved = resolveAttributeKey(
            context,
            database,
            at,
            context.req.param("nodeId"),
            context.req.param("key"),
            telemetry.snapshots,
          );
          if ("error" in resolved) return resolved.error;
          const { found, key, firstObservedAt } = resolved;
          const page = database.readAttributeRevisions(found.nodeId, key, {
            from: window.from,
            at: found.effectiveAt,
            limit: window.limit,
            cursor,
          });
          const coverage = attributeWindowCoverage(
            fromQuery,
            window.from,
            found.effectiveAt,
            firstObservedAt,
          );
          return context.json(
            {
              at,
              from: window.from,
              nodeId: found.nodeId,
              key,
              ...retirementFields(found.retirement),
              ...coverage,
              revisions: page.revisions,
              ...(page.nextCursor === undefined
                ? {}
                : { nextCursor: page.nextCursor }),
            },
            200,
          );
        });
      },
    )
    .get(
      "/nodes/:nodeId/attributes/:key/revisions/:revisionRef",
      scalarQuery("at"),
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const revisionRef = context.req.param("revisionRef");
        const decoded = decodeAttributeRevisionRef(revisionRef);
        if (decoded === undefined)
          return failure(context, 400, "invalid_revision_ref");
        const now = clock.now();
        const { at: atQuery } = context.req.valid("query");
        const at = atQuery === undefined ? now : observedTime(atQuery);
        if (at === undefined)
          return failure(context, 400, "invalid_observation_time");
        return database.withReadSnapshot(() => {
          const found = resolveAttributeNode(
            database,
            context.req.param("nodeId"),
            at,
            telemetry.snapshots,
          );
          if (found === undefined)
            return failure(context, 404, "node_not_found");
          const key = context.req.param("key");
          const revision = database.readAttributeRevisionByRef(
            found.nodeId,
            key,
            found.effectiveAt,
            decoded,
          );
          if (revision === undefined)
            return failure(context, 404, "attribute_revision_not_found");
          return context.json(
            {
              at,
              nodeId: found.nodeId,
              key,
              ...retirementFields(found.retirement),
              revisionRef,
              revision,
            },
            200,
          );
        });
      },
    );
}

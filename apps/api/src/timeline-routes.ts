import {
  decodeTimelineCursor,
  decodeTimelineEventRef,
  timelineEventKindSchema,
  type TimelineCoverage,
} from "@enoki/core";
import { rawRetentionMs, type CenterDatabase } from "@enoki/db";
import { Hono } from "hono";

import {
  failure,
  observedTime,
  parsePagedWindow,
  scalarQuery,
  type Env,
} from "./http.ts";
import type { Observability } from "./observability.ts";
import { createQueryContext } from "./rule-data.ts";
import type { SnapshotCache } from "./snapshot-cache.ts";

function retentionCutoff(now: number): number {
  return now <= Number.MIN_SAFE_INTEGER + rawRetentionMs
    ? Number.MIN_SAFE_INTEGER
    : now - rawRetentionMs;
}

function resolveTimelineNodeFilter(
  database: CenterDatabase,
  node: string,
  at: number,
  now: number,
  snapshots?: SnapshotCache,
): { nodeId: string; observerId?: string } {
  if (/^(?:n[0-9]{8,}|gateway:.+|address-.+)$/u.test(node)) {
    return { nodeId: database.resolveNodeId(node) };
  }
  const byObserver = database.nodeIdForObserver(node);
  if (byObserver !== undefined) return { nodeId: byObserver };
  const fromFrame = createQueryContext(
    database,
    at,
    now,
    undefined,
    snapshots,
  ).frame().refs[node];
  if (fromFrame !== undefined) return { nodeId: fromFrame };
  return { nodeId: node, observerId: node };
}

/** Serves filtered, cursor-paginated timeline collections and single-event detail lookups. */
export function timelineRouter(
  database: CenterDatabase | undefined,
  telemetry: Observability,
) {
  const { clock } = telemetry;

  return new Hono<Env>()
    .get(
      "/timeline",
      scalarQuery(
        "at",
        "from",
        "limit",
        "cursor",
        "kind",
        "node",
        "check",
        "alert",
      ),
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const now = clock.now();
        const {
          at: atQuery,
          from: fromQuery,
          limit: limitQuery,
          cursor: cursorQuery,
          kind: kindQuery,
          node: nodeQuery,
          check: checkQuery,
          alert: alertQuery,
        } = context.req.valid("query");
        const at = atQuery === undefined ? now : observedTime(atQuery);
        if (at === undefined)
          return failure(context, 400, "invalid_observation_time");
        const window = parsePagedWindow(fromQuery, limitQuery, at);
        if (window === undefined)
          return failure(context, 400, "invalid_timeline_window");
        const cursor =
          cursorQuery === undefined
            ? undefined
            : decodeTimelineCursor(cursorQuery);
        if (cursorQuery !== undefined && cursor === undefined)
          return failure(context, 400, "invalid_cursor");
        const parsedKind =
          kindQuery === undefined
            ? undefined
            : timelineEventKindSchema.safeParse(kindQuery);
        if (parsedKind !== undefined && !parsedKind.success)
          return failure(context, 400, "invalid_query");
        if (nodeQuery === "" || checkQuery === "" || alertQuery === "")
          return failure(context, 400, "invalid_query");

        return database.withReadSnapshot(() => {
          const resolvedNode =
            nodeQuery === undefined
              ? undefined
              : resolveTimelineNodeFilter(
                  database,
                  nodeQuery,
                  at,
                  now,
                  telemetry.snapshots,
                );
          const page = database.queryTimeline({
            from: window.from,
            at,
            limit: window.limit,
            cursor,
            kind: parsedKind?.data,
            nodeId: resolvedNode?.nodeId,
            observerId: resolvedNode?.observerId,
            checkId: checkQuery,
            alertId: alertQuery,
          });
          const retainedFrom = retentionCutoff(now);
          let coverage: TimelineCoverage | undefined;
          if (at < retainedFrom) {
            coverage = {
              status: page.events.length > 0 ? "partial" : "insufficient",
              retainedFrom,
              gaps: [
                {
                  from: fromQuery === undefined ? at : window.from,
                  to: at,
                  reason: "retention",
                },
              ],
            };
          } else if (fromQuery !== undefined && window.from < retainedFrom) {
            coverage = {
              status: "partial",
              retainedFrom,
              gaps: [
                {
                  from: window.from,
                  to: retainedFrom,
                  reason: "retention",
                },
              ],
            };
          }
          return context.json(
            {
              at,
              events: page.events,
              ...(page.nextCursor === undefined
                ? {}
                : { nextCursor: page.nextCursor }),
              ...(coverage === undefined ? {} : { coverage }),
            },
            200,
          );
        });
      },
    )
    .get("/timeline/:eventRef", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const eventRef = context.req.param("eventRef");
      const decoded = decodeTimelineEventRef(eventRef);
      if (decoded === undefined)
        return failure(context, 400, "invalid_event_ref");
      const now = clock.now();
      const { at: atQuery } = context.req.valid("query");
      const at = atQuery === undefined ? now : observedTime(atQuery);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      return database.withReadSnapshot(() => {
        const event = database.readTimelineEvent(decoded, at);
        if (event === undefined)
          return failure(context, 404, "timeline_event_not_found");
        return context.json({ at, eventRef, event }, 200);
      });
    });
}

import {
  counterWindowStart,
  decodeMetricSampleRef,
  observedAtSchema,
  projectMetricWindowSurface,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { Hono } from "hono";

import {
  emptyQuery,
  failure,
  observedTime,
  scalarQuery,
  type Env,
} from "./http.ts";
import type { Observability } from "./observability.ts";
import {
  observationFrame,
  resolveNodeAt,
  type ObservationFrame,
} from "./rule-data.ts";

function resolveMetricNode(
  database: CenterDatabase,
  requestedId: string,
  at: number,
) {
  let cachedFrame: ObservationFrame | undefined;
  const getFrame = () => (cachedFrame ??= observationFrame(database, at));
  const found = resolveNodeAt(database, requestedId, at, getFrame);
  if (found === undefined) return undefined;
  if (found.kind === "retired") {
    return {
      nodeId: found.nodeId,
      effectiveAt: found.retirement.snapshotAt,
      retirement: found.retirement,
      snapshot: found.snapshot,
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
    snapshot: undefined,
  };
}

function readNodeResetDay(
  database: CenterDatabase,
  found: NonNullable<ReturnType<typeof resolveMetricNode>>,
  attrKey: string,
) {
  return found.snapshot !== undefined
    ? found.snapshot.attributes[attrKey]
    : database.readNodeAttributeAt(found.nodeId, attrKey, found.effectiveAt)
        ?.value;
}

/** Serves metric catalogs, point reads, single-sample lookups, and windows inside read snapshots. */
export function metricRouter(
  database: CenterDatabase | undefined,
  telemetry: Observability,
) {
  const { clock } = telemetry;

  return new Hono<Env>()
    .get("/nodes/:nodeId/metrics", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const now = clock.now();
      const { at: atQuery } = context.req.valid("query");
      const at = atQuery === undefined ? now : observedTime(atQuery);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      return database.withReadSnapshot(() => {
        const found = resolveMetricNode(
          database,
          context.req.param("nodeId"),
          at,
        );
        if (found === undefined) return failure(context, 404, "node_not_found");
        const { nodeId, effectiveAt, retirement } = found;
        const resetDay = readNodeResetDay(database, found, "billing.reset_day");
        const billingAvailable =
          counterWindowStart(
            effectiveAt,
            { monthlyResetDayAttr: "billing.reset_day" },
            resetDay,
          ) !== undefined;
        const descriptors = database.listMetricDescriptors(
          nodeId,
          effectiveAt,
          now,
        );
        const latestByKey = new Map(
          database
            .readLatestMetricsWithProvenance(nodeId, effectiveAt, now)
            .map((entry) => [entry.key, entry]),
        );
        return context.json(
          {
            at,
            nodeId,
            ...(retirement === undefined
              ? {}
              : {
                  retiredAt: retirement.retiredAt,
                  snapshotAt: retirement.snapshotAt,
                }),
            billingAvailable,
            metrics: descriptors.map((descriptor) => {
              const latest = latestByKey.get(descriptor.key);
              return latest === undefined
                ? descriptor
                : {
                    ...descriptor,
                    latest: {
                      value: latest.value,
                      observedAt: latest.observedAt,
                      provenance: latest.provenance,
                    },
                  };
            }),
          },
          200,
        );
      });
    })
    .get("/nodes/:nodeId/metrics/:key/value", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const now = clock.now();
      const { at: atQuery } = context.req.valid("query");
      const at = atQuery === undefined ? now : observedTime(atQuery);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      return database.withReadSnapshot(() => {
        const found = resolveMetricNode(
          database,
          context.req.param("nodeId"),
          at,
        );
        if (found === undefined) return failure(context, 404, "node_not_found");
        const { nodeId, effectiveAt, retirement } = found;
        const knownBefore =
          retirement === undefined
            ? Number.MAX_SAFE_INTEGER
            : retirement.snapshotAt;
        const reading = database.readMetricPoint(
          nodeId,
          context.req.param("key"),
          effectiveAt,
          now,
          knownBefore,
        );
        if (reading === undefined)
          return failure(context, 404, "metric_not_found");
        return context.json(
          {
            at,
            nodeId,
            ...(retirement === undefined
              ? {}
              : {
                  retiredAt: retirement.retiredAt,
                  snapshotAt: retirement.snapshotAt,
                }),
            ...reading,
          },
          200,
        );
      });
    })
    .get(
      "/nodes/:nodeId/metrics/:key/samples/:sampleRef",
      emptyQuery,
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const sampleRef = context.req.param("sampleRef");
        if (decodeMetricSampleRef(sampleRef) === undefined)
          return failure(context, 400, "invalid_sample_ref");
        const now = clock.now();
        return database.withReadSnapshot(() => {
          const found = resolveMetricNode(
            database,
            context.req.param("nodeId"),
            now,
          );
          if (found === undefined)
            return failure(context, 404, "node_not_found");
          const sample = database.readMetricSample(
            found.nodeId,
            context.req.param("key"),
            sampleRef,
            now,
          );
          if (sample === undefined)
            return failure(context, 404, "metric_sample_not_found");
          return context.json(sample, 200);
        });
      },
    )
    .get(
      "/nodes/:nodeId/metrics/:key",
      scalarQuery(
        "at",
        "from",
        "windowSeconds",
        "monthlyResetDayAttr",
        "window",
        "view",
      ),
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const now = clock.now();
        const {
          at: atQuery,
          from: fromQuery,
          windowSeconds,
          monthlyResetDayAttr: requestedResetDay,
          window,
          view,
        } = context.req.valid("query");
        const at = atQuery === undefined ? now : observedTime(atQuery);
        if (at === undefined)
          return failure(context, 400, "invalid_observation_time");
        if (view !== undefined && view !== "chart")
          return failure(context, 400, "invalid_query");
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
        return database.withReadSnapshot(() => {
          const found = resolveMetricNode(
            database,
            context.req.param("nodeId"),
            at,
          );
          if (found === undefined)
            return failure(context, 404, "node_not_found");
          const { nodeId, effectiveAt } = found;
          const from =
            fromQuery !== undefined
              ? observedTime(fromQuery)
              : monthlyResetDayAttr !== undefined
                ? counterWindowStart(
                    effectiveAt,
                    { monthlyResetDayAttr },
                    readNodeResetDay(database, found, monthlyResetDayAttr),
                  )
                : counterWindowStart(effectiveAt, {
                    windowSeconds:
                      windowSeconds === undefined
                        ? 86_400
                        : Number(windowSeconds),
                  });
          if (
            from === undefined ||
            from > effectiveAt ||
            !observedAtSchema.safeParse(from).success
          )
            return failure(context, 400, "invalid_metric_window");
          const result = database.readMetricWindow(
            nodeId,
            context.req.param("key"),
            {
              from,
              at: effectiveAt,
              now,
            },
          );
          if (result === undefined)
            return failure(context, 404, "metric_not_found");
          if (view !== "chart") return context.json(result, 200);
          return context.json(
            projectMetricWindowSurface(nodeId, result, effectiveAt),
            200,
          );
        });
      },
    );
}

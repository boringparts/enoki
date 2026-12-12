import {
  decodeProbeEvaluationCursor,
  decodeProbeEvaluationId,
  rulePathSchema,
} from "@enoki/core";
import {
  isValidTimeZone,
  probeRawRetainedFrom,
  type CenterDatabase,
} from "@enoki/db";
import { Hono } from "hono";

import {
  emptyQuery,
  failure,
  observedTime,
  parseInclude,
  scalarQuery,
  type Env,
} from "./http.ts";
import type { Observability } from "./observability.ts";
import type { ProbeService } from "./probe-service.ts";
import { createQueryContext } from "./rule-data.ts";

function probePath(probeId: string): string | undefined {
  const path = `probes/${probeId}.ts`;
  return rulePathSchema.safeParse(path).success ? path : undefined;
}

/** Read-only endpoints for probe catalogs, definitions, revisions, evaluations, availability, and verdicts. */
export function probeRouter(
  database: CenterDatabase | undefined,
  probes: ProbeService | undefined,
  telemetry: Observability,
) {
  const { clock } = telemetry;
  return new Hono<Env>()
    .get("/probes", scalarQuery("at", "node"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const { at: time, node } = context.req.valid("query");
      const now = clock.now();
      const at = time === undefined ? now : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const catalog = database.withReadSnapshot(() =>
        createQueryContext(
          database,
          at,
          now,
          undefined,
          telemetry.snapshots,
        ).readProbeCatalog(node),
      );
      return context.json({ at, probes: catalog }, 200);
    })
    .get("/probes/:probeId", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const probeId = context.req.param("probeId");
      const path = probePath(probeId);
      const { at: time } = context.req.valid("query");
      const now = clock.now();
      const at = time === undefined ? now : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      if (path === undefined) return failure(context, 404, "probe_not_found");
      const response = database.withReadSnapshot(() => {
        const revisions = database
          .readRuleHistory(path, at, "probe")
          .map(({ revisionId, activatedAt, endedAt, source }) => ({
            revisionId,
            activatedAt,
            ...(endedAt === undefined ? {} : { endedAt }),
            source,
          }));
        if (revisions.length === 0) return undefined;
        const rule = database.readRuleAt(path, at, "probe");
        if (rule !== undefined) {
          const query = createQueryContext(
            database,
            at,
            now,
            undefined,
            telemetry.snapshots,
          );
          const sourceId = query.resolveEndpoint(rule.binding.sourceId);
          const { nodeId: targetId } = query.targetOf(rule);
          const { header } = rule.binding;
          return {
            at,
            probeId,
            status: "active" as const,
            revisionId: rule.revisionId,
            activatedAt: rule.activatedAt,
            ...(rule.endedAt === undefined ? {} : { endedAt: rule.endedAt }),
            name: header.name,
            sourceId,
            ...(targetId === undefined ? {} : { targetId }),
            ...(header.target === undefined ? {} : { target: header.target }),
            ttlSeconds: header.ttlSeconds,
            revisions,
          };
        }
        const lifespan = database.readRuleLifespan(path, at);
        if (lifespan === undefined) return undefined;
        return {
          at,
          probeId,
          status: "inactive" as const,
          firstActivatedAt: lifespan.firstActivatedAt,
          ...(lifespan.latestEndedAt === undefined
            ? {}
            : { latestEndedAt: lifespan.latestEndedAt }),
          revisions,
        };
      });
      return response === undefined
        ? failure(context, 404, "probe_not_found")
        : context.json(response, 200);
    })
    .get("/probes/:probeId/definition", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const probeId = context.req.param("probeId");
      const path = probePath(probeId);
      const { at: time } = context.req.valid("query");
      const now = clock.now();
      const at = time === undefined ? now : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      if (path === undefined) return failure(context, 404, "probe_not_found");
      const response = database.withReadSnapshot(() => {
        const revisions = database
          .readRuleHistory(path, at, "probe")
          .map(({ revisionId, activatedAt, endedAt, source }) => ({
            revisionId,
            activatedAt,
            ...(endedAt === undefined ? {} : { endedAt }),
            source,
          }));
        const rule = database.readRuleAt(path, at, "probe");
        if (rule !== undefined) {
          const query = createQueryContext(
            database,
            at,
            now,
            undefined,
            telemetry.snapshots,
          );
          const sourceId = query.resolveEndpoint(rule.binding.sourceId);
          const { nodeId: targetId } = query.targetOf(rule);
          return {
            at,
            probeId,
            status: "active" as const,
            revisionId: rule.revisionId,
            activatedAt: rule.activatedAt,
            ...(rule.endedAt === undefined ? {} : { endedAt: rule.endedAt }),
            header: rule.binding.header,
            sourceId,
            ...(targetId === undefined ? {} : { targetId }),
            source: rule.source,
            revisions,
          };
        }
        const lifespan = database.readRuleLifespan(path, at);
        if (lifespan === undefined) return undefined;
        return {
          at,
          probeId,
          status: "inactive" as const,
          firstActivatedAt: lifespan.firstActivatedAt,
          ...(lifespan.latestEndedAt === undefined
            ? {}
            : { latestEndedAt: lifespan.latestEndedAt }),
          revisions,
        };
      });
      return response === undefined
        ? failure(context, 404, "probe_not_found")
        : context.json(response, 200);
    })
    .get("/probes/:probeId/revisions/:revisionId", emptyQuery, (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const probeId = context.req.param("probeId");
      const revisionParam = context.req.param("revisionId");
      const revisionId = /^[1-9]\d*$/u.test(revisionParam)
        ? Number(revisionParam)
        : undefined;
      if (revisionId === undefined || !Number.isSafeInteger(revisionId))
        return failure(context, 400, "invalid_revision_id");
      const path = probePath(probeId);
      if (path === undefined)
        return failure(context, 404, "probe_revision_not_found");
      const response = database.withReadSnapshot(() => {
        const rule = database.readRuleRevision(revisionId, "probe");
        if (rule === undefined || rule.path !== path) return undefined;
        const previous = database
          .readRuleHistory(path, rule.activatedAt, "probe")
          .find((entry) => entry.revisionId < rule.revisionId);
        return {
          probeId,
          revisionId: rule.revisionId,
          activatedAt: rule.activatedAt,
          ...(rule.endedAt === undefined ? {} : { endedAt: rule.endedAt }),
          header: rule.binding.header,
          source: rule.source,
          ...(previous === undefined
            ? {}
            : {
                previousRevisionId: previous.revisionId,
                previousSource: previous.source,
              }),
        };
      });
      return response === undefined
        ? failure(context, 404, "probe_revision_not_found")
        : context.json(response, 200);
    })
    .get(
      "/probes/:probeId/result",
      scalarQuery("at", "include", "tz"),
      (context) => {
        if (database === undefined || probes === undefined)
          return failure(context, 503, "database_unavailable");
        const probeId = context.req.param("probeId");
        const path = probePath(probeId);
        const {
          at: time,
          include: includeRaw,
          tz,
        } = context.req.valid("query");
        const now = clock.now();
        const at = time === undefined ? now : observedTime(time);
        if (at === undefined)
          return failure(context, 400, "invalid_observation_time");
        const include = parseInclude(includeRaw, [
          "recent",
          "availability",
        ] as const);
        if (include === undefined)
          return failure(context, 400, "invalid_query");
        if (tz !== undefined && !isValidTimeZone(tz))
          return failure(context, 400, "invalid_time_zone");
        if (path === undefined) return failure(context, 404, "probe_not_found");
        const result = database.withReadSnapshot(() =>
          probes.readProbe(probeId, at, now, {
            includeRecent: include.has("recent"),
            includeAvailability: include.has("availability"),
            ...(tz === undefined ? {} : { timeZone: tz }),
          }),
        );
        return result === undefined
          ? failure(context, 404, "probe_not_found")
          : context.json(result, 200);
      },
    )
    .get(
      "/probes/:probeId/evaluations",
      scalarQuery("at", "from", "limit", "cursor"),
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const probeId = context.req.param("probeId");
        const path = probePath(probeId);
        const {
          at: time,
          from: fromQuery,
          limit: limitQuery,
          cursor: cursorQuery,
        } = context.req.valid("query");
        const now = clock.now();
        const at = time === undefined ? now : observedTime(time);
        if (at === undefined)
          return failure(context, 400, "invalid_observation_time");
        const explicitFrom =
          fromQuery === undefined ? undefined : observedTime(fromQuery);
        const parsedLimit =
          limitQuery === undefined
            ? 100
            : /^[1-9]\d*$/u.test(limitQuery)
              ? Number(limitQuery)
              : undefined;
        if (
          (fromQuery !== undefined &&
            (explicitFrom === undefined || explicitFrom > at)) ||
          parsedLimit === undefined ||
          !Number.isSafeInteger(parsedLimit) ||
          parsedLimit < 1 ||
          parsedLimit > 1000
        ) {
          return failure(context, 400, "invalid_evaluation_window");
        }
        const cursor =
          cursorQuery === undefined
            ? undefined
            : decodeProbeEvaluationCursor(cursorQuery);
        if (cursorQuery !== undefined && cursor === undefined) {
          return failure(context, 400, "invalid_cursor");
        }
        if (path === undefined) return failure(context, 404, "probe_not_found");
        const response = database.withReadSnapshot(() => {
          const lifespan = database.readRuleLifespan(path, at);
          if (lifespan === undefined) return undefined;
          const retainedFrom = probeRawRetainedFrom(now);
          const from =
            explicitFrom ??
            (at < retainedFrom
              ? Math.min(at, lifespan.firstActivatedAt)
              : Math.min(
                  at,
                  Math.max(lifespan.firstActivatedAt, retainedFrom),
                ));
          return database.readProbeEvaluations(path, {
            from,
            at,
            now,
            limit: parsedLimit,
            ...(cursor === undefined ? {} : { cursor }),
          });
        });
        return response === undefined
          ? failure(context, 404, "probe_not_found")
          : context.json(response, 200);
      },
    )
    .get(
      "/probes/:probeId/evaluations/:evaluationId",
      emptyQuery,
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const probeId = context.req.param("probeId");
        const evaluationId = context.req.param("evaluationId");
        if (decodeProbeEvaluationId(evaluationId) === undefined) {
          return failure(context, 400, "invalid_evaluation_id");
        }
        const path = probePath(probeId);
        if (path === undefined) return failure(context, 404, "probe_not_found");
        const now = clock.now();
        const found = database.withReadSnapshot(() => {
          if (database.readRuleLifespan(path, now) === undefined) {
            return { status: "missing_probe" as const };
          }
          const evaluation = database.readProbeEvaluation(
            path,
            evaluationId,
            now,
          );
          if (evaluation === undefined) {
            return { status: "missing_evaluation" as const };
          }
          return { status: "ok" as const, evaluation };
        });
        if (found.status === "missing_probe") {
          return failure(context, 404, "probe_not_found");
        }
        if (found.status === "missing_evaluation") {
          return failure(context, 404, "probe_evaluation_not_found");
        }
        return context.json(found.evaluation, 200);
      },
    )
    .get(
      "/probes/:probeId/availability",
      scalarQuery("at", "tz"),
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const probeId = context.req.param("probeId");
        const path = probePath(probeId);
        const { at: time, tz } = context.req.valid("query");
        const now = clock.now();
        const at = time === undefined ? now : observedTime(time);
        if (at === undefined)
          return failure(context, 400, "invalid_observation_time");
        if (tz !== undefined && !isValidTimeZone(tz))
          return failure(context, 400, "invalid_time_zone");
        if (path === undefined) return failure(context, 404, "probe_not_found");
        const availability = database.withReadSnapshot(() => {
          if (database.readRuleLifespan(path, at) === undefined)
            return undefined;
          return {
            at,
            probeId,
            ...database.readProbeAvailability(path, at, now, tz),
          };
        });
        return availability === undefined
          ? failure(context, 404, "probe_not_found")
          : context.json(availability, 200);
      },
    )
    .get(
      "/probe-results",
      scalarQuery("at", "node", "include", "nodeScope", "tz"),
      (context) => {
        if (database === undefined || probes === undefined)
          return failure(context, 503, "database_unavailable");
        const {
          at: time,
          node,
          include: includeRaw,
          nodeScope,
          tz,
        } = context.req.valid("query");
        const now = clock.now();
        const at = time === undefined ? now : observedTime(time);
        if (at === undefined)
          return failure(context, 400, "invalid_observation_time");
        const include = parseInclude(includeRaw, [
          "recent",
          "availability",
        ] as const);
        if (
          include === undefined ||
          (nodeScope !== undefined &&
            (node === undefined || nodeScope !== "endpoints"))
        ) {
          return failure(context, 400, "invalid_query");
        }
        if (tz !== undefined && !isValidTimeZone(tz))
          return failure(context, 400, "invalid_time_zone");
        const result = database.withReadSnapshot(() =>
          probes.readProbeResults(at, now, {
            ...(node === undefined ? {} : { node }),
            ...(nodeScope === undefined ? {} : { nodeScope }),
            includeRecent: include.has("recent"),
            includeAvailability: include.has("availability"),
            ...(tz === undefined ? {} : { timeZone: tz }),
          }),
        );
        return context.json(result, 200);
      },
    );
}

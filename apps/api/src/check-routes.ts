import {
  decodeCheckEvaluationCursor,
  decodeCheckEvaluationId,
  rulePathSchema,
} from "@enoki/core";
import { checkRawRetainedFrom, type CenterDatabase } from "@enoki/db";
import { Hono } from "hono";

import type { CheckService } from "./check-service.ts";
import {
  emptyQuery,
  failure,
  observedTime,
  parseInclude,
  scalarQuery,
  type Env,
} from "./http.ts";
import type { Observability } from "./observability.ts";
import { createQueryContext } from "./rule-data.ts";

function checkPath(checkId: string): string | undefined {
  const path = `checks/${checkId}.ts`;
  return rulePathSchema.safeParse(path).success ? path : undefined;
}

/** Read-only endpoints for check catalogs, definitions, revisions, and single-check verdicts. */
export function checkRouter(
  database: CenterDatabase | undefined,
  checks: CheckService | undefined,
  telemetry: Observability,
) {
  const { clock } = telemetry;
  return new Hono<Env>()
    .get("/checks", scalarQuery("at", "node"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const { at: time, node } = context.req.valid("query");
      const now = clock.now();
      const at = time === undefined ? now : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const checks = database.withReadSnapshot(() =>
        createQueryContext(
          database,
          at,
          now,
          undefined,
          telemetry.snapshots,
        ).readCheckCatalog(node),
      );
      return context.json({ at, checks }, 200);
    })
    .get("/checks/:checkId", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const checkId = context.req.param("checkId");
      const path = checkPath(checkId);
      const { at: time } = context.req.valid("query");
      const at = time === undefined ? clock.now() : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      if (path === undefined) return failure(context, 404, "check_not_found");
      const revisions = database
        .readRuleHistory(path, at, "check")
        .map(({ revisionId, activatedAt, endedAt, source }) => ({
          revisionId,
          activatedAt,
          ...(endedAt === undefined ? {} : { endedAt }),
          source,
        }));
      return revisions.length === 0
        ? failure(context, 404, "check_not_found")
        : context.json({ checkId, revisions }, 200);
    })
    .get("/checks/:checkId/definition", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const checkId = context.req.param("checkId");
      const path = checkPath(checkId);
      const { at: time } = context.req.valid("query");
      const at = time === undefined ? clock.now() : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      if (path === undefined) return failure(context, 404, "check_not_found");
      const response = database.withReadSnapshot(() => {
        const rule = database.readRuleAt(path, at, "check");
        if (rule !== undefined) {
          const sourceId = database.resolveNodeId(rule.binding.sourceId);
          const targetId =
            rule.binding.targetId === undefined
              ? undefined
              : database.resolveNodeId(rule.binding.targetId);
          return {
            at,
            checkId,
            status: "active" as const,
            revisionId: rule.revisionId,
            activatedAt: rule.activatedAt,
            ...(rule.endedAt === undefined ? {} : { endedAt: rule.endedAt }),
            header: rule.binding.header,
            sourceId,
            ...(targetId === undefined ? {} : { targetId }),
            source: rule.source,
          };
        }
        const lifespan = database.readRuleLifespan(path, at);
        if (lifespan === undefined) return undefined;
        return {
          at,
          checkId,
          status: "inactive" as const,
          firstActivatedAt: lifespan.firstActivatedAt,
          ...(lifespan.latestEndedAt === undefined
            ? {}
            : { latestEndedAt: lifespan.latestEndedAt }),
        };
      });
      return response === undefined
        ? failure(context, 404, "check_not_found")
        : context.json(response, 200);
    })
    .get("/checks/:checkId/revisions/:revisionId", emptyQuery, (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const checkId = context.req.param("checkId");
      const revisionParam = context.req.param("revisionId");
      const revisionId = /^[1-9]\d*$/u.test(revisionParam)
        ? Number(revisionParam)
        : undefined;
      if (revisionId === undefined || !Number.isSafeInteger(revisionId))
        return failure(context, 400, "invalid_revision_id");
      const path = checkPath(checkId);
      if (path === undefined)
        return failure(context, 404, "check_revision_not_found");
      const rule = database.readRuleRevision(revisionId, "check");
      if (rule === undefined || rule.path !== path)
        return failure(context, 404, "check_revision_not_found");
      return context.json(
        {
          checkId,
          revisionId: rule.revisionId,
          activatedAt: rule.activatedAt,
          ...(rule.endedAt === undefined ? {} : { endedAt: rule.endedAt }),
          header: rule.binding.header,
          source: rule.source,
        },
        200,
      );
    })
    .get("/checks/:checkId/result", scalarQuery("at"), (context) => {
      if (database === undefined || checks === undefined)
        return failure(context, 503, "database_unavailable");
      const checkId = context.req.param("checkId");
      const path = checkPath(checkId);
      const { at: time } = context.req.valid("query");
      const now = clock.now();
      const at = time === undefined ? now : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      if (path === undefined) return failure(context, 404, "check_not_found");
      const result = database.withReadSnapshot(() =>
        checks.readCheck(checkId, at, now),
      );
      return result === undefined
        ? failure(context, 404, "check_not_found")
        : context.json(result, 200);
    })
    .get(
      "/checks/:checkId/evaluations",
      scalarQuery("at", "from", "limit", "cursor"),
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const checkId = context.req.param("checkId");
        const path = checkPath(checkId);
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
            : decodeCheckEvaluationCursor(cursorQuery);
        if (cursorQuery !== undefined && cursor === undefined) {
          return failure(context, 400, "invalid_cursor");
        }
        if (path === undefined) return failure(context, 404, "check_not_found");
        const response = database.withReadSnapshot(() => {
          const lifespan = database.readRuleLifespan(path, at);
          if (lifespan === undefined) return undefined;
          const retainedFrom = checkRawRetainedFrom(now);
          const from =
            explicitFrom ??
            (at < retainedFrom
              ? Math.min(at, lifespan.firstActivatedAt)
              : Math.min(
                  at,
                  Math.max(lifespan.firstActivatedAt, retainedFrom),
                ));
          return database.readCheckEvaluations(path, {
            from,
            at,
            now,
            limit: parsedLimit,
            ...(cursor === undefined ? {} : { cursor }),
          });
        });
        return response === undefined
          ? failure(context, 404, "check_not_found")
          : context.json(response, 200);
      },
    )
    .get(
      "/checks/:checkId/evaluations/:evaluationId",
      emptyQuery,
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const checkId = context.req.param("checkId");
        const evaluationId = context.req.param("evaluationId");
        if (decodeCheckEvaluationId(evaluationId) === undefined) {
          return failure(context, 400, "invalid_evaluation_id");
        }
        const path = checkPath(checkId);
        if (path === undefined) return failure(context, 404, "check_not_found");
        const now = clock.now();
        const found = database.withReadSnapshot(() => {
          if (database.readRuleLifespan(path, now) === undefined) {
            return { status: "missing_check" as const };
          }
          const evaluation = database.readCheckEvaluation(
            path,
            evaluationId,
            now,
          );
          if (evaluation === undefined) {
            return { status: "missing_evaluation" as const };
          }
          return { status: "ok" as const, evaluation };
        });
        if (found.status === "missing_check") {
          return failure(context, 404, "check_not_found");
        }
        if (found.status === "missing_evaluation") {
          return failure(context, 404, "check_evaluation_not_found");
        }
        return context.json(found.evaluation, 200);
      },
    )
    .get("/checks/:checkId/availability", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const checkId = context.req.param("checkId");
      const path = checkPath(checkId);
      const { at: time } = context.req.valid("query");
      const now = clock.now();
      const at = time === undefined ? now : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      if (path === undefined) return failure(context, 404, "check_not_found");
      const availability = database.withReadSnapshot(() => {
        if (database.readRuleLifespan(path, at) === undefined) return undefined;
        return {
          at,
          checkId,
          ...database.readCheckAvailability(path, at, now),
        };
      });
      return availability === undefined
        ? failure(context, 404, "check_not_found")
        : context.json(availability, 200);
    })
    .get("/check-results", scalarQuery("at", "node", "include"), (context) => {
      if (database === undefined || checks === undefined)
        return failure(context, 503, "database_unavailable");
      const {
        at: time,
        node,
        include: includeRaw,
      } = context.req.valid("query");
      const now = clock.now();
      const at = time === undefined ? now : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const include = parseInclude(includeRaw, [
        "recent",
        "availability",
      ] as const);
      if (include === undefined) return failure(context, 400, "invalid_query");
      const result = database.withReadSnapshot(() =>
        checks.readCheckResults(at, now, {
          ...(node === undefined ? {} : { node }),
          includeRecent: include.has("recent"),
          includeAvailability: include.has("availability"),
        }),
      );
      return context.json(result, 200);
    });
}

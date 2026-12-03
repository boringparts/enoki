import { rulePathSchema } from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { Hono } from "hono";

import type { CheckService } from "./check-service.ts";
import {
  emptyQuery,
  failure,
  observedTime,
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
        createQueryContext(database, at, now).readCheckCatalog(node),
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
        .readRuleHistory(path, at)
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
        const rule = database.readRuleAt(path, at);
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
      const rule = database.readRuleRevision(revisionId);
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
      database.maintainMetrics(now);
      const result = database.withReadSnapshot(() =>
        checks.readCheck(checkId, at, now),
      );
      return result === undefined
        ? failure(context, 404, "check_not_found")
        : context.json(result, 200);
    });
}

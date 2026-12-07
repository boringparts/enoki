import {
  alertKeyFromId,
  alertSeveritySchema,
  BUILTIN_ALERTS_BY_ID,
  rulePathSchema,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { Hono } from "hono";

import type { AlertService } from "./alert-service.ts";
import {
  emptyQuery,
  failure,
  observedTime,
  scalarQuery,
  type Env,
} from "./http.ts";
import type { Observability } from "./observability.ts";

function resolveCustomAlertPath(alertId: string): string | undefined {
  if (BUILTIN_ALERTS_BY_ID.has(alertId)) return undefined;
  const path = alertKeyFromId(alertId);
  return rulePathSchema.safeParse(path).success ? path : undefined;
}

/** Read-only endpoints for active alerts, builtin/custom rule definitions, and revisions. */
export function alertRouter(
  database: CenterDatabase | undefined,
  alerts: AlertService | undefined,
  telemetry: Observability,
) {
  const { clock } = telemetry;
  return new Hono<Env>()
    .get("/alerts", scalarQuery("at", "severity", "node"), (context) => {
      if (database === undefined || alerts === undefined) {
        return failure(context, 503, "database_unavailable");
      }
      const {
        at: time,
        severity: rawSeverity,
        node: nodeQuery,
      } = context.req.valid("query");
      const now = clock.now();
      const at = time === undefined ? now : observedTime(time);
      if (at === undefined) {
        return failure(context, 400, "invalid_observation_time");
      }
      const severity =
        rawSeverity === undefined
          ? undefined
          : alertSeveritySchema.safeParse(rawSeverity);
      if (severity !== undefined && !severity.success) {
        return failure(context, 400, "invalid_query");
      }
      if (nodeQuery === "") {
        return failure(context, 400, "invalid_query");
      }
      const activeAlerts = database.withReadSnapshot(() =>
        alerts.readActiveAlertsAt(at, now, {
          ...(severity === undefined ? {} : { severity: severity.data }),
          ...(nodeQuery === undefined ? {} : { nodeId: nodeQuery }),
        }),
      );
      return context.json({ at, alerts: activeAlerts }, 200);
    })
    .get("/alerts/:alertId/definition", scalarQuery("at"), (context) => {
      if (database === undefined) {
        return failure(context, 503, "database_unavailable");
      }
      const alertId = context.req.param("alertId");
      const { at: time } = context.req.valid("query");
      const now = clock.now();
      const at = time === undefined ? now : observedTime(time);
      if (at === undefined) {
        return failure(context, 400, "invalid_observation_time");
      }

      const builtin = BUILTIN_ALERTS_BY_ID.get(alertId);
      if (builtin !== undefined) {
        return context.json(
          {
            at,
            alertKey: builtin.alertKey,
            alertId: builtin.alertId,
            kind: "builtin" as const,
            status: "builtin" as const,
            scope: builtin.scope,
            title: builtin.title,
            description: builtin.description,
          },
          200,
        );
      }

      const path = resolveCustomAlertPath(alertId);
      if (path === undefined) return failure(context, 404, "alert_not_found");

      const response = database.withReadSnapshot(() => {
        const revisions = database
          .readRuleHistory(path, at, "alert")
          .map(({ revisionId, activatedAt, endedAt, source }) => ({
            revisionId,
            activatedAt,
            ...(endedAt === undefined ? {} : { endedAt }),
            source,
          }));
        const rule = database.readRuleAt(path, at, "alert");
        if (rule !== undefined) {
          const subjectNodeId =
            rule.binding.subjectNodeId === undefined
              ? undefined
              : database.resolveNodeId(rule.binding.subjectNodeId);
          return {
            at,
            alertKey: path,
            alertId,
            kind: "custom" as const,
            status: "active" as const,
            revisionId: rule.revisionId,
            activatedAt: rule.activatedAt,
            ...(rule.endedAt === undefined ? {} : { endedAt: rule.endedAt }),
            header: rule.binding.header,
            ...(subjectNodeId === undefined ? {} : { subjectNodeId }),
            source: rule.source,
            revisions,
          };
        }
        const lifespan = database.readRuleLifespan(path, at);
        if (lifespan === undefined) return undefined;
        return {
          at,
          alertKey: path,
          alertId,
          kind: "custom" as const,
          status: "inactive" as const,
          firstActivatedAt: lifespan.firstActivatedAt,
          ...(lifespan.latestEndedAt === undefined
            ? {}
            : { latestEndedAt: lifespan.latestEndedAt }),
          revisions,
        };
      });
      return response === undefined
        ? failure(context, 404, "alert_not_found")
        : context.json(response, 200);
    })
    .get("/alerts/:alertId/revisions/:revisionId", emptyQuery, (context) => {
      if (database === undefined) {
        return failure(context, 503, "database_unavailable");
      }
      const alertId = context.req.param("alertId");
      const revisionParam = context.req.param("revisionId");
      const revisionId = /^[1-9]\d*$/u.test(revisionParam)
        ? Number(revisionParam)
        : undefined;
      if (revisionId === undefined || !Number.isSafeInteger(revisionId)) {
        return failure(context, 400, "invalid_revision_id");
      }
      const path = resolveCustomAlertPath(alertId);
      if (path === undefined) {
        return failure(context, 404, "alert_revision_not_found");
      }
      const response = database.withReadSnapshot(() => {
        const rule = database.readRuleRevision(revisionId, "alert");
        if (rule === undefined || rule.path !== path) return undefined;
        const previous = database
          .readRuleHistory(path, rule.activatedAt, "alert")
          .find((entry) => entry.revisionId < rule.revisionId);
        return {
          alertKey: path,
          alertId,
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
        ? failure(context, 404, "alert_revision_not_found")
        : context.json(response, 200);
    });
}

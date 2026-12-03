import {
  decodeCaseEntryCursor,
  decodeCaseEntryId,
  projectCaseSurface,
  type CaseEntry,
  type CaseIndex,
  type CaseResolution,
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
import {
  resolveCaseNodeTitle,
  resolveKnownKnowledgeNode,
} from "./knowledge.ts";
import type { Observability } from "./observability.ts";

function parseCaseInclude(
  raw: string | undefined,
): { ok: true; entries: boolean; resolution: boolean } | { ok: false } {
  if (raw === undefined) return { ok: true, entries: false, resolution: false };
  const parts = raw.split(",");
  if (
    parts.some((part) => part !== "entries" && part !== "resolution") ||
    new Set(parts).size !== parts.length
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    entries: parts.includes("entries"),
    resolution: parts.includes("resolution"),
  };
}

/** Read-only endpoints for case indexes, individual cases/entries, and current node guardrails. */
export function caseRouter(
  database: CenterDatabase | undefined,
  telemetry: Observability,
) {
  const { clock } = telemetry;
  return new Hono<Env>()
    .get("/cases", scalarQuery("at", "node", "include"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const {
        at: time,
        node,
        include: rawInclude,
      } = context.req.valid("query");
      const at = time === undefined ? clock.now() : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const include = parseCaseInclude(rawInclude);
      if (!include.ok) return failure(context, 400, "invalid_query");

      return database.withReadSnapshot(() => {
        const nodeId =
          node === undefined ? undefined : database.resolveNodeId(node);
        const cases: (CaseIndex & {
          entries?: CaseEntry[];
          resolution?: CaseResolution;
        })[] = database.readCasesAt(at, {
          ...(nodeId === undefined ? {} : { nodeId }),
          includeEntries: include.entries,
          includeResolution: include.resolution,
        });
        const titles = new Map<string, string>();
        for (const id of new Set(cases.flatMap((file) => file.nodeIds))) {
          titles.set(id, resolveCaseNodeTitle(database, id, at));
        }
        return context.json(projectCaseSurface(cases, titles), 200);
      });
    })
    .get("/cases/:caseId", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const { at: time } = context.req.valid("query");
      const at = time === undefined ? undefined : observedTime(time);
      if (time !== undefined && at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const file = database.withReadSnapshot(() =>
        database.readCase(context.req.param("caseId"), at),
      );
      return file === undefined
        ? failure(context, 404, "case_not_found")
        : context.json(file, 200);
    })
    .get(
      "/cases/:caseId/entries",
      scalarQuery("at", "from", "limit", "cursor"),
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const {
          at: time,
          from: fromQuery,
          limit: limitQuery,
          cursor: cursorQuery,
        } = context.req.valid("query");
        const at = time === undefined ? clock.now() : observedTime(time);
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
          return failure(context, 400, "invalid_case_window");
        }
        const cursor =
          cursorQuery === undefined
            ? undefined
            : decodeCaseEntryCursor(cursorQuery);
        if (cursorQuery !== undefined && cursor === undefined) {
          return failure(context, 400, "invalid_cursor");
        }
        const page = database.withReadSnapshot(() =>
          database.readCaseEntries(context.req.param("caseId"), {
            ...(explicitFrom === undefined ? {} : { from: explicitFrom }),
            at,
            limit: parsedLimit,
            ...(cursor === undefined ? {} : { cursor }),
          }),
        );
        return page === undefined
          ? failure(context, 404, "case_not_found")
          : context.json(page, 200);
      },
    )
    .get("/cases/:caseId/entries/:entryId", emptyQuery, (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const entryId = context.req.param("entryId");
      if (decodeCaseEntryId(entryId) === undefined)
        return failure(context, 400, "invalid_entry_id");
      const caseId = context.req.param("caseId");
      const found = database.withReadSnapshot(() => {
        if (database.readCaseMeta(caseId) === undefined)
          return { status: "missing_case" as const };
        const entry = database.readCaseEntry(caseId, entryId);
        return entry === undefined
          ? { status: "missing_entry" as const }
          : { status: "ok" as const, entry };
      });
      if (found.status === "missing_case")
        return failure(context, 404, "case_not_found");
      if (found.status === "missing_entry")
        return failure(context, 404, "case_entry_not_found");
      return context.json(found.entry, 200);
    })
    .get("/nodes/:nodeId/guardrail", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const { at: time } = context.req.valid("query");
      const at = time === undefined ? clock.now() : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      return database.withReadSnapshot(() => {
        const nodeId = resolveKnownKnowledgeNode(
          database,
          context.req.param("nodeId"),
          at,
        );
        if (nodeId === undefined)
          return failure(context, 404, "node_not_found");
        return context.json(
          database.readGuardrail(nodeId) ?? { pointer: [], taboo: [] },
          200,
        );
      });
    });
}

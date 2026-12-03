import {
  archiveCaseSchema,
  createBrief,
  caseEntryInputSchema,
  createCaseSchema,
  guardrailSchema,
  retireNodeSchema,
  updateCaseSchema,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { Hono } from "hono";

import type { CheckService } from "./check-service.ts";
import { atFor, failure, readJson, type Env } from "./http.ts";
import { changeCase, retireNode } from "./knowledge.ts";
import type { Clock } from "./observability.ts";

export function knowledgeRouter(
  database: CenterDatabase | undefined,
  checks: CheckService | undefined,
  clock: Clock,
) {
  function knownNodeId(requestedId: string, at: number): string | undefined {
    const store = database!;
    const id = store.resolveNodeId(requestedId);
    return store.hasObservedNode(id) ||
      store.readRetirement(id, at) !== undefined ||
      checks?.read(at, at).nodes.some(({ nodeId }) => nodeId === id)
      ? id
      : undefined;
  }

  return new Hono<Env>()
    .get("/nodes/:nodeId/guardrail", (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const nodeId = knownNodeId(context.req.param("nodeId"), clock.now());
      if (nodeId === undefined) return failure(context, 404, "node_not_found");
      return context.json(
        database.readGuardrail(nodeId) ?? { pointer: [], taboo: [] },
      );
    })
    .put("/nodes/:nodeId/guardrail", async (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const input = guardrailSchema.safeParse(await readJson(context.req.raw));
      if (!input.success) return failure(context, 400, "invalid_guardrail");
      const now = clock.now();
      const nodeId = knownNodeId(context.req.param("nodeId"), now);
      if (nodeId === undefined) return failure(context, 404, "node_not_found");
      database.writeGuardrail(nodeId, input.data, now);
      return context.json(input.data);
    })
    .post("/nodes/:nodeId/retire", async (context) => {
      if (database === undefined || checks === undefined)
        return failure(context, 503, "database_unavailable");
      const input = retireNodeSchema.safeParse(await readJson(context.req.raw));
      if (!input.success) return failure(context, 400, "invalid_retirement");
      const now = clock.now();
      const result = retireNode(
        database,
        context.req.param("nodeId"),
        input.data.rebindTo,
        now,
        (at) => checks.read(at, now),
      );
      return "code" in result
        ? failure(context, result.status, result.code)
        : context.json(result);
    })
    .post("/cases", async (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const input = createCaseSchema.safeParse(await readJson(context.req.raw));
      if (!input.success) return failure(context, 400, "invalid_case");
      const now = clock.now();
      return database.transact(() => {
        const nodeIds: string[] = [];
        for (const requestedId of input.data.nodeIds) {
          const nodeId = knownNodeId(requestedId, now);
          if (nodeId === undefined)
            return failure(context, 404, "node_not_found");
          nodeIds.push(nodeId);
        }
        return database.createCase({ ...input.data, nodeIds }, now)
          ? context.json(database.readCase(input.data.caseId)!, 201)
          : failure(context, 409, "case_exists");
      });
    })
    .get("/cases/:caseId", (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const file = database.readCase(context.req.param("caseId"));
      return file === undefined
        ? failure(context, 404, "case_not_found")
        : context.json(file);
    })
    .patch("/cases/:caseId", async (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const input = updateCaseSchema.safeParse(await readJson(context.req.raw));
      if (!input.success) return failure(context, 400, "invalid_case");
      const result = changeCase(
        database,
        context.req.param("caseId"),
        clock.now(),
        input.data,
      );
      return "code" in result
        ? failure(context, result.status, result.code)
        : context.json(result);
    })
    .post("/cases/:caseId/entries", async (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const input = caseEntryInputSchema.safeParse(
        await readJson(context.req.raw),
      );
      if (!input.success) return failure(context, 400, "invalid_case_entry");
      const result = changeCase(
        database,
        context.req.param("caseId"),
        clock.now(),
        input.data,
      );
      return "code" in result
        ? failure(context, result.status, result.code)
        : context.json(result, 201);
    })
    .post("/cases/:caseId/archive", async (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const input = archiveCaseSchema.safeParse(
        await readJson(context.req.raw),
      );
      if (!input.success)
        return failure(context, 400, "invalid_case_resolution");
      const result = changeCase(
        database,
        context.req.param("caseId"),
        clock.now(),
        input.data,
      );
      return "code" in result
        ? failure(context, result.status, result.code)
        : context.json(result);
    })
    .get("/brief", (context) => {
      if (database === undefined || checks === undefined)
        return failure(context, 503, "database_unavailable");
      const now = clock.now();
      const at = atFor(context, now);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      database.maintainMetrics(now);
      const includeHost = context.req.query("includeHost") === "true";
      return context.json(
        database.withReadSnapshot(() =>
          createBrief(
            checks.read(at, now),
            database.readCaseIndex(),
            includeHost,
          ),
        ),
      );
    });
}

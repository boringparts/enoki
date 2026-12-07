import {
  archiveCaseSchema,
  caseEntryInputSchema,
  createCaseSchema,
  guardrailSchema,
  retireNodeSchema,
  updateCaseSchema,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { Hono } from "hono";

import { failure, readJson, type Env } from "./http.ts";
import {
  changeCase,
  resolveKnownKnowledgeNode,
  retireNode,
} from "./knowledge.ts";
import type { Clock } from "./observability.ts";
import type { SurfaceService } from "./surface-service.ts";

export function knowledgeRouter(
  database: CenterDatabase | undefined,
  surfaces: SurfaceService | undefined,
  clock: Clock,
) {
  return new Hono<Env>()
    .put("/nodes/:nodeId/guardrail", async (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const input = guardrailSchema.safeParse(await readJson(context.req.raw));
      if (!input.success) return failure(context, 400, "invalid_guardrail");
      const now = clock.now();
      return database.transact(() => {
        const nodeId = resolveKnownKnowledgeNode(
          database,
          context.req.param("nodeId"),
          now,
        );
        if (nodeId === undefined)
          return failure(context, 404, "node_not_found");
        database.writeGuardrail(nodeId, input.data, now);
        return context.json(input.data);
      });
    })
    .post("/nodes/:nodeId/retire", async (context) => {
      if (database === undefined || surfaces === undefined)
        return failure(context, 503, "database_unavailable");
      const input = retireNodeSchema.safeParse(await readJson(context.req.raw));
      if (!input.success) return failure(context, 400, "invalid_retirement");
      const now = clock.now();
      const result = retireNode(
        database,
        context.req.param("nodeId"),
        input.data.rebindTo,
        now,
        (at) => surfaces.readDirectory(at, now),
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
          const nodeId = resolveKnownKnowledgeNode(database, requestedId, now);
          if (nodeId === undefined)
            return failure(context, 404, "node_not_found");
          nodeIds.push(nodeId);
        }
        return database.createCase({ ...input.data, nodeIds }, now)
          ? context.json(database.readCase(input.data.caseId)!, 201)
          : failure(context, 409, "case_exists");
      });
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
    });
}

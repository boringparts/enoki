import { rulePathSchema, type LensResultResponse } from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { createLensRunner } from "@enoki/engine";
import { Hono } from "hono";

import type { CheckService } from "./check-service.ts";
import {
  emptyQuery,
  failure,
  observedTime,
  scalarQuery,
  type Env,
} from "./http.ts";
import { createLensProjection, lensMetadata } from "./lens-data.ts";
import type { Observability } from "./observability.ts";
import { observationFrame } from "./rule-data.ts";
import { hydrateSeriesBlock } from "./series-surface.ts";
import { readNodeAt } from "./surface-routes.ts";

function parseInclude(
  raw: string | undefined,
): { ok: true; series: boolean } | { ok: false } {
  if (raw === undefined) return { ok: true, series: false };
  const parts = raw.split(",");
  if (
    parts.some((part) => part !== "series") ||
    new Set(parts).size !== parts.length
  ) {
    return { ok: false };
  }
  return { ok: true, series: true };
}

/** Exposes current lens definitions and single-card on-demand projections. */
export function lensRouter(
  database: CenterDatabase | undefined,
  checks: CheckService | undefined,
  telemetry: Observability,
) {
  return new Hono<Env>()
    .get("/lenses", scalarQuery("scope"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const { scope } = context.req.valid("query");
      if (scope !== undefined && scope !== "node" && scope !== "global") {
        return failure(context, 400, "invalid_query");
      }
      const lenses = database
        .readLenses()
        .map(lensMetadata)
        .filter((entry) => scope === undefined || entry.scope === scope);
      return context.json({ versionScope: "current" as const, lenses }, 200);
    })
    .get("/lenses/:lensId", emptyQuery, (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const path = `lenses/${context.req.param("lensId")}.ts`;
      if (!rulePathSchema.safeParse(path).success)
        return failure(context, 404, "lens_not_found");
      const lens = database.readLens(path);
      if (lens === undefined) return failure(context, 404, "lens_not_found");
      return context.json(
        {
          versionScope: "current" as const,
          ...lensMetadata(lens),
          source: lens.source,
        },
        200,
      );
    })
    .get(
      "/lenses/:lensId/result",
      scalarQuery("at", "node", "include"),
      (context) => {
        if (database === undefined || checks === undefined)
          return failure(context, 503, "database_unavailable");
        const now = telemetry.clock.now();
        const {
          at: time,
          node: requestedNode,
          include: rawInclude,
        } = context.req.valid("query");
        const at = time === undefined ? now : observedTime(time);
        if (at === undefined)
          return failure(context, 400, "invalid_observation_time");
        const include = parseInclude(rawInclude);
        if (!include.ok) return failure(context, 400, "invalid_query");

        const path = `lenses/${context.req.param("lensId")}.ts`;
        if (!rulePathSchema.safeParse(path).success)
          return failure(context, 404, "lens_not_found");
        return database.withReadSnapshot(() => {
          const lens = database.readLens(path);
          if (lens === undefined)
            return failure(context, 404, "lens_not_found");
          const meta = lensMetadata(lens);

          if (meta.scope === "global" && requestedNode !== undefined)
            return failure(context, 400, "invalid_lens_target");
          if (
            meta.scope === "node" &&
            (requestedNode === undefined || requestedNode === "")
          )
            return failure(context, 400, "invalid_lens_target");

          const runner = createLensRunner(lens.javascript);
          if (meta.scope === "global") {
            const topology = checks.read(at, now);
            const frame = observationFrame(database, at);
            const projection = createLensProjection(
              database,
              {
                ...frame,
                topology,
                nodes: new Map(
                  topology.nodes.map((node) => [node.nodeId, node]),
                ),
              },
              now,
            );
            const item = projection.projectOutcome(runner, lens);
            const series =
              include.series &&
              item.status === "available" &&
              item.block.kind === "series"
                ? hydrateSeriesBlock(database, item.block, at, now)
                : undefined;
            const body: LensResultResponse = {
              at,
              versionScope: "current",
              item,
              ...(series === undefined ? {} : { series }),
            };
            return context.json(body, 200);
          }

          const found = readNodeAt(
            context,
            database,
            checks,
            now,
            requestedNode!,
            String(at),
          );
          if (found instanceof Response) return found;
          const { node, at: effectiveAt, topology, frame: cachedFrame } = found;
          const frame =
            cachedFrame ??
            observationFrame(
              database,
              effectiveAt,
              node.lifecycle === "retired" ? node.nodeId : undefined,
            );
          const projection = createLensProjection(
            database,
            {
              ...frame,
              topology,
              nodes: new Map(
                topology.nodes.map((entry) => [entry.nodeId, entry]),
              ),
            },
            now,
          );
          const item = projection.projectOutcome(runner, lens, node.nodeId);
          const series =
            include.series &&
            item.status === "available" &&
            item.block.kind === "series"
              ? hydrateSeriesBlock(database, item.block, effectiveAt, now)
              : undefined;
          const body: LensResultResponse = {
            at,
            versionScope: "current",
            item,
            ...(series === undefined ? {} : { series }),
          };
          return context.json(body, 200);
        });
      },
    );
}

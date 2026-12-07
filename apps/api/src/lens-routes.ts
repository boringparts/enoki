import {
  lensBlockKindSchema,
  rulePathSchema,
  type RuleDependencies,
  type LensBlockKind,
  type LensBlockOutcome,
  type LensResultResponse,
  type LensResultsCollection,
  type LensScope,
  type NodeSurface,
} from "@enoki/core";
import type { CenterDatabase, LensActivation } from "@enoki/db";
import type { LensNode } from "@enoki/engine";
import { Hono, type Context } from "hono";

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
import { createQueryContext, observationFrame } from "./rule-data.ts";
import { lensDependencies, lensRunnerFor } from "./rule-runners.ts";
import { readNodeAt } from "./surface-routes.ts";

function parseCsvSet<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
): { ok: true; values: Set<T> } | { ok: false } {
  if (raw === undefined) return { ok: true, values: new Set() };
  const parts = raw.split(",");
  if (
    parts.length === 0 ||
    parts.some((part) => !allowed.includes(part as T)) ||
    new Set(parts).size !== parts.length
  ) {
    return { ok: false };
  }
  return { ok: true, values: new Set(parts as T[]) };
}

function parseKinds(
  raw: string | undefined,
): { ok: true; kinds?: Set<LensBlockKind> } | { ok: false } {
  if (raw === undefined) return { ok: true };
  const parsed = parseCsvSet(raw, lensBlockKindSchema.options);
  return parsed.ok ? { ok: true, kinds: parsed.values } : { ok: false };
}

type CheckStateRequirement = "none" | "self" | "all";

/** Derives how much check state a rule needs before its sandbox starts. */
function checkStateRequirement(
  scope: LensScope,
  dependencies: RuleDependencies,
): CheckStateRequirement {
  if (!dependencies.nodeCheckState) return "none";
  if (scope === "node" && dependencies.selfNodeCheckState) return "self";
  return "all";
}

/**
 * Evaluates required check state in the host before the lens sandbox starts.
 * The returned resolver only reads the frozen map, so a lens host callback can
 * never start a nested check sandbox.
 */
function createCheckStateResolver(
  checks: CheckService,
  requirement: CheckStateRequirement,
  effectiveAt: number,
  now: number,
  query: ReturnType<typeof createQueryContext>,
  targetNode?: NodeSurface,
): ((nodeId: string) => LensNode["nodeCheckState"] | undefined) | undefined {
  if (requirement === "none") return undefined;
  const states = new Map<string, LensNode["nodeCheckState"]>();
  if (requirement === "self" && targetNode !== undefined) {
    if (targetNode.lifecycle === "retired")
      states.set(targetNode.nodeId, targetNode.nodeCheckState);
    else {
      const status = checks.readNodeStatus(
        targetNode.nodeId,
        effectiveAt,
        now,
        "checks",
      );
      states.set(
        targetNode.nodeId,
        status !== undefined && "nodeCheckState" in status
          ? status.nodeCheckState
          : targetNode.nodeCheckState,
      );
    }
  } else {
    const topology = checks.readDirectory(
      effectiveAt,
      now,
      { status: true, checkLinks: false },
      query,
    );
    for (const node of topology.nodes)
      states.set(node.nodeId, node.nodeCheckState);
  }
  return (nodeId) => states.get(nodeId);
}

function resolveLensScopeContext(
  context: Context<Env>,
  database: CenterDatabase,
  checks: CheckService,
  telemetry: Observability,
  now: number,
  at: number,
  scope: LensScope,
  requestedNode: string | undefined,
  requirement: CheckStateRequirement,
) {
  if (scope === "global" || requestedNode === undefined) {
    const query = createQueryContext(
      database,
      at,
      now,
      undefined,
      telemetry.snapshots,
    );
    const topology = checks.readDirectory(
      at,
      now,
      { status: false, checkLinks: false },
      query,
    );
    const frame = query.frame();
    return {
      effectiveAt: at,
      frame: {
        ...frame,
        topology,
        nodes: new Map(topology.nodes.map((node) => [node.nodeId, node])),
      },
      targetNodes: scope === "global" ? ([] as NodeSurface[]) : topology.nodes,
      query,
      resolveCheckState: createCheckStateResolver(
        checks,
        requirement,
        at,
        now,
        query,
      ),
    };
  }
  const found = readNodeAt(
    context,
    database,
    checks,
    now,
    requestedNode,
    String(at),
    false,
  );
  if (found instanceof Response) return found;
  const { node, at: effectiveAt, topology, frame: cachedFrame } = found;
  const query = createQueryContext(
    database,
    effectiveAt,
    now,
    cachedFrame,
    telemetry.snapshots,
  );
  const frame =
    cachedFrame ??
    observationFrame(
      database,
      effectiveAt,
      node.lifecycle === "retired" ? node.nodeId : undefined,
      telemetry.snapshots,
    );
  return {
    effectiveAt,
    frame: {
      ...frame,
      topology,
      nodes: new Map(topology.nodes.map((entry) => [entry.nodeId, entry])),
    },
    targetNodes: [node],
    query,
    resolveCheckState: createCheckStateResolver(
      checks,
      requirement,
      effectiveAt,
      now,
      query,
      node,
    ),
  };
}

function evaluateCollection(
  database: CenterDatabase,
  telemetry: Observability,
  scope: LensScope,
  now: number,
  frame: ReturnType<typeof observationFrame>,
  targetNodes: readonly NodeSurface[],
  query: ReturnType<typeof createQueryContext>,
  resolveCheckState:
    | ((nodeId: string) => LensNode["nodeCheckState"] | undefined)
    | undefined,
  kinds: ReadonlySet<LensBlockKind> | undefined,
  rules: readonly LensActivation[],
): LensBlockOutcome[] {
  const projection = createLensProjection(
    database,
    frame,
    now,
    query,
    resolveCheckState,
    telemetry.lensEvaluationFinished,
  );
  const runners = new Map(
    rules.map((rule) => [rule.path, lensRunnerFor(rule)]),
  );

  const items: LensBlockOutcome[] = [];
  function recordOutcome(outcome: LensBlockOutcome): void {
    if (outcome.status === "failed") {
      telemetry.internalError("lens_projection_failed", performance.now());
    }
    if (outcome.status === "not_applicable") return;
    items.push(outcome);
  }

  if (scope === "global") {
    for (const rule of rules) {
      recordOutcome(projection.projectOutcome(runners.get(rule.path)!, rule));
    }
  } else {
    for (const node of targetNodes) {
      for (const rule of rules) {
        recordOutcome(
          projection.projectOutcome(runners.get(rule.path)!, rule, node.nodeId),
        );
      }
    }
  }

  return items;
}

/** Exposes current lens definitions, single-card projections, and single-track batch collections. */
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
      return database.withReadSnapshot(() => {
        const lenses = database
          .readLenses()
          .map(lensMetadata)
          .filter((entry) => scope === undefined || entry.scope === scope);
        return context.json({ versionScope: "current" as const, lenses }, 200);
      });
    })
    .get("/lenses/:lensId", emptyQuery, (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const path = `lenses/${context.req.param("lensId")}.ts`;
      if (!rulePathSchema.safeParse(path).success)
        return failure(context, 404, "lens_not_found");
      return database.withReadSnapshot(() => {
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
      });
    })
    .get("/lenses/:lensId/result", scalarQuery("at", "node"), (context) => {
      if (database === undefined || checks === undefined)
        return failure(context, 503, "database_unavailable");
      const now = telemetry.clock.now();
      const { at: time, node: requestedNode } = context.req.valid("query");
      const at = time === undefined ? now : observedTime(time);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");

      const path = `lenses/${context.req.param("lensId")}.ts`;
      if (!rulePathSchema.safeParse(path).success)
        return failure(context, 404, "lens_not_found");
      return database.withReadSnapshot(() => {
        const lens = database.readLens(path);
        if (lens === undefined) return failure(context, 404, "lens_not_found");
        const meta = lensMetadata(lens);

        if (meta.scope === "global" && requestedNode !== undefined)
          return failure(context, 400, "invalid_lens_target");
        if (
          meta.scope === "node" &&
          (requestedNode === undefined || requestedNode === "")
        )
          return failure(context, 400, "invalid_lens_target");

        const runner = lensRunnerFor(lens);
        const requirement = checkStateRequirement(
          meta.scope,
          lensDependencies(lens),
        );
        const resolved = resolveLensScopeContext(
          context,
          database,
          checks,
          telemetry,
          now,
          at,
          meta.scope,
          requestedNode,
          requirement,
        );
        if (resolved instanceof Response) return resolved;

        const projection = createLensProjection(
          database,
          resolved.frame,
          now,
          resolved.query,
          resolved.resolveCheckState,
          telemetry.lensEvaluationFinished,
        );
        const item = projection.projectOutcome(
          runner,
          lens,
          resolved.targetNodes[0]?.nodeId,
        );
        if (item.status === "failed") {
          telemetry.internalError("lens_projection_failed", performance.now());
        }
        const body: LensResultResponse = {
          at,
          versionScope: "current",
          item,
        };
        return context.json(body, 200);
      });
    })
    .get(
      "/lens-results",
      scalarQuery("at", "scope", "node", "kinds"),
      (context) => {
        if (database === undefined || checks === undefined)
          return failure(context, 503, "database_unavailable");
        const now = telemetry.clock.now();
        const {
          at: time,
          scope,
          node: requestedNode,
          kinds: rawKinds,
        } = context.req.valid("query");
        const at = time === undefined ? now : observedTime(time);
        if (at === undefined)
          return failure(context, 400, "invalid_observation_time");
        if (scope !== "node" && scope !== "global")
          return failure(context, 400, "invalid_query");
        if (scope === "global" && requestedNode !== undefined)
          return failure(context, 400, "invalid_lens_target");
        if (scope === "node" && requestedNode === "")
          return failure(context, 400, "invalid_lens_target");
        const kinds = parseKinds(rawKinds);
        if (!kinds.ok) return failure(context, 400, "invalid_query");

        return database.withReadSnapshot(() => {
          const rules = database
            .readLenses()
            .filter((rule) => lensMetadata(rule).scope === scope)
            .filter(
              (rule) =>
                kinds.kinds === undefined ||
                kinds.kinds.has(lensMetadata(rule).kind),
            );
          // Precompute check state once when any selected lens reads it; lenses
          // that never touch it still trigger zero check evaluations.
          const needsCheckState = rules.some(
            (rule) => lensDependencies(rule).nodeCheckState,
          );
          const resolved = resolveLensScopeContext(
            context,
            database,
            checks,
            telemetry,
            now,
            at,
            scope,
            requestedNode,
            needsCheckState ? "all" : "none",
          );
          if (resolved instanceof Response) return resolved;

          const items = evaluateCollection(
            database,
            telemetry,
            scope,
            now,
            resolved.frame,
            resolved.targetNodes,
            resolved.query,
            resolved.resolveCheckState,
            kinds.kinds,
            rules,
          );
          const body: LensResultsCollection = {
            at,
            scope,
            versionScope: "current",
            items,
          };
          return context.json(body, 200);
        });
      },
    );
}

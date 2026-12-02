import {
  projectFleetSurface,
  projectGlobalSurface,
  projectNodeDetail,
  projectRetiredNode,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { Hono, type Context } from "hono";

import type { CheckService } from "./check-service.ts";
import { failure, observedTime, scalarQuery, type Env } from "./http.ts";
import { projectNodeLenses } from "./lens-data.ts";
import type { Observability } from "./observability.ts";
import { readCharts } from "./series-surface.ts";

function readTopologyAt(
  context: Context<Env>,
  checks: CheckService | undefined,
  now: number,
  time: string | undefined,
  includeUptime = false,
) {
  if (checks === undefined)
    return failure(context, 503, "database_unavailable");
  const at = time === undefined ? now : observedTime(time);
  if (at === undefined)
    return failure(context, 400, "invalid_observation_time");
  return checks.read(at, now, time !== undefined, includeUptime);
}

/** Node detail and metric windows both follow aliases and read retired nodes at their snapshot time. */
export function readNodeAt(
  context: Context<Env>,
  database: CenterDatabase,
  checks: CheckService | undefined,
  now: number,
  requestedId: string,
  time: string | undefined,
) {
  const topology = readTopologyAt(context, checks, now, time);
  if (topology instanceof Response) return topology;
  const nodeId = database.resolveNodeId(requestedId);
  const retirement = database.readRetirement(nodeId, topology.at);
  if (retirement !== undefined) {
    const snapshot = database.readRetirementSnapshot(nodeId);
    if (snapshot !== undefined) {
      const node = projectRetiredNode(
        snapshot,
        retirement,
        database.readGuardrail(nodeId),
      );
      return {
        node,
        at: retirement.snapshotAt,
        topology: { ...topology, at: retirement.snapshotAt, nodes: [node] },
      };
    }
  }
  const node = topology.nodes.find((entry) => entry.nodeId === nodeId);
  return node === undefined
    ? failure(context, 404, "node_not_found")
    : { node, at: topology.at, topology };
}

export function surfaceRouter(
  database: CenterDatabase | undefined,
  checks: CheckService | undefined,
  telemetry: Observability,
) {
  function fleetAt(
    context: Context<Env>,
    time: string | undefined,
    global: boolean,
  ) {
    if (database === undefined)
      return failure(context, 503, "database_unavailable");
    const topology = readTopologyAt(
      context,
      checks,
      telemetry.clock.now(),
      time,
      global,
    );
    if (topology instanceof Response) return topology;
    const lenses = projectNodeLenses(
      database,
      topology,
      telemetry,
      undefined,
      global,
    );
    return { database, lenses };
  }

  return new Hono<Env>()
    .get("/global", scalarQuery("at"), (context) => {
      const fleet = fleetAt(context, context.req.valid("query").at, true);
      if (fleet instanceof Response) return fleet;
      const { database, lenses } = fleet;
      const charts = readCharts(
        database,
        lenses.topology.nodes,
        lenses.globalBlocks,
        lenses.consumed,
        lenses.topology.at,
        telemetry.clock.now(),
        true,
      );
      return context.json(
        projectGlobalSurface(
          lenses.topology,
          database.readCaseIndex(),
          lenses.globalBlocks,
          charts,
        ),
        200,
      );
    })
    .get("/topology", scalarQuery("at"), (context) => {
      const fleet = fleetAt(context, context.req.valid("query").at, false);
      if (fleet instanceof Response) return fleet;
      return context.json(fleet.lenses.topology, 200);
    })
    .get("/nodes/:nodeId", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const found = readNodeAt(
        context,
        database,
        checks,
        telemetry.clock.now(),
        context.req.param("nodeId"),
        context.req.valid("query").at,
      );
      if (found instanceof Response) return found;
      const { node, at, topology } = found;
      const lenses = projectNodeLenses(
        database,
        topology,
        telemetry,
        node.nodeId,
      );
      const projected = lenses.topology.nodes.find(
        ({ nodeId }) => nodeId === node.nodeId,
      )!;
      const charts = readCharts(
        database,
        [projected],
        projected.blocks,
        lenses.consumed,
        at,
        telemetry.clock.now(),
      );
      const metrics = database.listMetricDescriptors(node.nodeId, at);
      const uptime = node.checks.map((check) => ({
        ...check,
        ...database.readCheckUptime(`checks/${check.checkId}.ts`, at),
      }));
      const blame =
        node.lifecycle === "retired"
          ? {}
          : database.readNodeBlame(node.nodeId, at);
      return context.json(
        projectNodeDetail(
          { ...projected, ...blame },
          at,
          database.readCaseIndex(),
          metrics,
          lenses.consumed.get(node.nodeId),
          uptime,
          charts,
        ),
        200,
      );
    })
    .get("/nodes", scalarQuery("at"), (context) => {
      const fleet = fleetAt(context, context.req.valid("query").at, false);
      if (fleet instanceof Response) return fleet;
      return context.json(projectFleetSurface(fleet.lenses.topology), 200);
    });
}

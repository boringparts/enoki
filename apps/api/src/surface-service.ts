import {
  collectorErrors as extractCollectorErrors,
  deriveNodeIndicator,
  projectNodeSurface,
  projectRetiredNode,
  unobservedAddressNode,
  withGuardrail,
  type NodeStatusConflicts,
  type NodeStatusFull,
  type NodeStatusIndicator,
  type NodeStatusOnline,
  type NodeStatusPart,
  type NodeSurface,
  type TopologySurface,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";

import {
  createQueryContext,
  resolveNodeAt,
  type QueryContext,
} from "./rule-data.ts";
import type { SnapshotCache } from "./snapshot-cache.ts";

/**
 * Shared read-only surface projection service for node directory, node detail,
 * node status, brief topology, and probe address-target synthetic nodes.
 */
export function createSurfaceService(
  database: CenterDatabase,
  snapshots?: SnapshotCache,
) {
  function collectTargetAddressNodes(
    at: number,
    query: QueryContext,
    baseNodes: readonly NodeSurface[],
  ): NodeSurface[] {
    const nodes = new Map(baseNodes.map((node) => [node.nodeId, node]));
    const guardrails = database.readGuardrails();
    for (const rule of database.readRules(at, "probe")) {
      const sourceId = query.resolveEndpoint(rule.binding.sourceId);
      const { nodeId: targetId, targetAddress } = query.targetOf(rule);
      if (
        query.retiredAt(sourceId) !== undefined ||
        (targetId !== undefined && query.retiredAt(targetId) !== undefined)
      ) {
        continue;
      }
      if (
        targetAddress !== undefined &&
        targetId !== undefined &&
        !nodes.has(targetId)
      ) {
        nodes.set(
          targetId,
          withGuardrail(
            projectNodeSurface(unobservedAddressNode(targetId, targetAddress)),
            guardrails.get(targetId),
          ),
        );
      }
    }
    return [...nodes.values()];
  }

  function findNodeAt(
    requestedId: string,
    at: number,
    now: number,
    query = createQueryContext(database, at, now, undefined, snapshots),
  ) {
    const resolved = resolveNodeAt(database, requestedId, at, () =>
      query.frame(),
    );
    if (resolved === undefined) return undefined;
    if (resolved.kind === "retired") {
      return {
        kind: "retired" as const,
        retirement: resolved.retirement,
        snapshot: resolved.snapshot,
      };
    }
    return { kind: "active" as const, nodeId: resolved.nodeId, query };
  }

  function readDirectory(
    at: number,
    now: number,
    query = createQueryContext(database, at, now, undefined, snapshots),
  ): TopologySurface {
    const cached = snapshots?.getDirectory(database, at, "base", now);
    if (cached !== undefined) return cached;
    const frame = query.frame();
    const topology: TopologySurface = {
      ...frame.topology,
      nodes: collectTargetAddressNodes(at, query, frame.topology.nodes),
    };
    return snapshots === undefined
      ? topology
      : snapshots.setDirectory(
          database,
          at,
          "base",
          topology,
          query.validUntilNow(),
        );
  }

  function readForNode(requestedId: string, at: number, now: number) {
    const found = findNodeAt(requestedId, at, now);
    if (found === undefined) return undefined;
    if (found.kind === "retired") {
      const node = projectRetiredNode(
        found.snapshot,
        found.retirement,
        database.readGuardrail(found.retirement.nodeId),
      );
      return {
        node,
        at: found.retirement.snapshotAt,
        requestedAt: at,
        topology: {
          at: found.retirement.snapshotAt,
          nodes: [node],
          lanScopes: [],
          links: [],
        },
        frame: undefined,
        query: undefined,
      };
    }
    const { nodeId, query } = found;
    const topology = readDirectory(at, now, query);
    const frame = query.frame();
    const node = topology.nodes.find((entry) => entry.nodeId === nodeId);
    if (node === undefined) return undefined;
    return { node, at: topology.at, requestedAt: at, topology, frame, query };
  }

  function onlineFields(node: NodeSurface) {
    return {
      ...(node.lastSelfAt === undefined ? {} : { lastSelfAt: node.lastSelfAt }),
      ...(node.lastSeenAt === undefined ? {} : { lastSeenAt: node.lastSeenAt }),
      ...(node.collectorErrors === undefined
        ? {}
        : { collectorErrors: node.collectorErrors }),
    };
  }

  function readCanonicalOnlineStatus(
    nodeId: string,
    at: number,
  ): NodeStatusOnline | undefined {
    const hasSelf = database.hasSelfObservationAt(nodeId, at);
    const activeNeighborAt = database.activeNeighborObservedAt(nodeId, at);
    if (!hasSelf && activeNeighborAt === undefined) {
      return undefined;
    }
    const onlineState = database.readNodeOnlineStateAt(nodeId, at);
    const attrs = database.readNodeAttributesAt(nodeId, at);
    const declaredLifecycle =
      attrs["sys.lifecycle"]?.claimAuthority === "self" &&
      typeof attrs["sys.lifecycle"].value === "string"
        ? attrs["sys.lifecycle"].value
        : undefined;
    const lifecycle =
      declaredLifecycle === "ephemeral" ? "ephemeral" : "alwaysOn";
    const lastSelfAt = database.lastSelfObservationAt(nodeId, at);
    let lastSeenAt: number | undefined;
    const tailnetOnline = attrs["overlay.tailnet.online"];
    if (tailnetOnline?.value === false) {
      const tailnetContact = attrs["overlay.tailnet.last_seen_at"];
      const contactAt =
        tailnetContact !== undefined &&
        typeof tailnetContact.value === "number" &&
        tailnetContact.value >= 0 &&
        tailnetContact.value <= tailnetContact.lastConfirmedMs
          ? tailnetContact.value
          : database.lastAttributeConfirmationAt(
              nodeId,
              "overlay.tailnet.online",
              tailnetOnline.claimAuthority,
              true,
              at,
            );
      lastSeenAt =
        contactAt === undefined
          ? lastSelfAt
          : Math.max(lastSelfAt ?? contactAt, contactAt);
    } else {
      lastSeenAt =
        activeNeighborAt === undefined
          ? lastSelfAt
          : Math.max(lastSelfAt ?? activeNeighborAt, activeNeighborAt);
    }
    const errors = extractCollectorErrors(
      Object.fromEntries(
        Object.entries(attrs).map(([key, revision]) => [key, revision.value]),
      ),
    );
    return {
      at,
      nodeId,
      lifecycle,
      onlineState,
      ...(lastSelfAt === undefined ? {} : { lastSelfAt }),
      ...(lastSeenAt === undefined ? {} : { lastSeenAt }),
      ...errors,
    };
  }

  function readNodeStatus(
    requestedId: string,
    at: number,
    now: number,
    part?: NodeStatusPart,
  ):
    | NodeStatusFull
    | NodeStatusOnline
    | NodeStatusConflicts
    | NodeStatusIndicator
    | undefined {
    let cachedQuery: QueryContext | undefined;
    if (part === "online") {
      const resolved = resolveNodeAt(database, requestedId, at, () =>
        (cachedQuery ??= createQueryContext(
          database,
          at,
          now,
          undefined,
          snapshots,
        )).frame(),
      );
      if (resolved === undefined) return undefined;
      if (resolved.kind === "retired") {
        const retired = projectRetiredNode(
          resolved.snapshot,
          resolved.retirement,
          database.readGuardrail(resolved.retirement.nodeId),
        );
        return {
          at,
          nodeId: retired.nodeId,
          lifecycle: retired.lifecycle,
          retiredAt: resolved.retirement.retiredAt,
          snapshotAt: resolved.retirement.snapshotAt,
          onlineState: retired.onlineState,
          ...onlineFields(retired),
        };
      }
      if (/^n[0-9]{8,}$/u.test(resolved.nodeId)) {
        const online = readCanonicalOnlineStatus(resolved.nodeId, at);
        if (online !== undefined) return online;
      }
    }
    const found = findNodeAt(requestedId, at, now, cachedQuery);
    if (found === undefined) return undefined;
    if (found.kind === "retired") {
      const retired = projectRetiredNode(
        found.snapshot,
        found.retirement,
        database.readGuardrail(found.retirement.nodeId),
      );
      const base = {
        at,
        nodeId: retired.nodeId,
        lifecycle: retired.lifecycle,
        retiredAt: found.retirement.retiredAt,
        snapshotAt: found.retirement.snapshotAt,
      };
      if (part === "online") {
        return {
          ...base,
          onlineState: retired.onlineState,
          ...onlineFields(retired),
        };
      }
      if (part === "conflicts") {
        return { ...base, topologyConflicts: retired.topologyConflicts };
      }
      if (part === "indicator") {
        return {
          ...base,
          nodeIndicator: retired.nodeIndicator,
          activeAlerts: [],
        };
      }
      return {
        ...base,
        onlineState: retired.onlineState,
        topologyConflicts: retired.topologyConflicts,
        nodeIndicator: retired.nodeIndicator,
        activeAlerts: [],
        ...onlineFields(retired),
      };
    }

    const { nodeId, query } = found;
    const frame = query.frame();
    const surface =
      frame.nodes.get(nodeId) ??
      collectTargetAddressNodes(at, query, []).find(
        (entry) => entry.nodeId === nodeId,
      );
    if (surface === undefined) return undefined;
    const base = {
      at,
      nodeId: surface.nodeId,
      lifecycle: surface.lifecycle,
    };
    if (part === "online") {
      return {
        ...base,
        onlineState: surface.onlineState,
        ...onlineFields(surface),
      };
    }
    if (part === "conflicts") {
      return { ...base, topologyConflicts: surface.topologyConflicts };
    }
    const indicator = deriveNodeIndicator({
      onlineState: surface.onlineState,
      activeAlerts: surface.activeAlerts,
    });
    if (part === "indicator") {
      return {
        ...base,
        nodeIndicator: indicator,
        activeAlerts: surface.activeAlerts,
        ...(surface.highestAlertSeverity === undefined
          ? {}
          : { highestAlertSeverity: surface.highestAlertSeverity }),
      };
    }
    return {
      ...base,
      onlineState: surface.onlineState,
      topologyConflicts: surface.topologyConflicts,
      nodeIndicator: indicator,
      activeAlerts: surface.activeAlerts,
      ...(surface.highestAlertSeverity === undefined
        ? {}
        : { highestAlertSeverity: surface.highestAlertSeverity }),
      ...onlineFields(surface),
    };
  }

  return {
    readDirectory,
    readForNode,
    readNodeStatus,
  };
}

export type SurfaceService = ReturnType<typeof createSurfaceService>;

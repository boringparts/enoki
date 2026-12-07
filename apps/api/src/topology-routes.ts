import {
  addressRoleSchema,
  addressScopeSchema,
  networkAddressSchema,
  nodeStatusPartSchema,
  projectRetiredNode,
  type AddressOwnerEntry,
  type AddressTopologyConflict,
  type NodeIdentityResponse,
  type ScopedAddress,
  type TopologyLinkItem,
} from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";
import { Hono } from "hono";

import { createAlertService, type AlertService } from "./alert-service.ts";
import type { CheckService } from "./check-service.ts";
import { failure, observedTime, scalarQuery, type Env } from "./http.ts";
import type { Observability } from "./observability.ts";
import { createProbeService, type ProbeService } from "./probe-service.ts";
import {
  createQueryContext,
  observationFrame,
  resolveNodeAt,
  type ObservationFrame,
} from "./rule-data.ts";

type ResolvedNode =
  | {
      kind: "retired";
      nodeId: string;
      retiredAt: number;
      snapshotAt: number;
      identity: Omit<NodeIdentityResponse, "at" | "requestedId">;
      addresses: ScopedAddress[];
    }
  | {
      kind: "active";
      nodeId: string;
      identity: Omit<NodeIdentityResponse, "at" | "requestedId">;
      addresses: ScopedAddress[];
    };

function buildRetiredNode(
  database: CenterDatabase,
  retirement: NonNullable<ReturnType<CenterDatabase["readRetirement"]>>,
  snapshot = database.readRetirementSnapshot(retirement.nodeId),
): ResolvedNode | undefined {
  if (snapshot === undefined) return undefined;
  const guardrail = database.readGuardrail(retirement.nodeId);
  const retired = projectRetiredNode(snapshot, retirement, guardrail);
  const meta = database.readNodeIdentityMetadata(
    retirement.nodeId,
    retirement.snapshotAt,
  );
  const identityAnchor = retirement.nodeId.startsWith("address-")
    ? snapshot.addresses[0]?.address
    : meta.identityAnchor;
  return {
    kind: "retired",
    nodeId: retirement.nodeId,
    retiredAt: retirement.retiredAt,
    snapshotAt: retirement.snapshotAt,
    identity: {
      nodeId: retirement.nodeId,
      href: retired.href,
      title: retired.title,
      ...(retired.role === undefined ? {} : { role: retired.role }),
      claimAuthority: retired.claimAuthority,
      lifecycle: "retired",
      ...(meta.observerId === undefined ? {} : { observerId: meta.observerId }),
      ...(identityAnchor === undefined ? {} : { identityAnchor }),
      lanScopes: retired.lanScopes,
      ...(retired.parentId === undefined ? {} : { parentId: retired.parentId }),
      retiredAt: retirement.retiredAt,
      snapshotAt: retirement.snapshotAt,
      ...(guardrail === undefined ? {} : { guardrailScope: "current" }),
    },
    addresses: retired.addresses,
  };
}

function buildActiveNode(
  database: CenterDatabase,
  frame: ObservationFrame,
  nodeId: string,
  at: number,
): ResolvedNode | undefined {
  const surface = frame.nodes.get(nodeId);
  const observed = frame.observedNodes.get(nodeId);
  if (surface === undefined || observed === undefined) return undefined;
  const selfAnchor = frame.selfAnchors.get(nodeId);
  const identityAnchor =
    observed.claimAuthority === "self"
      ? (selfAnchor ??
        observed.identityAnchor ??
        database.readNodeIdentityMetadata(nodeId, at).identityAnchor)
      : (observed.identityAnchor ??
        database.readNodeIdentityMetadata(nodeId, at).identityAnchor);
  return {
    kind: "active",
    nodeId,
    identity: {
      nodeId,
      href: surface.href,
      title: surface.title,
      ...(surface.role === undefined ? {} : { role: surface.role }),
      claimAuthority: observed.claimAuthority,
      lifecycle: observed.lifecycle,
      ...(observed.observerId === undefined
        ? {}
        : { observerId: observed.observerId }),
      ...(identityAnchor === undefined ? {} : { identityAnchor }),
      lanScopes: surface.lanScopes,
      ...(observed.parentId === undefined
        ? {}
        : { parentId: observed.parentId }),
      ...(surface.guardrail === undefined ? {} : { guardrailScope: "current" }),
    },
    addresses: surface.addresses,
  };
}

function resolveNodeIdentityOrRetired(
  database: CenterDatabase,
  getFrame: () => ObservationFrame,
  requestedId: string,
  at: number,
): ResolvedNode | undefined {
  const resolved = resolveNodeAt(database, requestedId, at, getFrame);
  if (resolved === undefined) return undefined;
  if (resolved.kind === "retired") {
    return buildRetiredNode(database, resolved.retirement, resolved.snapshot);
  }
  return buildActiveNode(database, getFrame(), resolved.nodeId, at);
}

type CollectedScope = {
  scopeKey: string;
  scope: "global" | "lan" | "host";
  cidrs: string[];
  nodes: Map<
    string,
    { nodeId: string; title: string; addresses: ScopedAddress[] }
  >;
  conflicts: Map<string, AddressTopologyConflict>;
};

function collectScopes(frame: ObservationFrame): Map<string, CollectedScope> {
  const scopes = new Map<string, CollectedScope>();
  function ensureScope(
    scopeKey: string,
    scope: "global" | "lan" | "host",
    cidrs: string[],
  ): CollectedScope {
    let entry = scopes.get(scopeKey);
    if (entry === undefined) {
      entry = {
        scopeKey,
        scope,
        cidrs,
        nodes: new Map(),
        conflicts: new Map(),
      };
      scopes.set(scopeKey, entry);
    }
    return entry;
  }
  for (const lan of frame.topology.lanScopes) {
    ensureScope(lan.scopeKey, "lan", lan.cidrs);
  }
  for (const node of frame.topology.nodes) {
    for (const scopeKey of node.lanScopes) {
      const scope = scopes.get(scopeKey);
      if (scope !== undefined && !scope.nodes.has(node.nodeId)) {
        scope.nodes.set(node.nodeId, {
          nodeId: node.nodeId,
          title: node.title,
          addresses: [],
        });
      }
    }
    for (const addr of node.addresses) {
      const scope = ensureScope(addr.scopeKey, addr.scope, []);
      const nodeEntry = scope.nodes.get(node.nodeId) ?? {
        nodeId: node.nodeId,
        title: node.title,
        addresses: [],
      };
      nodeEntry.addresses.push(addr);
      scope.nodes.set(node.nodeId, nodeEntry);
    }
    for (const conflict of node.topologyConflicts) {
      if (conflict.kind !== "address") continue;
      const scope = scopes.get(conflict.scopeKey);
      if (scope !== undefined) {
        scope.conflicts.set(conflict.address, conflict);
      }
    }
  }
  return scopes;
}

function normalizeScopeKeyAt(
  database: CenterDatabase,
  frame: ObservationFrame,
  scopeKey: string,
  at: number,
): string {
  if (scopeKey === "global") return "global";
  if (scopeKey.startsWith("host:")) {
    return `host:${database.resolveNodeId(scopeKey.slice("host:".length))}`;
  }
  if (!scopeKey.startsWith("lan:")) return scopeKey;

  const activeScopeKeys = new Set(
    frame.topology.lanScopes.map((scope) => scope.scopeKey),
  );
  const direct = frame.scopeForBinding(scopeKey);
  if (direct !== scopeKey && activeScopeKeys.has(direct)) return direct;

  let parsed: unknown;
  try {
    parsed = JSON.parse(scopeKey.slice("lan:".length));
  } catch {
    return scopeKey;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 3 ||
    parsed.some((item) => typeof item !== "string")
  ) {
    return scopeKey;
  }
  const [rawNodeId, iface, cidr] = parsed as [string, string, string];
  const canonicalNodeId = database.resolveNodeId(rawNodeId);
  const canonicalKey = `lan:${JSON.stringify([canonicalNodeId, iface, cidr])}`;
  const canonicalDirect = frame.scopeForBinding(canonicalKey);
  if (
    canonicalDirect !== canonicalKey &&
    activeScopeKeys.has(canonicalDirect)
  ) {
    return canonicalDirect;
  }
  if (activeScopeKeys.has(canonicalKey)) return canonicalKey;

  const candidates = new Set<number>([
    ...database.readLanPortObservationCandidates(
      canonicalNodeId,
      iface,
      cidr,
      at,
    ),
    ...database.readAddressTargetTimes(scopeKey, at),
    ...(canonicalKey === scopeKey
      ? []
      : database.readAddressTargetTimes(canonicalKey, at)),
  ]);
  for (const observedAt of candidates) {
    for (const candidateKey of [canonicalKey, scopeKey]) {
      const resolved = frame.scopeForBinding(candidateKey, observedAt);
      if (resolved !== candidateKey && activeScopeKeys.has(resolved)) {
        return resolved;
      }
    }
  }
  return scopeKey;
}

/** Read-only topology evidence endpoints for node identities, addresses, scopes, links, owners, and claims. */
export function topologyRouter(
  database: CenterDatabase | undefined,
  checks: CheckService | undefined,
  telemetry: Observability,
  probes: ProbeService | undefined = database === undefined
    ? undefined
    : createProbeService(
        database,
        telemetry.probeEvaluationFinished,
        telemetry.snapshots,
      ),
  alerts: AlertService | undefined = database === undefined
    ? undefined
    : createAlertService({
        database,
        probes,
        reportEvaluation: telemetry.alertEvaluationFinished,
        snapshots: telemetry.snapshots,
      }),
) {
  const { clock } = telemetry;

  return new Hono<Env>()
    .get("/nodes/:nodeId/identity", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const now = clock.now();
      const { at: atQuery } = context.req.valid("query");
      const at = atQuery === undefined ? now : observedTime(atQuery);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const requestedId = context.req.param("nodeId");
      return database.withReadSnapshot(() => {
        let cachedFrame: ObservationFrame | undefined;
        const getFrame = () =>
          (cachedFrame ??= observationFrame(
            database,
            at,
            undefined,
            telemetry.snapshots,
          ));
        const found = resolveNodeIdentityOrRetired(
          database,
          getFrame,
          requestedId,
          at,
        );
        if (found === undefined) return failure(context, 404, "node_not_found");
        return context.json(
          {
            at,
            requestedId,
            ...found.identity,
          },
          200,
        );
      });
    })
    .get(
      "/nodes/:nodeId/addresses",
      scalarQuery("at", "scope", "role"),
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const now = clock.now();
        const {
          at: atQuery,
          scope: scopeQuery,
          role: roleQuery,
        } = context.req.valid("query");
        const at = atQuery === undefined ? now : observedTime(atQuery);
        if (at === undefined)
          return failure(context, 400, "invalid_observation_time");
        const scope =
          scopeQuery === undefined
            ? undefined
            : addressScopeSchema.safeParse(scopeQuery).data;
        if (scopeQuery !== undefined && scope === undefined)
          return failure(context, 400, "invalid_query");
        const role =
          roleQuery === undefined
            ? undefined
            : addressRoleSchema.safeParse(roleQuery).data;
        if (roleQuery !== undefined && role === undefined)
          return failure(context, 400, "invalid_query");
        const requestedId = context.req.param("nodeId");
        return database.withReadSnapshot(() => {
          let cachedFrame: ObservationFrame | undefined;
          const getFrame = () =>
            (cachedFrame ??= observationFrame(
              database,
              at,
              undefined,
              telemetry.snapshots,
            ));
          const found = resolveNodeIdentityOrRetired(
            database,
            getFrame,
            requestedId,
            at,
          );
          if (found === undefined)
            return failure(context, 404, "node_not_found");
          const addresses = found.addresses.filter(
            (entry) =>
              (scope === undefined || entry.scope === scope) &&
              (role === undefined || entry.addressRole === role),
          );
          return context.json(
            {
              at,
              nodeId: found.nodeId,
              ...(found.kind === "retired"
                ? {
                    retiredAt: found.retiredAt,
                    snapshotAt: found.snapshotAt,
                  }
                : {}),
              addresses,
            },
            200,
          );
        });
      },
    )
    .get("/topology/scopes", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const now = clock.now();
      const { at: atQuery } = context.req.valid("query");
      const at = atQuery === undefined ? now : observedTime(atQuery);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const scopes = database.withReadSnapshot(() => {
        const frame = observationFrame(
          database,
          at,
          undefined,
          telemetry.snapshots,
        );
        return [...collectScopes(frame).values()]
          .sort((left, right) => left.scopeKey.localeCompare(right.scopeKey))
          .map(({ scopeKey, scope, cidrs, nodes }) => ({
            scopeKey,
            scope,
            cidrs,
            nodeIds: [...nodes.keys()].sort(),
          }));
      });
      return context.json({ at, scopes }, 200);
    })
    .get("/topology/scopes/:scopeKey", scalarQuery("at"), (context) => {
      if (database === undefined)
        return failure(context, 503, "database_unavailable");
      const now = clock.now();
      const { at: atQuery } = context.req.valid("query");
      const at = atQuery === undefined ? now : observedTime(atQuery);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const scopeKey = context.req.param("scopeKey");
      const detail = database.withReadSnapshot(() => {
        const frame = observationFrame(
          database,
          at,
          undefined,
          telemetry.snapshots,
        );
        const entry = collectScopes(frame).get(scopeKey);
        if (entry === undefined) return undefined;
        return {
          at,
          scopeKey: entry.scopeKey,
          scope: entry.scope,
          cidrs: entry.cidrs,
          nodes: [...entry.nodes.values()].sort((left, right) =>
            left.nodeId.localeCompare(right.nodeId),
          ),
          conflicts: [...entry.conflicts.values()].sort((left, right) =>
            left.address.localeCompare(right.address),
          ),
        };
      });
      return detail === undefined
        ? failure(context, 404, "scope_not_found")
        : context.json(detail, 200);
    })
    .get("/topology/links", scalarQuery("at", "kind", "node"), (context) => {
      if (database === undefined || checks === undefined)
        return failure(context, 503, "database_unavailable");
      const now = clock.now();
      const {
        at: atQuery,
        kind: kindQuery,
        node: nodeQuery,
      } = context.req.valid("query");
      const at = atQuery === undefined ? now : observedTime(atQuery);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      if (
        kindQuery !== undefined &&
        !["gateway", "neighbor", "check", "probe", "network"].includes(
          kindQuery,
        )
      )
        return failure(context, 400, "invalid_query");
      if (nodeQuery === "") return failure(context, 400, "invalid_query");
      const kind = kindQuery as
        | "gateway"
        | "neighbor"
        | "check"
        | "probe"
        | "network"
        | undefined;

      const links = database.withReadSnapshot(() => {
        const frame = observationFrame(
          database,
          at,
          undefined,
          telemetry.snapshots,
        );
        let filterNodeId: string | undefined;
        if (nodeQuery !== undefined) {
          const resolved = resolveNodeIdentityOrRetired(
            database,
            () => frame,
            nodeQuery,
            at,
          );
          if (resolved === undefined || resolved.kind === "retired") {
            return [];
          }
          filterNodeId = resolved.nodeId;
        }

        const items: TopologyLinkItem[] = [];
        if (kind !== "check" && kind !== "probe") {
          for (const link of frame.topology.links) {
            if (kind !== undefined && kind !== "network" && link.kind !== kind)
              continue;
            if (
              filterNodeId !== undefined &&
              link.sourceId !== filterNodeId &&
              link.targetId !== filterNodeId
            )
              continue;
            items.push(link);
          }
        }
        const query =
          kind === undefined || kind === "check" || kind === "probe"
            ? createQueryContext(database, at, now, frame, telemetry.snapshots)
            : undefined;
        if (query !== undefined && (kind === undefined || kind === "check")) {
          items.push(...checks.readCheckLinks(at, now, filterNodeId, query));
        }
        if (
          query !== undefined &&
          probes !== undefined &&
          (kind === undefined || kind === "probe")
        ) {
          items.push(...probes.readProbeLinks(at, now, filterNodeId, query));
        }
        return items.sort((left, right) =>
          left.linkId.localeCompare(right.linkId),
        );
      });
      return context.json({ at, links }, 200);
    })
    .get("/topology/links/:linkId", scalarQuery("at"), (context) => {
      if (database === undefined || checks === undefined)
        return failure(context, 503, "database_unavailable");
      const now = clock.now();
      const { at: atQuery } = context.req.valid("query");
      const at = atQuery === undefined ? now : observedTime(atQuery);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const linkId = context.req.param("linkId");
      const link = database.withReadSnapshot<TopologyLinkItem | undefined>(
        () => {
          if (linkId.startsWith("check:")) {
            return checks.readCheckLink(linkId.slice("check:".length), at, now);
          }
          if (linkId.startsWith("probe:") && probes !== undefined) {
            return probes.readProbeLink(linkId.slice("probe:".length), at, now);
          }
          const frame = observationFrame(
            database,
            at,
            undefined,
            telemetry.snapshots,
          );
          return frame.topology.links.find(
            (candidate) => candidate.linkId === linkId,
          );
        },
      );
      return link === undefined
        ? failure(context, 404, "link_not_found")
        : context.json({ at, link }, 200);
    })
    .get(
      "/topology/address-owner",
      scalarQuery("at", "scopeKey", "address"),
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const now = clock.now();
        const {
          at: atQuery,
          scopeKey: rawScopeKey,
          address: rawAddress,
        } = context.req.valid("query");
        const at = atQuery === undefined ? now : observedTime(atQuery);
        if (at === undefined)
          return failure(context, 400, "invalid_observation_time");
        if (
          rawScopeKey === undefined ||
          rawScopeKey.trim() === "" ||
          rawAddress === undefined ||
          rawAddress.trim() === ""
        )
          return failure(context, 400, "invalid_query");
        const parsedAddress = networkAddressSchema.safeParse(rawAddress);
        if (!parsedAddress.success)
          return failure(context, 400, "invalid_address");
        const address = parsedAddress.data;
        const result = database.withReadSnapshot(() => {
          const frame = observationFrame(
            database,
            at,
            undefined,
            telemetry.snapshots,
          );
          const scopeKey = normalizeScopeKeyAt(
            database,
            frame,
            rawScopeKey,
            at,
          );
          const owners: AddressOwnerEntry[] = [];
          let conflict: AddressTopologyConflict | undefined;
          for (const node of frame.nodes.values()) {
            if (frame.retained.has(node.nodeId)) continue;
            if (
              !node.addresses.some(
                (entry) =>
                  entry.addressRole === "owned" &&
                  entry.scopeKey === scopeKey &&
                  entry.address === address,
              )
            )
              continue;
            owners.push({
              nodeId: node.nodeId,
              title: node.title,
              onlineState: node.onlineState,
              claimAuthority: node.claimAuthority,
            });
            conflict ??= node.topologyConflicts.find(
              (item): item is AddressTopologyConflict =>
                item.kind === "address" &&
                item.scopeKey === scopeKey &&
                item.address === address,
            );
          }
          const status =
            conflict !== undefined
              ? ("conflict" as const)
              : owners.length > 0
                ? ("owned" as const)
                : ("unowned" as const);
          return {
            at,
            scopeKey,
            address,
            status,
            owners,
            ...(conflict === undefined ? {} : { conflict }),
          };
        });
        return context.json(result, 200);
      },
    )
    .get(
      "/topology/claims",
      scalarQuery("at", "observer", "collector", "envelopeId"),
      (context) => {
        if (database === undefined)
          return failure(context, 503, "database_unavailable");
        const now = clock.now();
        const {
          at: atQuery,
          observer,
          collector,
          envelopeId,
        } = context.req.valid("query");
        const at = atQuery === undefined ? now : observedTime(atQuery);
        if (at === undefined)
          return failure(context, 400, "invalid_observation_time");
        if (observer === "" || collector === "" || envelopeId === "")
          return failure(context, 400, "invalid_query");
        const claims = database.withReadSnapshot(() =>
          database.readTopologyClaims({
            at,
            ...(observer === undefined ? {} : { observerId: observer }),
            ...(collector === undefined ? {} : { collectorId: collector }),
            ...(envelopeId === undefined ? {} : { envelopeId }),
          }),
        );
        return context.json({ at, claims }, 200);
      },
    )
    .get("/nodes/:nodeId/status", scalarQuery("at", "part"), (context) => {
      if (database === undefined || checks === undefined)
        return failure(context, 503, "database_unavailable");
      const now = clock.now();
      const { at: atQuery, part: partQuery } = context.req.valid("query");
      const at = atQuery === undefined ? now : observedTime(atQuery);
      if (at === undefined)
        return failure(context, 400, "invalid_observation_time");
      const part =
        partQuery === undefined
          ? undefined
          : nodeStatusPartSchema.safeParse(partQuery).data;
      if (partQuery !== undefined && part === undefined)
        return failure(context, 400, "invalid_query");
      const requestedId = context.req.param("nodeId");
      return database.withReadSnapshot(() => {
        const status = checks.readNodeStatus(requestedId, at, now, part);
        if (status === undefined)
          return failure(context, 404, "node_not_found");
        if (
          alerts !== undefined &&
          status.lifecycle !== "retired" &&
          (part === undefined || part === "indicator")
        ) {
          const query = createQueryContext(
            database,
            at,
            now,
            undefined,
            telemetry.snapshots,
          );
          const surface = query.frame().nodes.get(status.nodeId);
          if (surface !== undefined) {
            const alertStatus = alerts.projectNodeStatus(
              status.nodeId,
              surface,
              at,
              now,
              query,
            );
            return context.json(
              {
                ...status,
                activeAlerts: alertStatus.activeAlerts,
                ...(alertStatus.highestAlertSeverity === undefined
                  ? {}
                  : { highestAlertSeverity: alertStatus.highestAlertSeverity }),
                nodeIndicator: alertStatus.nodeIndicator,
              },
              200,
            );
          }
        }
        return context.json(status, 200);
      });
    });
}

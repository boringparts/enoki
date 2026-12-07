import type { WebAppType } from "@enoki/api";
import {
  activeAlertsResponseSchema,
  alertDefinitionResponseSchema,
  alertRevisionResponseSchema,
  caseSurfaceSchema,
  lensDefinitionResponseSchema,
  lensResultResponseSchema,
  lensResultsCollectionSchema,
  metricWindowSurfaceSchema,
  nodeDirectoryWithStatusSchema,
  nodeMetricsResponseSchema,
  nodeSurfaceSchema,
  observedAtSchema,
  probeDefinitionResponseSchema,
  probeResultsCollectionSchema,
  probeRevisionResponseSchema,
  timelineEventDetailResponseSchema,
  timelineSurfaceSchema,
  topologyWithStatusAndProbeLinksSchema,
  type ActiveAlertsResponse,
  type AlertDefinitionResponse,
  type AlertRevisionResponse,
  type AlertSeverity,
  type CaseIndexWithIncludes,
  type CaseSurface,
  type LensBlockKind,
  type LensDefinitionResponse,
  type LensResultResponse,
  type LensResultsCollection,
  type LensScope,
  type MetricWindow,
  type MetricWindowSurface,
  type NodeDirectoryList,
  type NodeDirectoryWithStatus,
  type NodeMetricsResponse,
  type NodeSurface,
  type ProbeDefinitionResponse,
  type ProbeResultsCollection,
  type ProbeRevisionResponse,
  type TimelineEventDetailResponse,
  type TopologyGraph,
  type TopologyWithProbeLinks,
  type TopologyWithStatus,
  type TopologyWithStatusAndProbeLinks,
} from "@enoki/core";
import { hc } from "hono/client";
import type { JSONValue } from "hono/utils/types";
import { readonly, ref } from "vue";

const storageKey = "enoki.adminToken";
type SessionStatus = "checking" | "locked" | "unlocked" | "unavailable";
const status = ref<SessionStatus>("checking");

/** Typed request error carrying HTTP status or schema classification for UI error states. */
export class SurfaceRequestError extends Error {
  readonly status: number | undefined;
  readonly kind: "http" | "invalid";

  constructor(
    message: string,
    options: { status?: number | undefined; kind: "http" | "invalid" },
  ) {
    super(message);
    this.name = "SurfaceRequestError";
    this.status = options.status;
    this.kind = options.kind;
  }
}

/** Converts transport, HTTP, and schema failures into concise user-facing reasons without exposing internals. */
export function describeSurfaceError(error: unknown): string {
  if (error instanceof SurfaceRequestError) {
    if (error.kind === "invalid") {
      return "中心返回的数据结构不完整，请重试。";
    }
    if (error.status === 404) {
      return "请求的对象不存在或在该观察时刻尚未记录。";
    }
    if (error.status === 401 || error.status === 403) {
      return "访问凭据无效或已过期，请重新解锁。";
    }
    if (error.status !== undefined && error.status >= 500) {
      return "中心服务返回异常，请稍后重试。";
    }
    return "请求未成功完成，请重试。";
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "ZodError"
  ) {
    return "中心返回的数据格式异常，请重试。";
  }
  if (error instanceof TypeError) {
    return "暂时无法连接中心，请检查网络或服务状态。";
  }
  return "暂时无法读取数据，请稍后重试。";
}

function storedToken(): string | undefined {
  try {
    return localStorage.getItem(storageKey) ?? undefined;
  } catch {
    return undefined;
  }
}

let token = storedToken();
let centerClockOffset = 0;
export const sessionStatus = readonly(status);

/** Returns the current center UTC time in milliseconds, adjusted for center clock offset. */
export function currentCenterNow(): number {
  return Date.now() + centerClockOffset;
}

function syncCenterClock(response: Response): void {
  const header = response.headers.get("X-Center-Time");
  if (header === null || !/^-?\d+$/u.test(header)) return;
  const parsed = observedAtSchema.safeParse(Number(header));
  if (parsed.success) centerClockOffset = parsed.data - Date.now();
}

function setToken(value: string | undefined): void {
  token = value;
  try {
    if (value === undefined) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, value);
  } catch {
    // Storing the credential may be disabled by browser privacy settings.
  }
}

export function lockSession(): void {
  centerClockOffset = 0;
  setToken(undefined);
  status.value = "locked";
}

async function send(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  bearer: string | undefined,
): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (bearer !== undefined) headers.set("Authorization", `Bearer ${bearer}`);
  const response = await fetch(input, { ...init, headers, redirect: "error" });
  if (response.status !== 401) syncCenterClock(response);
  return response;
}

async function authenticatedFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
): Promise<Response> {
  const credential = token;
  const response = await send(input, init, credential);
  if (response.status === 401 && credential === token) lockSession();
  return response;
}

const api = hc<WebAppType>(location.origin, { fetch: authenticatedFetch }).api;

/**
 * Aligns recursive `z.json()` records (`frozenSnapshot`) with Hono's `JSONParsed`
 * wire representation while preserving every other schema constraint verbatim.
 */
export type RpcWireContract<T> = T extends readonly (infer Item)[]
  ? RpcWireContract<Item>[]
  : T extends { frozenSnapshot: Record<string, unknown> }
    ? {
        [K in keyof T]: K extends "frozenSnapshot"
          ? Record<string, JSONValue>
          : T[K];
      }
    : T extends object
      ? { [K in keyof T]: RpcWireContract<T[K]> }
      : T;

export async function readTopology(
  at: number | undefined,
  signal: AbortSignal,
) {
  const response = await api.topology.$get(
    { query: { at: at?.toString(), include: "status,probeLinks" } },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Topology request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value = (await response.json()) satisfies
    | TopologyGraph
    | TopologyWithStatus
    | TopologyWithProbeLinks
    | TopologyWithStatusAndProbeLinks;
  return topologyWithStatusAndProbeLinksSchema.parse(value);
}

export async function readNodeDirectory(
  at: number | undefined,
  signal: AbortSignal,
) {
  const response = await api.nodes.$get(
    { query: { at: at?.toString(), include: "status" } },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Node directory request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value = (await response.json()) satisfies
    | NodeDirectoryList
    | NodeDirectoryWithStatus;
  return nodeDirectoryWithStatusSchema.parse(value);
}

export async function readNode(
  nodeId: string,
  at: number | undefined,
  signal: AbortSignal,
) {
  const response = await api.nodes[":nodeId"].$get(
    {
      param: { nodeId: encodeURIComponent(nodeId) },
      query: { at: at?.toString() },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Node detail request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value = (await response.json()) satisfies RpcWireContract<NodeSurface>;
  return nodeSurfaceSchema.parse(value);
}

export async function readNodeMetrics(
  nodeId: string,
  at: number | undefined,
  signal: AbortSignal,
) {
  const response = await api.nodes[":nodeId"].metrics.$get(
    {
      param: { nodeId: encodeURIComponent(nodeId) },
      query: at === undefined ? {} : { at: at.toString() },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Node metrics catalog request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value =
    (await response.json()) satisfies RpcWireContract<NodeMetricsResponse>;
  return nodeMetricsResponseSchema.parse(value);
}

export async function readMetricWindowSurface(
  { nodeId, key }: { nodeId: string; key: string },
  at: number | undefined,
  signal: AbortSignal,
) {
  const response = await api.nodes[":nodeId"].metrics[":key"].$get(
    {
      param: {
        nodeId: encodeURIComponent(nodeId),
        key: encodeURIComponent(key),
      },
      query: {
        ...(at === undefined ? {} : { at: at.toString() }),
        view: "chart",
      },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Metric window request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value = (await response.json()) satisfies
    | RpcWireContract<MetricWindow>
    | RpcWireContract<MetricWindowSurface>;
  return metricWindowSurfaceSchema.parse(value);
}

const prefixedGuardRuleIdPattern =
  /^(?:builtin:[a-zA-Z0-9._-]+|(?:alerts|probes)\/[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\.ts)?)$/u;

/**
 * Parses `GET /api/cases` responses while accepting `builtin:*`, `alerts/*.ts`,
 * and `probes/*.ts` guard rule identifiers before `@enoki/core` relaxes `checkIdSchema`.
 */
export function parseCaseSurface(value: unknown): CaseSurface {
  if (
    typeof value !== "object" ||
    value === null ||
    !("cases" in value) ||
    !Array.isArray(value.cases)
  ) {
    return caseSurfaceSchema.parse(value);
  }

  const originalCheckIds = new Map<number, string[]>();
  const normalizedCases = value.cases.map((entry, index) => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      !("resolution" in entry) ||
      typeof entry.resolution !== "object" ||
      entry.resolution === null ||
      !("checkIds" in entry.resolution) ||
      !Array.isArray(entry.resolution.checkIds)
    ) {
      return entry;
    }
    const rawIds: unknown[] = entry.resolution.checkIds;
    if (!rawIds.every((item): item is string => typeof item === "string")) {
      return entry;
    }
    let hasPrefixed = false;
    const substitutedIds = rawIds.map((item) => {
      if (prefixedGuardRuleIdPattern.test(item)) {
        hasPrefixed = true;
        return "rule";
      }
      return item;
    });
    if (!hasPrefixed) return entry;
    originalCheckIds.set(index, [...rawIds]);
    return {
      ...entry,
      resolution: {
        ...entry.resolution,
        checkIds: substitutedIds,
      },
    };
  });

  if (originalCheckIds.size === 0) {
    return caseSurfaceSchema.parse(value);
  }
  const parsed = caseSurfaceSchema.parse({
    ...value,
    cases: normalizedCases,
  });
  for (const [index, ids] of originalCheckIds) {
    const resolution = parsed.cases[index]?.resolution;
    if (resolution && "checkIds" in resolution) {
      resolution.checkIds = ids;
    }
  }
  return parsed;
}

export async function readCases(
  { node }: { node?: string | undefined },
  at: number | undefined,
  signal: AbortSignal,
) {
  const response = await api.cases.$get(
    {
      query: {
        node,
        at: at?.toString(),
        include: "entries,resolution",
      },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Case request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value = (await response.json()) satisfies CaseIndexWithIncludes;
  return parseCaseSurface(value);
}

export async function checkSession(): Promise<void> {
  status.value = "checking";
  try {
    const response = await api.session.$get({ query: {} });
    if (response.status === 204) status.value = "unlocked";
    else if (response.status !== 401) status.value = "unavailable";
  } catch {
    status.value = "unavailable";
  }
}

export async function readActiveAlerts(
  {
    severity,
    node,
  }: {
    severity?: AlertSeverity | undefined;
    node?: string | undefined;
  },
  at: number | undefined,
  signal: AbortSignal,
): Promise<ActiveAlertsResponse> {
  const response = await api.alerts.$get(
    {
      query: {
        at: at?.toString(),
        severity,
        node,
      },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Active alerts request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value = (await response.json()) satisfies ActiveAlertsResponse;
  return activeAlertsResponseSchema.parse(value);
}

export async function readAlertDefinition(
  alertId: string,
  at: number | undefined,
  signal: AbortSignal,
): Promise<AlertDefinitionResponse> {
  const response = await api.alerts[":alertId"].definition.$get(
    {
      param: { alertId: encodeURIComponent(alertId) },
      query: at === undefined ? {} : { at: at.toString() },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Alert definition request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value = (await response.json()) satisfies AlertDefinitionResponse;
  return alertDefinitionResponseSchema.parse(value);
}

export async function readAlertRevision(
  alertId: string,
  revisionId: number,
  signal: AbortSignal,
): Promise<AlertRevisionResponse> {
  const response = await api.alerts[":alertId"].revisions[":revisionId"].$get(
    {
      param: {
        alertId: encodeURIComponent(alertId),
        revisionId: String(revisionId),
      },
      query: {},
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Alert revision request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value = (await response.json()) satisfies AlertRevisionResponse;
  return alertRevisionResponseSchema.parse(value);
}

export async function readProbeDefinition(
  probeId: string,
  at: number | undefined,
  signal: AbortSignal,
): Promise<ProbeDefinitionResponse> {
  const response = await api.probes[":probeId"].definition.$get(
    {
      param: { probeId: encodeURIComponent(probeId) },
      query: at === undefined ? {} : { at: at.toString() },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Probe definition request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value = (await response.json()) satisfies ProbeDefinitionResponse;
  return probeDefinitionResponseSchema.parse(value);
}

export async function readProbeRevision(
  probeId: string,
  revisionId: number,
  signal: AbortSignal,
): Promise<ProbeRevisionResponse> {
  const response = await api.probes[":probeId"].revisions[":revisionId"].$get(
    {
      param: {
        probeId: encodeURIComponent(probeId),
        revisionId: String(revisionId),
      },
      query: {},
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Probe revision request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value = (await response.json()) satisfies ProbeRevisionResponse;
  return probeRevisionResponseSchema.parse(value);
}

export async function readProbeResults(
  {
    node,
    include,
  }: {
    node?: string | undefined;
    include?: readonly ("recent" | "availability")[] | undefined;
  },
  at: number | undefined,
  signal: AbortSignal,
): Promise<ProbeResultsCollection> {
  const response = await api["probe-results"].$get(
    {
      query: {
        at: at?.toString(),
        node,
        include: include?.length ? include.join(",") : undefined,
      },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Probe results request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value = (await response.json()) satisfies ProbeResultsCollection;
  const parsed = probeResultsCollectionSchema.parse(value);
  if (
    include?.includes("recent") &&
    parsed.items.some((item) => item.recent === undefined)
  ) {
    throw new SurfaceRequestError(
      "Probe results response missing requested recent field",
      { kind: "invalid" },
    );
  }
  if (
    include?.includes("availability") &&
    parsed.items.some((item) => item.availability === undefined)
  ) {
    throw new SurfaceRequestError(
      "Probe results response missing requested availability field",
      { kind: "invalid" },
    );
  }
  return parsed;
}

export async function readLensDefinition(lensId: string, signal: AbortSignal) {
  const response = await api.lenses[":lensId"].$get(
    {
      param: { lensId: encodeURIComponent(lensId) },
      query: {},
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Lens definition request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value = (await response.json()) satisfies LensDefinitionResponse;
  return lensDefinitionResponseSchema.parse(value);
}

export async function readLensResult(
  {
    lensId,
    nodeId,
    at,
  }: {
    lensId: string;
    nodeId?: string | undefined;
    at?: number | undefined;
  },
  signal: AbortSignal,
) {
  const response = await api.lenses[":lensId"].result.$get(
    {
      param: { lensId: encodeURIComponent(lensId) },
      query: {
        ...(at === undefined ? {} : { at: at.toString() }),
        ...(nodeId === undefined ? {} : { node: nodeId }),
      },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Lens result request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value = (await response.json()) satisfies LensResultResponse;
  return lensResultResponseSchema.parse(value);
}

export async function readLensResults(
  {
    scope,
    nodeId,
    at,
    kinds,
  }: {
    scope: LensScope;
    nodeId?: string | undefined;
    at?: number | undefined;
    kinds?: readonly LensBlockKind[] | undefined;
  },
  signal: AbortSignal,
) {
  const response = await api["lens-results"].$get(
    {
      query: {
        scope,
        ...(at === undefined ? {} : { at: at.toString() }),
        ...(nodeId === undefined ? {} : { node: nodeId }),
        ...(kinds === undefined || kinds.length === 0
          ? {}
          : { kinds: kinds.join(",") }),
      },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Lens results request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value = (await response.json()) satisfies LensResultsCollection;
  const parsed = lensResultsCollectionSchema.parse(value);
  if (parsed.scope !== scope) {
    throw new SurfaceRequestError("Lens results response scope mismatch", {
      kind: "invalid",
    });
  }
  return parsed;
}

export async function readTimeline(
  {
    at,
    cursor,
    limit,
  }: { at?: number | undefined; cursor?: string | undefined; limit: number },
  signal: AbortSignal,
) {
  const response = await api.timeline.$get(
    { query: { at: at?.toString(), cursor, limit: limit.toString() } },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Timeline request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value = (await response.json()) satisfies RpcWireContract<
    ReturnType<typeof timelineSurfaceSchema.parse>
  >;
  return timelineSurfaceSchema.parse(value);
}

export async function readTimelineEvent(
  eventRef: string,
  at: number | undefined,
  signal: AbortSignal,
): Promise<TimelineEventDetailResponse> {
  const response = await api.timeline[":eventRef"].$get(
    {
      param: { eventRef: encodeURIComponent(eventRef) },
      query: at === undefined ? {} : { at: at.toString() },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new SurfaceRequestError("Timeline event request failed", {
      status: response.status,
      kind: "http",
    });
  }
  const value =
    (await response.json()) satisfies RpcWireContract<TimelineEventDetailResponse>;
  const parsed = timelineEventDetailResponseSchema.parse(value);
  if (parsed.eventRef !== eventRef) {
    throw new SurfaceRequestError(
      "Timeline event response does not match the requested reference",
      { kind: "invalid" },
    );
  }
  return parsed;
}

export async function unlockSession(
  candidate: string,
): Promise<"accepted" | "rejected" | "unavailable"> {
  try {
    const response = await api.session.$get(
      { query: {} },
      {
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          send(input, init, candidate),
      },
    );
    if (response.status === 401) return "rejected";
    if (response.status !== 204) return "unavailable";
    setToken(candidate);
    status.value = "unlocked";
    return "accepted";
  } catch {
    return "unavailable";
  }
}

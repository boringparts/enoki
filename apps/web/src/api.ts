import type { WebAppType } from "@enoki/api";
import {
  caseSurfaceSchema,
  checkHistorySchema,
  checkResultsCollectionSchema,
  checkUptimeDetailSchema,
  fallbackSeriesResponseSchema,
  lensDefinitionResponseSchema,
  lensResultResponseSchema,
  lensResultsCollectionSchema,
  nodeDirectoryWithStatusSchema,
  nodeSurfaceSchema,
  type CaseIndexWithIncludes,
  observedAtSchema,
  timelineSurfaceSchema,
  topologyWithStatusAndCheckLinksSchema,
  type CheckResultsCollection,
  type CheckUptimeDetail,
  type FallbackSeriesResponse,
  type LensBlockKind,
  type LensDefinitionResponse,
  type LensResultResponse,
  type LensResultsCollection,
  type LensScope,
  type NodeDirectoryList,
  type NodeDirectoryWithStatus,
  type NodeSurface,
  type TopologyGraph,
  type TopologyWithCheckLinks,
  type TopologyWithStatus,
  type TopologyWithStatusAndCheckLinks,
} from "@enoki/core";
import { hc } from "hono/client";
import type { JSONValue } from "hono/utils/types";
import { readonly, ref } from "vue";

const storageKey = "enoki.adminToken";
type SessionStatus = "checking" | "locked" | "unlocked" | "unavailable";
const status = ref<SessionStatus>("checking");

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
    { query: { at: at?.toString(), include: "status,checkLinks" } },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error("Topology request failed");
  }
  const value = (await response.json()) satisfies
    | TopologyGraph
    | TopologyWithStatus
    | TopologyWithCheckLinks
    | TopologyWithStatusAndCheckLinks;
  return topologyWithStatusAndCheckLinksSchema.parse(value);
}

export async function readFleet(at: number | undefined, signal: AbortSignal) {
  const response = await api.nodes.$get(
    { query: { at: at?.toString(), include: "status" } },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error("Fleet request failed");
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
    throw new Error("Node detail request failed");
  }
  const value = (await response.json()) satisfies RpcWireContract<NodeSurface>;
  return nodeSurfaceSchema.parse(value);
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
    throw new Error("Case request failed");
  }
  const value = (await response.json()) satisfies CaseIndexWithIncludes;
  return caseSurfaceSchema.parse(value);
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

export async function readCheckHistory(
  checkId: string,
  at: number | undefined,
  signal: AbortSignal,
) {
  const response = await api.checks[":checkId"].$get(
    {
      param: { checkId: encodeURIComponent(checkId) },
      query: { at: at?.toString() },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error("Check history request failed");
  }
  const value = (await response.json()) satisfies ReturnType<
    typeof checkHistorySchema.parse
  >;
  return checkHistorySchema.parse(value);
}

export async function readCheckUptime(
  checkId: string,
  at: number | undefined,
  signal: AbortSignal,
): Promise<CheckUptimeDetail> {
  const response = await api.checks[":checkId"].uptime.$get(
    {
      param: { checkId: encodeURIComponent(checkId) },
      query: { at: at?.toString() },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error("Check uptime request failed");
  }
  const value = (await response.json()) satisfies CheckUptimeDetail;
  return checkUptimeDetailSchema.parse(value);
}

export async function readCheckResults(
  {
    node,
    include,
  }: {
    node?: string | undefined;
    include?: readonly ("recent" | "uptime")[] | undefined;
  },
  at: number | undefined,
  signal: AbortSignal,
): Promise<CheckResultsCollection> {
  const response = await api["check-results"].$get(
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
    throw new Error("Check results request failed");
  }
  const value = (await response.json()) satisfies CheckResultsCollection;
  const parsed = checkResultsCollectionSchema.parse(value);
  if (
    include?.includes("recent") &&
    parsed.items.some((item) => item.recent === undefined)
  ) {
    throw new Error("Check results response missing requested recent field");
  }
  if (
    include?.includes("uptime") &&
    parsed.items.some((item) => item.uptime === undefined)
  ) {
    throw new Error("Check results response missing requested uptime field");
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
    throw new Error("Lens definition request failed");
  }
  const value = (await response.json()) satisfies LensDefinitionResponse;
  return lensDefinitionResponseSchema.parse(value);
}

export async function readLensResult(
  {
    lensId,
    nodeId,
    at,
    include,
  }: {
    lensId: string;
    nodeId?: string | undefined;
    at?: number | undefined;
    include?: "series" | undefined;
  },
  signal: AbortSignal,
) {
  const response = await api.lenses[":lensId"].result.$get(
    {
      param: { lensId: encodeURIComponent(lensId) },
      query: {
        ...(at === undefined ? {} : { at: at.toString() }),
        ...(nodeId === undefined ? {} : { node: nodeId }),
        ...(include === undefined ? {} : { include }),
      },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error("Lens result request failed");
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
    include,
  }: {
    scope: LensScope;
    nodeId?: string | undefined;
    at?: number | undefined;
    kinds?: readonly LensBlockKind[] | undefined;
    include?: readonly ("series" | "fallback")[] | undefined;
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
        ...(include === undefined || include.length === 0
          ? {}
          : { include: include.join(",") }),
      },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error("Lens results request failed");
  }
  const value = (await response.json()) satisfies LensResultsCollection;
  const parsed = lensResultsCollectionSchema.parse(value);
  if (parsed.scope !== scope) {
    throw new Error("Lens results response scope mismatch");
  }
  if (include?.includes("series") && parsed.series === undefined) {
    throw new Error("Lens results response missing requested series field");
  }
  if (include?.includes("fallback") && parsed.fallbackMetrics === undefined) {
    throw new Error("Lens results response missing requested fallback field");
  }
  return parsed;
}

export async function readFallbackSeries(
  {
    scope,
    nodeId,
    at,
  }: {
    scope: LensScope;
    nodeId?: string | undefined;
    at?: number | undefined;
  },
  signal: AbortSignal,
) {
  const response = await api["fallback-series"].$get(
    {
      query: {
        scope,
        ...(at === undefined ? {} : { at: at.toString() }),
        ...(nodeId === undefined ? {} : { node: nodeId }),
      },
    },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error("Fallback series request failed");
  }
  const value = (await response.json()) satisfies FallbackSeriesResponse;
  return fallbackSeriesResponseSchema.parse(value);
}

export async function readTimeline(
  at: number | undefined,
  signal: AbortSignal,
) {
  const response = await api.timeline.$get(
    { query: { at: at?.toString() } },
    { init: { signal } },
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new Error("Timeline request failed");
  }
  const value = (await response.json()) satisfies RpcWireContract<
    ReturnType<typeof timelineSurfaceSchema.parse>
  >;
  return timelineSurfaceSchema.parse(value);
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

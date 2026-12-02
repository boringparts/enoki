import type { WebAppType } from "@enoki/api";
import type {
  caseSurfaceSchema,
  FleetSurface,
  GlobalSurface,
  NodeSurface,
  TopologySurface,
  checkHistorySchema,
  timelineSurfaceSchema,
} from "@enoki/core";
import type { hc } from "hono/client";

// Checked by vue-tsc against the API package's built declarations.
export async function readCases(client: ReturnType<typeof hc<WebAppType>>) {
  const session = await client.api.session.$get({ query: {} });
  session.status satisfies 204 | 400 | 401 | 500;
  if (session.status === 401) (await session.json()).code satisfies string;

  const result = await client.api.cases.$get({ query: { node: "n", at: "0" } });
  result.status satisfies 200 | 400 | 401 | 500 | 503;
  if (result.status === 200)
    (await result.json()) satisfies ReturnType<typeof caseSurfaceSchema.parse>;

  // @ts-expect-error Session checks accept no query fields.
  await client.api.session.$get({ query: { at: "0" } });
  // @ts-expect-error The node filter is named node.
  await client.api.cases.$get({ query: { nodde: "n" } });
  // @ts-expect-error Case writes are outside the Web read contract.
  await client.api.cases.$post({});
}

export async function readFleetSurfaces(
  client: ReturnType<typeof hc<WebAppType>>,
) {
  const global = await client.api.global.$get({ query: { at: "0" } });
  global.status satisfies 200 | 400 | 401 | 500 | 503;
  if (global.status === 200) {
    const surface = (await global.json()) satisfies GlobalSurface;
    surface.blocks satisfies GlobalSurface["blocks"];
  }

  const fleet = await client.api.nodes.$get({ query: {} });
  fleet.status satisfies 200 | 400 | 401 | 500 | 503;
  if (fleet.status === 200) {
    const surface = (await fleet.json()) satisfies FleetSurface;
    // @ts-expect-error Only the global surface has its own blocks.
    void surface.blocks;
  }
}

export async function readTopologyAndNode(
  client: ReturnType<typeof hc<WebAppType>>,
) {
  const topology = await client.api.topology.$get({ query: { at: "0" } });
  topology.status satisfies 200 | 400 | 401 | 500 | 503;
  if (topology.status === 200)
    (await topology.json()) satisfies TopologySurface;

  const detail = await client.api.nodes[":nodeId"].$get({
    param: { nodeId: "n1" },
    query: { at: "0" },
  });
  detail.status satisfies 200 | 400 | 401 | 404 | 500 | 503;
  if (detail.status === 200) (await detail.json()) satisfies NodeSurface;
  if (detail.status === 404) (await detail.json()).code satisfies string;
  await client.api.nodes[":nodeId"].$get({
    // @ts-expect-error The node path parameter is named nodeId.
    param: { nodeID: "n1" },
    query: {},
  });
}

export async function readHistory(client: ReturnType<typeof hc<WebAppType>>) {
  const check = await client.api.checks[":checkId"].$get({
    param: { checkId: "load" },
    query: { at: "0" },
  });
  check.status satisfies 200 | 400 | 401 | 404 | 500 | 503;
  if (check.status === 200)
    (await check.json()) satisfies ReturnType<typeof checkHistorySchema.parse>;
  if (check.status === 404) (await check.json()).code satisfies string;
  await client.api.checks[":checkId"].$get({
    // @ts-expect-error The path parameter is named checkId.
    param: { id: "load" },
    query: {},
  });

  const timeline = await client.api.timeline.$get({
    query: { at: "0", from: "-1", limit: "100" },
  });
  timeline.status satisfies 200 | 400 | 401 | 500 | 503;
  if (timeline.status === 200)
    (await timeline.json()) satisfies ReturnType<
      typeof timelineSurfaceSchema.parse
    >;
  // @ts-expect-error Timeline windows start at from.
  await client.api.timeline.$get({ query: { since: "0" } });
}

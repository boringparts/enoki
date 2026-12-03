import type { WebAppType } from "@enoki/api";
import type {
  caseSurfaceSchema,
  CheckCatalogResponse,
  CheckDefinitionResponse,
  CheckResultResponse,
  CheckRevisionResponse,
  FallbackSeriesResponse,
  FleetSurface,
  GlobalSurface,
  LensCatalogResponse,
  LensDefinitionResponse,
  LensResultResponse,
  LensResultsCollection,
  MetricPointResponse,
  MetricSampleResponse,
  MetricWindow,
  NodeMetricsResponse,
  NodeSurface,
  TopologySurface,
  checkHistorySchema,
  timelineSurfaceSchema,
} from "@enoki/core";
import type { hc } from "hono/client";
import { expectTypeOf } from "vitest";

// Checked by vue-tsc against the API package's built declarations.
export async function readCases(client: ReturnType<typeof hc<WebAppType>>) {
  const session = await client.api.session.$get({ query: {} });
  expectTypeOf(session.status).toEqualTypeOf<204 | 400 | 401 | 500>();
  if (session.status === 401) (await session.json()).code satisfies string;

  const result = await client.api.cases.$get({ query: { node: "n", at: "0" } });
  expectTypeOf(result.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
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
  expectTypeOf(global.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (global.status === 200) {
    const surface = (await global.json()) satisfies GlobalSurface;
    surface.blocks satisfies GlobalSurface["blocks"];
  }

  const fleet = await client.api.nodes.$get({ query: {} });
  expectTypeOf(fleet.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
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
  expectTypeOf(topology.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (topology.status === 200)
    (await topology.json()) satisfies TopologySurface;

  const detail = await client.api.nodes[":nodeId"].$get({
    param: { nodeId: "n1" },
    query: { at: "0" },
  });
  expectTypeOf(detail.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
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
  expectTypeOf(check.status).toEqualTypeOf<200 | 400 | 401 | 404 | 500 | 503>();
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
  expectTypeOf(timeline.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (timeline.status === 200)
    (await timeline.json()) satisfies ReturnType<
      typeof timelineSurfaceSchema.parse
    >;
  // @ts-expect-error Timeline windows start at from.
  await client.api.timeline.$get({ query: { since: "0" } });
}

export async function readLenses(client: ReturnType<typeof hc<WebAppType>>) {
  const catalog = await client.api.lenses.$get({ query: { scope: "global" } });
  expectTypeOf(catalog.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (catalog.status === 200)
    (await catalog.json()) satisfies LensCatalogResponse;
  // @ts-expect-error Lens catalog filters only by scope.
  await client.api.lenses.$get({ query: { at: "0" } });

  const definition = await client.api.lenses[":lensId"].$get({
    param: { lensId: "router-flash" },
    query: {},
  });
  expectTypeOf(definition.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (definition.status === 200)
    (await definition.json()) satisfies LensDefinitionResponse;
  await client.api.lenses[":lensId"].$get({
    param: { lensId: "x" },
    // @ts-expect-error Lens definitions accept no query fields.
    query: { at: "0" },
  });

  const result = await client.api.lenses[":lensId"].result.$get({
    param: { lensId: "router-flash" },
    query: { at: "0", include: "series" },
  });
  expectTypeOf(result.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (result.status === 200) (await result.json()) satisfies LensResultResponse;

  const batch = await client.api["lens-results"].$get({
    query: {
      at: "0",
      scope: "node",
      node: "n1",
      kinds: "meter,stat",
      include: "series,fallback",
    },
  });
  expectTypeOf(batch.status).toEqualTypeOf<200 | 400 | 401 | 404 | 500 | 503>();
  if (batch.status === 200)
    (await batch.json()) satisfies LensResultsCollection;
  await client.api["lens-results"].$get({
    // @ts-expect-error Batch lens results reject unknown query fields.
    query: { scope: "global", typo: "1" },
  });

  const fallback = await client.api["fallback-series"].$get({
    query: { at: "0", scope: "global" },
  });
  expectTypeOf(fallback.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (fallback.status === 200)
    (await fallback.json()) satisfies FallbackSeriesResponse;
  await client.api["fallback-series"].$get({
    // @ts-expect-error Fallback series does not accept include.
    query: { scope: "global", include: "series" },
  });
}

export async function readMetrics(client: ReturnType<typeof hc<WebAppType>>) {
  const catalog = await client.api.nodes[":nodeId"].metrics.$get({
    param: { nodeId: "n1" },
    query: { at: "0" },
  });
  expectTypeOf(catalog.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (catalog.status === 200)
    (await catalog.json()) satisfies NodeMetricsResponse;

  const window = await client.api.nodes[":nodeId"].metrics[":key"].$get({
    param: { nodeId: "n1", key: "sys.load_1m" },
    query: { at: "0", from: "0", view: "chart" },
  });
  expectTypeOf(window.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (window.status === 200) (await window.json()) satisfies MetricWindow;

  const point = await client.api.nodes[":nodeId"].metrics[":key"].value.$get({
    param: { nodeId: "n1", key: "sys.load_1m" },
    query: { at: "0" },
  });
  expectTypeOf(point.status).toEqualTypeOf<200 | 400 | 401 | 404 | 500 | 503>();
  if (point.status === 200) (await point.json()) satisfies MetricPointResponse;

  const sample = await client.api.nodes[":nodeId"].metrics[":key"].samples[
    ":sampleRef"
  ].$get({
    param: { nodeId: "n1", key: "sys.load_1m", sampleRef: "ms_abc" },
    query: {},
  });
  expectTypeOf(sample.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (sample.status === 200)
    (await sample.json()) satisfies MetricSampleResponse;

  await client.api.nodes[":nodeId"].metrics[":key"].samples[":sampleRef"].$get({
    param: { nodeId: "n1", key: "sys.load_1m", sampleRef: "ms_abc" },
    // @ts-expect-error Sample reads accept no query parameters.
    query: { at: "0" },
  });
}

export async function readSingleChecks(
  client: ReturnType<typeof hc<WebAppType>>,
) {
  const catalog = await client.api.checks.$get({
    query: { at: "0", node: "n1" },
  });
  expectTypeOf(catalog.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (catalog.status === 200)
    (await catalog.json()) satisfies CheckCatalogResponse;
  // @ts-expect-error Checks catalog only accepts at and node.
  await client.api.checks.$get({ query: { typo: "1" } });

  const definition = await client.api.checks[":checkId"].definition.$get({
    param: { checkId: "load" },
    query: { at: "0" },
  });
  expectTypeOf(definition.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (definition.status === 200)
    (await definition.json()) satisfies CheckDefinitionResponse;
  await client.api.checks[":checkId"].definition.$get({
    param: { checkId: "load" },
    // @ts-expect-error Check definition accepts only at.
    query: { node: "n1" },
  });

  const revision = await client.api.checks[":checkId"].revisions[
    ":revisionId"
  ].$get({
    param: { checkId: "load", revisionId: "1" },
    query: {},
  });
  expectTypeOf(revision.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (revision.status === 200)
    (await revision.json()) satisfies CheckRevisionResponse;
  await client.api.checks[":checkId"].revisions[":revisionId"].$get({
    param: { checkId: "load", revisionId: "1" },
    // @ts-expect-error Specific revisions accept no query parameters.
    query: { at: "0" },
  });

  const result = await client.api.checks[":checkId"].result.$get({
    param: { checkId: "load" },
    query: { at: "0" },
  });
  expectTypeOf(result.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (result.status === 200)
    (await result.json()) satisfies CheckResultResponse;
  await client.api.checks[":checkId"].result.$get({
    param: { checkId: "load" },
    // @ts-expect-error Single check result accepts only at.
    query: { node: "n1" },
  });
}

export function excludedRoutes(client: ReturnType<typeof hc<WebAppType>>) {
  // @ts-expect-error Workspace pushes are restricted to workspace clients.
  void client.api.workspace.push.$post;
  // @ts-expect-error Ingestion belongs to the edge agent.
  void client.api.ingest.$post;
  // @ts-expect-error The Web client cannot issue credentials.
  void client.api["edge-tokens"].$post;
  // @ts-expect-error The anonymous health check is outside the Web contract.
  void client.api.health.$get;
}

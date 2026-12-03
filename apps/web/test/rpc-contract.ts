import type { WebAppType } from "@enoki/api";
import type {
  CaseEntriesResponse,
  CaseEntryDetail,
  CaseFile,
  CaseIndexList,
  CaseIndexWithIncludes,
  CheckCatalogResponse,
  CheckDefinitionResponse,
  CheckEvaluationsResponse,
  CheckResultResponse,
  CheckRevisionResponse,
  FleetSurface,
  GlobalSurface,
  Guardrail,
  LensCatalogResponse,
  LensDefinitionResponse,
  LensResultResponse,
  MetricPointResponse,
  MetricSampleResponse,
  MetricWindow,
  NodeMetricsResponse,
  NodeSurface,
  RecordedCheckEvaluation,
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
  if (result.status === 200) (await result.json()) satisfies CaseIndexList;

  const expanded = await client.api.cases.$get({
    query: { node: "n", at: "0", include: "entries,resolution" },
  });
  expectTypeOf(expanded.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (expanded.status === 200)
    (await expanded.json()) satisfies CaseIndexWithIncludes;

  const singleCase = await client.api.cases[":caseId"].$get({
    param: { caseId: "c1" },
    query: { at: "0" },
  });
  expectTypeOf(singleCase.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (singleCase.status === 200) (await singleCase.json()) satisfies CaseFile;

  const caseEntries = await client.api.cases[":caseId"].entries.$get({
    param: { caseId: "c1" },
    query: { at: "10", from: "0", limit: "20", cursor: "cek_abc" },
  });
  expectTypeOf(caseEntries.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (caseEntries.status === 200)
    (await caseEntries.json()) satisfies CaseEntriesResponse;

  const caseEntry = await client.api.cases[":caseId"].entries[":entryId"].$get({
    param: { caseId: "c1", entryId: "entry-1" },
    query: {},
  });
  expectTypeOf(caseEntry.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (caseEntry.status === 200)
    (await caseEntry.json()) satisfies CaseEntryDetail;

  const guardrail = await client.api.nodes[":nodeId"].guardrail.$get({
    param: { nodeId: "n1" },
    query: { at: "0" },
  });
  expectTypeOf(guardrail.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (guardrail.status === 200) (await guardrail.json()) satisfies Guardrail;

  // @ts-expect-error Session checks accept no query fields.
  await client.api.session.$get({ query: { at: "0" } });
  // @ts-expect-error The node filter is named node.
  await client.api.cases.$get({ query: { nodde: "n" } });
  await client.api.cases[":caseId"].entries[":entryId"].$get({
    param: { caseId: "c1", entryId: "entry-1" },
    // @ts-expect-error Single case entry reads accept no query fields.
    query: { at: "0" },
  });
  // @ts-expect-error Case writes are outside the Web read contract.
  await client.api.cases.$post({});
  // @ts-expect-error Guardrail writes are outside the Web read contract.
  await client.api.nodes[":nodeId"].guardrail.$put({});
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

  const evaluations = await client.api.checks[":checkId"].evaluations.$get({
    param: { checkId: "load" },
    query: { at: "10", from: "0", limit: "25", cursor: "cec_abc" },
  });
  expectTypeOf(evaluations.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (evaluations.status === 200)
    (await evaluations.json()) satisfies CheckEvaluationsResponse;
  await client.api.checks[":checkId"].evaluations.$get({
    param: { checkId: "load" },
    // @ts-expect-error Evaluation list accepts only at, from, limit, and cursor.
    query: { node: "n1" },
  });

  const evaluation = await client.api.checks[":checkId"].evaluations[
    ":evaluationId"
  ].$get({
    param: { checkId: "load", evaluationId: "ce_abc" },
    query: {},
  });
  expectTypeOf(evaluation.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (evaluation.status === 200)
    (await evaluation.json()) satisfies RecordedCheckEvaluation;
  await client.api.checks[":checkId"].evaluations[":evaluationId"].$get({
    param: { checkId: "load", evaluationId: "ce_abc" },
    // @ts-expect-error Single evaluation reads accept no query parameters.
    query: { at: "0" },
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

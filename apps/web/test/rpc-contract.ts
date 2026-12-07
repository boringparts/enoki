import type { WebAppType } from "@enoki/api";
import type {
  ActiveAlertsResponse,
  AddressOwnerResponse,
  AlertDefinitionResponse,
  AlertRevisionResponse,
  AttributeObservationDetailResponse,
  AttributeObservationsResponse,
  AttributeRevisionDetailResponse,
  AttributeRevisionsResponse,
  BriefSurface,
  CaseEntriesResponse,
  CaseEntryDetail,
  CaseIndexList,
  CaseIndexWithIncludes,
  CaseRecord,
  EdgeTokenListResponse,
  EdgeTokenSummary,
  Guardrail,
  LensCatalogResponse,
  LensDefinitionResponse,
  LensResultResponse,
  LensResultsCollection,
  MetricPointResponse,
  MetricSampleResponse,
  MetricWindow,
  MetricWindowSurface,
  NodeAddressesResponse,
  NodeAttributesCatalog,
  NodeAttributeValueResponse,
  NodeDirectoryList,
  NodeDirectoryWithStatus,
  NodeIdentityResponse,
  NodeMetricsResponse,
  NodeStatusConflicts,
  NodeStatusFull,
  NodeStatusIndicator,
  NodeStatusOnline,
  NodeSurface,
  NotificationSinkResponse,
  ProbeAvailabilityDetail,
  ProbeCatalogResponse,
  ProbeDefinitionResponse,
  ProbeEvaluationsResponse,
  ProbeHistoryResponse,
  ProbeResultResponse,
  ProbeResultsCollection,
  ProbeRevisionResponse,
  RecordedProbeEvaluation,
  TimelineEventDetailResponse,
  TopologyClaimsResponse,
  TopologyGraph,
  TopologyLinkDetailResponse,
  TopologyLinksResponse,
  TopologyScopeDetail,
  TopologyScopesResponse,
  TopologyWithProbeLinks,
  TopologyWithStatus,
  TopologyWithStatusAndProbeLinks,
} from "@enoki/core";
import {
  activeAlertsResponseSchema,
  alertDefinitionResponseSchema,
  alertRevisionResponseSchema,
  lensDefinitionResponseSchema,
  lensResultResponseSchema,
  lensResultsCollectionSchema,
  metricWindowSurfaceSchema,
  nodeDirectoryWithStatusSchema,
  nodeMetricsResponseSchema,
  nodeSurfaceSchema,
  probeAvailabilityDetailSchema,
  probeCatalogResponseSchema,
  probeDefinitionResponseSchema,
  probeEvaluationsResponseSchema,
  probeHistoryResponseSchema,
  probeResultResponseSchema,
  probeResultsCollectionSchema,
  probeRevisionResponseSchema,
  recordedProbeEvaluationSchema,
  timelineEventDetailResponseSchema,
  timelineSurfaceSchema,
  topologyWithStatusAndProbeLinksSchema,
} from "@enoki/core";
import type { hc } from "hono/client";
import { expectTypeOf } from "vitest";

import { parseCaseSurface, type RpcWireContract } from "../src/state/api.ts";

type ResponseSchema = { parse(value: unknown): unknown };

const responseSchemas: readonly (readonly [RegExp, ResponseSchema])[] = [
  [/^\/api\/topology$/u, topologyWithStatusAndProbeLinksSchema],
  [/^\/api\/nodes$/u, nodeDirectoryWithStatusSchema],
  [/^\/api\/nodes\/[^/]+$/u, nodeSurfaceSchema],
  [/^\/api\/nodes\/[^/]+\/metrics$/u, nodeMetricsResponseSchema],
  [/^\/api\/nodes\/[^/]+\/metrics\/[^/]+$/u, metricWindowSurfaceSchema],
  [/^\/api\/cases$/u, { parse: parseCaseSurface }],
  [/^\/api\/alerts$/u, activeAlertsResponseSchema],
  [/^\/api\/alerts\/[^/]+\/definition$/u, alertDefinitionResponseSchema],
  [/^\/api\/alerts\/[^/]+\/revisions\/[^/]+$/u, alertRevisionResponseSchema],
  [/^\/api\/probes$/u, probeCatalogResponseSchema],
  [/^\/api\/probes\/[^/]+\/definition$/u, probeDefinitionResponseSchema],
  [/^\/api\/probes\/[^/]+\/revisions\/[^/]+$/u, probeRevisionResponseSchema],
  [/^\/api\/probes\/[^/]+\/result$/u, probeResultResponseSchema],
  [
    /^\/api\/probes\/[^/]+\/evaluations\/[^/]+$/u,
    recordedProbeEvaluationSchema,
  ],
  [/^\/api\/probes\/[^/]+\/evaluations$/u, probeEvaluationsResponseSchema],
  [/^\/api\/probes\/[^/]+\/availability$/u, probeAvailabilityDetailSchema],
  [/^\/api\/probes\/[^/]+$/u, probeHistoryResponseSchema],
  [/^\/api\/probe-results$/u, probeResultsCollectionSchema],
  [/^\/api\/lenses\/[^/]+$/u, lensDefinitionResponseSchema],
  [/^\/api\/lenses\/[^/]+\/result$/u, lensResultResponseSchema],
  [/^\/api\/lens-results$/u, lensResultsCollectionSchema],
  [/^\/api\/timeline$/u, timelineSurfaceSchema],
  [/^\/api\/timeline\/[^/]+$/u, timelineEventDetailResponseSchema],
];

/** Shared response schema for a Web API path, or undefined when the path is read-only metadata. */
export function responseSchemaFor(
  pathname: string,
): ResponseSchema | undefined {
  return responseSchemas.find(([pattern]) => pattern.test(pathname))?.[1];
}

/** Lens definitions and pinned rule revisions accept no observation time; every other Web read forwards one. */
export function requireObservationAt(pathname: string): boolean {
  return (
    pathname !== "/api/session" &&
    !/^\/api\/lenses\/[^/]+$/u.test(pathname) &&
    !/^\/api\/(?:alerts|probes)\/[^/]+\/revisions\/[^/]+$/u.test(pathname)
  );
}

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
  if (singleCase.status === 200) (await singleCase.json()) satisfies CaseRecord;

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

export async function readNodeDirectorySurfaces(
  client: ReturnType<typeof hc<WebAppType>>,
) {
  const directoryResponse = await client.api.nodes.$get({ query: {} });
  expectTypeOf(directoryResponse.status).toEqualTypeOf<
    200 | 400 | 401 | 500 | 503
  >();
  if (directoryResponse.status === 200) {
    const directory = (await directoryResponse.json()) satisfies
      | NodeDirectoryList
      | NodeDirectoryWithStatus;
    void directory;
  }

  const directoryWithStatus = await client.api.nodes.$get({
    query: { at: "0", include: "status" },
  });
  if (directoryWithStatus.status === 200)
    (await directoryWithStatus.json()) satisfies
      | NodeDirectoryList
      | NodeDirectoryWithStatus;

  const brief = await client.api.brief.$get({
    query: { at: "0", includeHost: "false" },
  });
  expectTypeOf(brief.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (brief.status === 200) (await brief.json()) satisfies BriefSurface;
  // @ts-expect-error Brief rejects unknown query fields.
  await client.api.brief.$get({ query: { includeAll: "true" } });
}

export async function readTopologyAndNode(
  client: ReturnType<typeof hc<WebAppType>>,
) {
  const topology = await client.api.topology.$get({
    query: { at: "0", include: "status,probeLinks" },
  });
  expectTypeOf(topology.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (topology.status === 200) {
    (await topology.json()) satisfies
      | TopologyGraph
      | TopologyWithStatus
      | TopologyWithProbeLinks
      | TopologyWithStatusAndProbeLinks;
  }

  const detail = await client.api.nodes[":nodeId"].$get({
    param: { nodeId: "n1" },
    query: { at: "0" },
  });
  expectTypeOf(detail.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (detail.status === 200)
    (await detail.json()) satisfies RpcWireContract<NodeSurface>;
  if (detail.status === 404) (await detail.json()).code satisfies string;
  await client.api.nodes[":nodeId"].$get({
    // @ts-expect-error The node path parameter is named nodeId.
    param: { nodeID: "n1" },
    query: {},
  });

  const status = await client.api.nodes[":nodeId"].status.$get({
    param: { nodeId: "n1" },
    query: { at: "0", part: "indicator" },
  });
  expectTypeOf(status.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (status.status === 200) {
    (await status.json()) satisfies
      | NodeStatusFull
      | NodeStatusOnline
      | NodeStatusConflicts
      | NodeStatusIndicator
      | { nodeId: string; at: number };
  }
  await client.api.nodes[":nodeId"].status.$get({
    param: { nodeId: "n1" },
    // @ts-expect-error Node status accepts only at and part.
    query: { scope: "online" },
  });
}

export async function readHistory(client: ReturnType<typeof hc<WebAppType>>) {
  const timeline = await client.api.timeline.$get({
    query: {
      at: "0",
      from: "-1",
      limit: "100",
      cursor: "tc_abc",
      kind: "attributeRevision",
      node: "n1",
      alert: "disk-usage",
    },
  });
  expectTypeOf(timeline.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (timeline.status === 200)
    (await timeline.json()) satisfies RpcWireContract<
      ReturnType<typeof timelineSurfaceSchema.parse>
    >;
  // @ts-expect-error Timeline windows start at from.
  await client.api.timeline.$get({ query: { since: "0" } });

  const timelineEvent = await client.api.timeline[":eventRef"].$get({
    param: { eventRef: "alert-transition-1" },
    query: { at: "0" },
  });
  expectTypeOf(timelineEvent.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (timelineEvent.status === 200)
    (await timelineEvent.json()) satisfies RpcWireContract<TimelineEventDetailResponse>;
  await client.api.timeline[":eventRef"].$get({
    param: { eventRef: "alert-transition-1" },
    // @ts-expect-error Timeline event detail accepts only at.
    query: { kind: "transitionEvent" },
  });
}

export async function readAttributes(
  client: ReturnType<typeof hc<WebAppType>>,
) {
  const catalog = await client.api.nodes[":nodeId"].attributes.$get({
    param: { nodeId: "n1" },
    query: { at: "0" },
  });
  expectTypeOf(catalog.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (catalog.status === 200)
    (await catalog.json()) satisfies NodeAttributesCatalog;
  await client.api.nodes[":nodeId"].attributes.$get({
    param: { nodeId: "n1" },
    // @ts-expect-error Attribute key catalog accepts only at.
    query: { from: "0" },
  });

  const value = await client.api.nodes[":nodeId"].attributes[":key"].$get({
    param: { nodeId: "n1", key: "sys.name" },
    query: { at: "0" },
  });
  expectTypeOf(value.status).toEqualTypeOf<200 | 400 | 401 | 404 | 500 | 503>();
  if (value.status === 200)
    (await value.json()) satisfies NodeAttributeValueResponse;
  await client.api.nodes[":nodeId"].attributes[":key"].$get({
    param: { nodeId: "n1", key: "sys.name" },
    // @ts-expect-error Single attribute value accepts only at.
    query: { limit: "10" },
  });

  const observations = await client.api.nodes[":nodeId"].attributes[
    ":key"
  ].observations.$get({
    param: { nodeId: "n1", key: "sys.name" },
    query: { at: "0", from: "0", limit: "10", cursor: "aoc_abc" },
  });
  expectTypeOf(observations.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (observations.status === 200)
    (await observations.json()) satisfies AttributeObservationsResponse;
  await client.api.nodes[":nodeId"].attributes[":key"].observations.$get({
    param: { nodeId: "n1", key: "sys.name" },
    // @ts-expect-error Attribute observations do not accept kind.
    query: { kind: "self" },
  });

  const observation = await client.api.nodes[":nodeId"].attributes[
    ":key"
  ].observations[":observationRef"].$get({
    param: { nodeId: "n1", key: "sys.name", observationRef: "ao_abc" },
    query: {},
  });
  expectTypeOf(observation.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (observation.status === 200)
    (await observation.json()) satisfies AttributeObservationDetailResponse;
  await client.api.nodes[":nodeId"].attributes[":key"].observations[
    ":observationRef"
  ].$get({
    param: { nodeId: "n1", key: "sys.name", observationRef: "ao_abc" },
    // @ts-expect-error Single observation reads accept no query parameters.
    query: { at: "0" },
  });

  const revisions = await client.api.nodes[":nodeId"].attributes[
    ":key"
  ].revisions.$get({
    param: { nodeId: "n1", key: "sys.name" },
    query: { at: "0", from: "0", limit: "10", cursor: "arc_abc" },
  });
  expectTypeOf(revisions.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (revisions.status === 200)
    (await revisions.json()) satisfies AttributeRevisionsResponse;

  const revision = await client.api.nodes[":nodeId"].attributes[
    ":key"
  ].revisions[":revisionRef"].$get({
    param: { nodeId: "n1", key: "sys.name", revisionRef: "ar_abc" },
    query: { at: "0" },
  });
  expectTypeOf(revision.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (revision.status === 200)
    (await revision.json()) satisfies AttributeRevisionDetailResponse;
  await client.api.nodes[":nodeId"].attributes[":key"].revisions[
    ":revisionRef"
  ].$get({
    param: { nodeId: "n1", key: "sys.name", revisionRef: "ar_abc" },
    // @ts-expect-error Single revision reads accept only at.
    query: { from: "0" },
  });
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
    query: { at: "0" },
  });
  expectTypeOf(result.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (result.status === 200) (await result.json()) satisfies LensResultResponse;
  await client.api.lenses[":lensId"].result.$get({
    param: { lensId: "router-flash" },
    // @ts-expect-error Single-track lens results do not accept include.
    query: { at: "0", include: "series" },
  });

  const batch = await client.api["lens-results"].$get({
    query: {
      at: "0",
      scope: "node",
      node: "n1",
      kinds: "meter,stat",
    },
  });
  expectTypeOf(batch.status).toEqualTypeOf<200 | 400 | 401 | 404 | 500 | 503>();
  if (batch.status === 200)
    (await batch.json()) satisfies LensResultsCollection;
  await client.api["lens-results"].$get({
    // @ts-expect-error Single-track batch lens results reject include.
    query: { scope: "global", include: "series,fallback" },
  });
  await client.api["lens-results"].$get({
    // @ts-expect-error Batch lens results reject unknown query fields.
    query: { scope: "global", typo: "1" },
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
  if (window.status === 200)
    (await window.json()) satisfies MetricWindow | MetricWindowSurface;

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

export async function readProbesAndAlerts(
  client: ReturnType<typeof hc<WebAppType>>,
) {
  const alerts = await client.api.alerts.$get({
    query: { at: "0", severity: "critical", node: "n1" },
  });
  expectTypeOf(alerts.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (alerts.status === 200)
    (await alerts.json()) satisfies ActiveAlertsResponse;
  // @ts-expect-error Alerts list accepts only at, severity, and node.
  await client.api.alerts.$get({ query: { typo: "1" } });

  const alertDefinition = await client.api.alerts[":alertId"].definition.$get({
    param: { alertId: "disk-usage" },
    query: { at: "0" },
  });
  expectTypeOf(alertDefinition.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (alertDefinition.status === 200)
    (await alertDefinition.json()) satisfies AlertDefinitionResponse;
  await client.api.alerts[":alertId"].definition.$get({
    param: { alertId: "disk-usage" },
    // @ts-expect-error Alert definition accepts only at.
    query: { node: "n1" },
  });

  const alertRevision = await client.api.alerts[":alertId"].revisions[
    ":revisionId"
  ].$get({
    param: { alertId: "disk-usage", revisionId: "1" },
    query: {},
  });
  expectTypeOf(alertRevision.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (alertRevision.status === 200)
    (await alertRevision.json()) satisfies AlertRevisionResponse;
  await client.api.alerts[":alertId"].revisions[":revisionId"].$get({
    param: { alertId: "disk-usage", revisionId: "1" },
    // @ts-expect-error Specific alert revisions accept no query parameters.
    query: { at: "0" },
  });

  const catalog = await client.api.probes.$get({
    query: { at: "0", node: "n1" },
  });
  expectTypeOf(catalog.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (catalog.status === 200)
    (await catalog.json()) satisfies ProbeCatalogResponse;
  // @ts-expect-error Probe catalog only accepts at and node.
  await client.api.probes.$get({ query: { typo: "1" } });

  const history = await client.api.probes[":probeId"].$get({
    param: { probeId: "dns" },
    query: { at: "0" },
  });
  expectTypeOf(history.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (history.status === 200)
    (await history.json()) satisfies ProbeHistoryResponse;

  const definition = await client.api.probes[":probeId"].definition.$get({
    param: { probeId: "dns" },
    query: { at: "0" },
  });
  expectTypeOf(definition.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (definition.status === 200)
    (await definition.json()) satisfies ProbeDefinitionResponse;
  await client.api.probes[":probeId"].definition.$get({
    param: { probeId: "dns" },
    // @ts-expect-error Probe definition accepts only at.
    query: { node: "n1" },
  });

  const revision = await client.api.probes[":probeId"].revisions[
    ":revisionId"
  ].$get({
    param: { probeId: "dns", revisionId: "1" },
    query: {},
  });
  expectTypeOf(revision.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (revision.status === 200)
    (await revision.json()) satisfies ProbeRevisionResponse;
  await client.api.probes[":probeId"].revisions[":revisionId"].$get({
    param: { probeId: "dns", revisionId: "1" },
    // @ts-expect-error Specific probe revisions accept no query parameters.
    query: { at: "0" },
  });

  const result = await client.api.probes[":probeId"].result.$get({
    param: { probeId: "dns" },
    query: { at: "0", include: "recent,availability" },
  });
  expectTypeOf(result.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (result.status === 200)
    (await result.json()) satisfies ProbeResultResponse;
  await client.api.probes[":probeId"].result.$get({
    param: { probeId: "dns" },
    // @ts-expect-error Single probe result accepts only at and include.
    query: { node: "n1" },
  });

  const evaluations = await client.api.probes[":probeId"].evaluations.$get({
    param: { probeId: "dns" },
    query: { at: "10", from: "0", limit: "25", cursor: "pec_abc" },
  });
  expectTypeOf(evaluations.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (evaluations.status === 200)
    (await evaluations.json()) satisfies ProbeEvaluationsResponse;
  await client.api.probes[":probeId"].evaluations.$get({
    param: { probeId: "dns" },
    // @ts-expect-error Probe evaluations accept only at, from, limit, and cursor.
    query: { node: "n1" },
  });

  const evaluation = await client.api.probes[":probeId"].evaluations[
    ":evaluationId"
  ].$get({
    param: { probeId: "dns", evaluationId: "pe_abc" },
    query: {},
  });
  expectTypeOf(evaluation.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (evaluation.status === 200)
    (await evaluation.json()) satisfies RecordedProbeEvaluation;
  await client.api.probes[":probeId"].evaluations[":evaluationId"].$get({
    param: { probeId: "dns", evaluationId: "pe_abc" },
    // @ts-expect-error Single probe evaluation reads accept no query parameters.
    query: { at: "0" },
  });

  const availability = await client.api.probes[":probeId"].availability.$get({
    param: { probeId: "dns" },
    query: { at: "0" },
  });
  expectTypeOf(availability.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (availability.status === 200)
    (await availability.json()) satisfies ProbeAvailabilityDetail;
  await client.api.probes[":probeId"].availability.$get({
    param: { probeId: "dns" },
    // @ts-expect-error Probe availability accepts only at.
    query: { node: "n1" },
  });

  const results = await client.api["probe-results"].$get({
    query: { at: "0", node: "n1", include: "recent,availability" },
  });
  expectTypeOf(results.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (results.status === 200)
    (await results.json()) satisfies ProbeResultsCollection;
  // @ts-expect-error Probe results collection only accepts at, node, and include.
  await client.api["probe-results"].$get({ query: { typo: "1" } });
}

export async function readOpsAndCredentials(
  client: ReturnType<typeof hc<WebAppType>>,
) {
  const tokens = await client.api["edge-tokens"].$get({ query: {} });
  expectTypeOf(tokens.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (tokens.status === 200)
    (await tokens.json()) satisfies EdgeTokenListResponse;
  // @ts-expect-error Edge token list accepts no query parameters.
  await client.api["edge-tokens"].$get({ query: { at: "0" } });

  const token = await client.api["edge-tokens"][":observerId"].$get({
    param: { observerId: "router" },
    query: {},
  });
  expectTypeOf(token.status).toEqualTypeOf<200 | 400 | 401 | 404 | 500 | 503>();
  if (token.status === 200) (await token.json()) satisfies EdgeTokenSummary;
  if (token.status === 404) (await token.json()).code satisfies string;
  await client.api["edge-tokens"][":observerId"].$get({
    param: { observerId: "router" },
    // @ts-expect-error Single edge token reads accept no query parameters.
    query: { at: "0" },
  });
  await client.api["edge-tokens"][":observerId"].$get({
    // @ts-expect-error The path parameter is named observerId.
    param: { id: "router" },
    query: {},
  });

  const sink = await client.api["notification-sink"].$get({ query: {} });
  expectTypeOf(sink.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (sink.status === 200)
    (await sink.json()) satisfies NotificationSinkResponse;
  // @ts-expect-error Notification sink reads accept no query parameters.
  await client.api["notification-sink"].$get({ query: { at: "0" } });
}

export async function readTopologyEvidence(
  client: ReturnType<typeof hc<WebAppType>>,
) {
  const identity = await client.api.nodes[":nodeId"].identity.$get({
    param: { nodeId: "n1" },
    query: { at: "0" },
  });
  expectTypeOf(identity.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (identity.status === 200)
    (await identity.json()) satisfies NodeIdentityResponse;
  await client.api.nodes[":nodeId"].identity.$get({
    param: { nodeId: "n1" },
    // @ts-expect-error Node identity accepts only at.
    query: { scope: "lan" },
  });

  const addresses = await client.api.nodes[":nodeId"].addresses.$get({
    param: { nodeId: "n1" },
    query: { at: "0", scope: "lan", role: "owned" },
  });
  expectTypeOf(addresses.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (addresses.status === 200)
    (await addresses.json()) satisfies NodeAddressesResponse;
  await client.api.nodes[":nodeId"].addresses.$get({
    param: { nodeId: "n1" },
    // @ts-expect-error Addresses accepts only at, scope, and role.
    query: { kind: "owned" },
  });

  const scopes = await client.api.topology.scopes.$get({ query: { at: "0" } });
  expectTypeOf(scopes.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (scopes.status === 200)
    (await scopes.json()) satisfies TopologyScopesResponse;
  // @ts-expect-error Scope catalog accepts only at.
  await client.api.topology.scopes.$get({ query: { scope: "lan" } });

  const scopeDetail = await client.api.topology.scopes[":scopeKey"].$get({
    param: { scopeKey: "global" },
    query: { at: "0" },
  });
  expectTypeOf(scopeDetail.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (scopeDetail.status === 200)
    (await scopeDetail.json()) satisfies TopologyScopeDetail;
  await client.api.topology.scopes[":scopeKey"].$get({
    param: { scopeKey: "global" },
    // @ts-expect-error Single scope detail accepts only at.
    query: { node: "n1" },
  });

  const links = await client.api.topology.links.$get({
    query: { at: "0", kind: "network", node: "n1" },
  });
  expectTypeOf(links.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (links.status === 200)
    (await links.json()) satisfies TopologyLinksResponse;
  // @ts-expect-error Links accept only at, kind, and node.
  await client.api.topology.links.$get({ query: { scopeKey: "global" } });

  const linkDetail = await client.api.topology.links[":linkId"].$get({
    param: { linkId: "probe:vip" },
    query: { at: "0" },
  });
  expectTypeOf(linkDetail.status).toEqualTypeOf<
    200 | 400 | 401 | 404 | 500 | 503
  >();
  if (linkDetail.status === 200)
    (await linkDetail.json()) satisfies TopologyLinkDetailResponse;
  await client.api.topology.links[":linkId"].$get({
    param: { linkId: "probe:vip" },
    // @ts-expect-error Single link detail accepts only at.
    query: { kind: "probe" },
  });

  const owner = await client.api.topology["address-owner"].$get({
    query: { at: "0", scopeKey: "global", address: "192.0.2.1" },
  });
  expectTypeOf(owner.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (owner.status === 200) (await owner.json()) satisfies AddressOwnerResponse;
  // @ts-expect-error Address owner accepts only at, scopeKey, and address.
  await client.api.topology["address-owner"].$get({ query: { scope: "lan" } });

  const claims = await client.api.topology.claims.$get({
    query: {
      at: "0",
      observer: "nas",
      collector: "builtin:network",
      envelopeId: "env-1",
    },
  });
  expectTypeOf(claims.status).toEqualTypeOf<200 | 400 | 401 | 500 | 503>();
  if (claims.status === 200)
    (await claims.json()) satisfies TopologyClaimsResponse;
  // @ts-expect-error Claims accept only at, observer, collector, and envelopeId.
  await client.api.topology.claims.$get({ query: { node: "n1" } });
}

export function excludedRoutes(client: ReturnType<typeof hc<WebAppType>>) {
  // @ts-expect-error Workspace pushes are restricted to workspace clients.
  void client.api.workspace.push.$post;
  // @ts-expect-error Ingestion belongs to the edge agent.
  void client.api.ingest.$post;
  // @ts-expect-error The Web client cannot issue credentials.
  void client.api["edge-tokens"].$post;
  // @ts-expect-error The Web client cannot revoke credentials.
  void client.api["edge-tokens"][":observerId"].$delete;
  // @ts-expect-error The Web client cannot mutate the notification sink.
  void client.api["notification-sink"].$put;
  // @ts-expect-error The anonymous health check is outside the Web contract.
  void client.api.health.$get;
}

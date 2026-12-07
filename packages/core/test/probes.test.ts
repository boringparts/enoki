import assert from "node:assert/strict";
import { it } from "node:test";

import {
  calculateProbeAvailability,
  decodeProbeEvaluationCursor,
  decodeProbeEvaluationId,
  encodeProbeEvaluationCursor,
  encodeProbeEvaluationId,
  knownProbeCount,
  lensUnits,
  probeAvailabilityDetailSchema,
  probeAvailabilityTier,
  probeCatalogResponseSchema,
  probeDefinitionResponseSchema,
  probeEvaluationsResponseSchema,
  probeHeaderSchema,
  probeHistoryResponseSchema,
  probeLinkSchema,
  probePathSchema,
  probeResultResponseSchema,
  probeResultsCollectionSchema,
  probeRevisionResponseSchema,
  probeVerdictSchema,
  programmaticReadingSchema,
  projectNodeSurface,
  projectTopologyGraphWithIncludes,
  projectTopologySurface,
  recentProbeEvaluationLimit,
  recordedProbeEvaluationSchema,
  rulePathSchema,
  topologyLinkItemSchema,
  topologyWithProbeLinksSchema,
  topologyWithStatusAndProbeLinksSchema,
  unobservedAddressNode,
  workspacePushResultSchema,
} from "@enoki/core";

function lcg(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (1_664_525 * state + 1_013_904_223) >>> 0;
    return state;
  };
}

void it("validates ProgrammaticReading and three-state ProbeVerdict strictly", () => {
  assert.deepEqual(programmaticReadingSchema.parse({ value: 42 }), {
    value: 42,
  });
  assert.deepEqual(
    programmaticReadingSchema.parse({ value: 12.5, unit: lensUnits.duration }),
    { value: 12.5, unit: { kind: "duration" } },
  );
  assert.deepEqual(programmaticReadingSchema.parse({ value: " 443/tcp " }), {
    value: "443/tcp",
  });
  assert.deepEqual(programmaticReadingSchema.parse({ value: false }), {
    value: false,
  });

  for (const invalidReading of [
    { value: Number.NaN },
    { value: Number.POSITIVE_INFINITY },
    { value: "" },
    { value: "   " },
    { value: "line1\nline2" },
    { value: "line1\rline2" },
    { value: "ok", unit: lensUnits.percent },
    { value: 1, unit: { kind: "custom", suffix: "   " } },
    { value: 1, detail: "prose" },
  ]) {
    assert.equal(
      programmaticReadingSchema.safeParse(invalidReading).success,
      false,
      JSON.stringify(invalidReading),
    );
  }

  assert.deepEqual(probeVerdictSchema.parse({ state: "up" }), { state: "up" });
  assert.deepEqual(
    probeVerdictSchema.parse({
      state: "down",
      reading: { value: 98.6, unit: lensUnits.percent },
    }),
    {
      state: "down",
      reading: { value: 98.6, unit: { kind: "percent" } },
    },
  );
  assert.deepEqual(probeVerdictSchema.parse({ state: "unknown" }), {
    state: "unknown",
  });

  for (const invalidVerdict of [
    { state: "degraded" },
    { state: "up", detail: "ok" },
    { state: "unknown", reading: { value: 1 } },
    { state: "down", reading: { value: "  " } },
  ]) {
    assert.equal(
      probeVerdictSchema.safeParse(invalidVerdict).success,
      false,
      JSON.stringify(invalidVerdict),
    );
  }
});

void it("validates ProbeHeader, probe paths, and rule paths without debounce", () => {
  assert.equal(
    probePathSchema.safeParse("probes/lan-dns-vip.ts").success,
    true,
  );
  assert.equal(
    probePathSchema.safeParse("checks/lan-dns-vip.ts").success,
    false,
  );
  assert.equal(probePathSchema.safeParse("probes/nested/a.ts").success, false);
  assert.equal(rulePathSchema.safeParse("probes/lan-dns-vip.ts").success, true);
  assert.equal(
    rulePathSchema.safeParse("checks/lan-dns-vip.ts").success,
    false,
  );

  assert.deepEqual(
    probeHeaderSchema.parse({
      name: "  DNS VIP (.5)  ",
      source: "forest",
      target: { node: "nas" },
      ttlSeconds: 180,
    }),
    {
      name: "DNS VIP (.5)",
      source: "forest",
      target: { node: "nas" },
      ttlSeconds: 180,
    },
  );
  assert.deepEqual(
    probeHeaderSchema.parse({
      name: "Local service",
      source: "nas",
    }),
    {
      name: "Local service",
      source: "nas",
    },
  );

  for (const invalidHeader of [
    { name: "   ", source: "forest" },
    { name: "Line 1\nLine 2", source: "forest" },
    { name: "Local", source: "" },
    { name: "Local", source: "forest", ttlSeconds: 0 },
    { name: "Local", source: "forest", ttlSeconds: 1.5 },
    { name: "Local", source: "forest", debounce: 2 },
  ]) {
    assert.equal(
      probeHeaderSchema.safeParse(invalidHeader).success,
      false,
      JSON.stringify(invalidHeader),
    );
  }
});

void it("calculates probe availability over up and down only, verified by seeded property checks", () => {
  assert.equal(knownProbeCount({ up: 0, down: 0, unknown: 12 }), 0);
  assert.equal(
    calculateProbeAvailability({ up: 0, down: 0, unknown: 12 }),
    null,
  );
  assert.equal(
    probeAvailabilityTier({ up: 0, down: 0, unknown: 12 }),
    "unknown",
  );
  assert.equal(
    calculateProbeAvailability({ up: 3, down: 1, unknown: 500 }),
    0.75,
  );
  assert.equal(
    probeAvailabilityTier({ up: 99, down: 1, unknown: 50 }),
    "healthy",
  );
  assert.equal(
    probeAvailabilityTier({ up: 95, down: 5, unknown: 20 }),
    "warning",
  );
  assert.equal(
    probeAvailabilityTier({ up: 9499, down: 501, unknown: 0 }),
    "critical",
  );

  const seed = 2025_04_01;
  const next = lcg(seed);
  for (let i = 0; i < 200; i++) {
    const up = next() % 500;
    const down = next() % 500;
    const unknownA = next() % 1000;
    const unknownB = next() % 1000;
    const expected = up + down === 0 ? null : up / (up + down);
    assert.equal(
      calculateProbeAvailability({ up, down, unknown: unknownA }),
      expected,
      `seed=${seed} iter=${i}`,
    );
    assert.equal(
      calculateProbeAvailability({ up, down, unknown: unknownB }),
      expected,
      `unknown must not affect denominator seed=${seed} iter=${i}`,
    );
  }
});

void it("encodes and decodes probe evaluation IDs and cursors cleanly", () => {
  assert.equal(recentProbeEvaluationLimit, 180);
  const observedAt = 1_735_689_600_000;
  const trigger = JSON.stringify(["envelope", "forest", "env-1"]);
  const id = encodeProbeEvaluationId(observedAt, trigger);
  assert.match(id, /^pe_[A-Za-z0-9_-]+$/u);
  assert.deepEqual(decodeProbeEvaluationId(id), { observedAt, trigger });

  const cursor = encodeProbeEvaluationCursor(observedAt, trigger);
  assert.match(cursor, /^pec_[A-Za-z0-9_-]+$/u);
  assert.deepEqual(decodeProbeEvaluationCursor(cursor), {
    observedAt,
    trigger,
  });
  assert.equal(decodeProbeEvaluationCursor(id), undefined);
  assert.equal(decodeProbeEvaluationId(cursor), undefined);
  assert.equal(decodeProbeEvaluationId("pe_"), undefined);
});

void it("validates probe API schemas, probe links, topology projections, and workspace push results", () => {
  const catalog = probeCatalogResponseSchema.parse({
    at: 1000,
    probes: [
      {
        probeId: "dns-vip",
        revisionId: 2,
        activatedAt: 900,
        name: "DNS VIP",
        sourceId: "n00000001",
        targetId: "n00000002",
        target: { node: "nas" },
        ttlSeconds: 180,
      },
    ],
  });
  assert.equal(catalog.probes[0]?.probeId, "dns-vip");

  const history = probeHistoryResponseSchema.parse({
    at: 1000,
    probeId: "dns-vip",
    status: "active",
    revisionId: 2,
    activatedAt: 900,
    name: "DNS VIP",
    sourceId: "n00000001",
    targetId: "n00000002",
    target: { node: "nas" },
    ttlSeconds: 180,
    revisions: [
      { revisionId: 2, activatedAt: 900, source: "export default {}" },
    ],
  });
  assert.equal(history.status, "active");

  const definition = probeDefinitionResponseSchema.parse({
    at: 1000,
    probeId: "dns-vip",
    status: "active",
    revisionId: 2,
    activatedAt: 900,
    header: {
      name: "DNS VIP",
      source: "forest",
      target: { node: "nas" },
      ttlSeconds: 180,
    },
    sourceId: "n00000001",
    targetId: "n00000002",
    source: "export default {}",
    revisions: [
      { revisionId: 2, activatedAt: 900, source: "export default {}" },
    ],
  });
  assert.equal(definition.status, "active");

  const revision = probeRevisionResponseSchema.parse({
    probeId: "dns-vip",
    revisionId: 2,
    activatedAt: 900,
    header: { name: "DNS VIP", source: "forest" },
    source: "export default { /* v2 */ }",
    previousRevisionId: 1,
    previousSource: "export default { /* v1 */ }",
  });
  assert.equal(revision.previousRevisionId, 1);

  const evalRow = recordedProbeEvaluationSchema.parse({
    evaluationId: encodeProbeEvaluationId(1000, "sweep:0"),
    probeId: "dns-vip",
    observedAt: 1000,
    revisionId: 2,
    outcome: {
      status: "evaluated",
      verdict: {
        state: "up",
        reading: { value: 12, unit: lensUnits.duration },
      },
    },
  });
  const evalPage = probeEvaluationsResponseSchema.parse({
    at: 1000,
    from: 0,
    probeId: "dns-vip",
    status: "available",
    evaluations: [evalRow],
    gaps: [],
  });
  assert.equal(evalPage.evaluations.length, 1);

  const day = { from: 0, counts: { up: 1, down: 0, unknown: 0 } };
  const avail = probeAvailabilityDetailSchema.parse({
    at: 1000,
    from: 0,
    to: 1000,
    probeId: "dns-vip",
    status: "available",
    availability: 1,
    counts: { up: 1, down: 0, unknown: 0 },
    days: [day],
    gaps: [],
  });
  assert.equal(avail.availability, 1);

  const singleResult = probeResultResponseSchema.parse({
    at: 1000,
    probeId: "dns-vip",
    revisionId: 2,
    name: "DNS VIP",
    sourceId: "n00000001",
    targetId: "n00000002",
    ownerNodeId: "n00000002",
    status: "evaluated",
    verdict: { state: "up" },
    recent: { evaluations: [evalRow], hasLegacyGap: false },
    availability: {
      from: 0,
      to: 1000,
      status: "available",
      availability: 1,
      counts: { up: 1, down: 0, unknown: 0 },
      days: [day],
      gaps: [],
    },
  });
  assert.equal(singleResult.status, "evaluated");

  const batchResult = probeResultsCollectionSchema.parse({
    at: 1000,
    items: [
      {
        probeId: "dns-vip",
        revisionId: 2,
        name: "DNS VIP",
        sourceId: "n00000001",
        ownerNodeId: "n00000001",
        status: "failed",
        errorCode: "probe_evaluation_failed",
        error: "boom",
      },
    ],
  });
  assert.equal(batchResult.items[0]?.status, "failed");

  const link = probeLinkSchema.parse({
    kind: "probe",
    linkId: "probe:dns-vip",
    probeId: "dns-vip",
    name: "DNS VIP",
    sourceId: "n00000001",
    targetId: "n00000002",
    status: "evaluated",
    verdict: { state: "up" },
  });
  assert.equal(topologyLinkItemSchema.parse(link).kind, "probe");

  const surface = {
    ...projectTopologySurface({
      at: 100,
      nodes: [
        unobservedAddressNode("address-1", {
          address: "203.0.113.10",
          scopeKey: "global",
        }),
      ],
      links: [],
      lanScopes: [],
    }),
    nodes: [
      projectNodeSurface(
        unobservedAddressNode("address-1", {
          address: "203.0.113.10",
          scopeKey: "global",
        }),
      ),
    ],
    probeLinks: [link],
  };
  const withProbes = topologyWithProbeLinksSchema.parse(
    projectTopologyGraphWithIncludes(surface, {
      status: false,
      probeLinks: true,
    }),
  );
  assert.equal(withProbes.probeLinks.length, 1);

  const withStatusAndProbes = topologyWithStatusAndProbeLinksSchema.parse(
    projectTopologyGraphWithIncludes(surface, {
      status: true,
      probeLinks: true,
    }),
  );
  assert.equal(withStatusAndProbes.probeLinks.length, 1);

  const pushResult = workspacePushResultSchema.parse({
    state: { version: 1, hashes: {} },
    at: 1000,
    changes: [
      {
        path: "probes/dns-vip.ts",
        before: null,
        after: {
          state: "up",
          reading: { value: 42, unit: lensUnits.duration },
        },
        measurement: { steps: 10, durationMs: 0.2 },
      },
    ],
    warnings: [],
    changedWarnings: false,
  });
  assert.equal(pushResult.changes.length, 1);
});

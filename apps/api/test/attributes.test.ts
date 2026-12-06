import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  attributeObservationDetailResponseSchema,
  attributeObservationsResponseSchema,
  attributeRevisionDetailResponseSchema,
  attributeRevisionsResponseSchema,
  nodeAttributesCatalogSchema,
  nodeAttributeValueResponseSchema,
  nodeDirectoryListSchema,
  timelineEventDetailResponseSchema,
  timelineSurfaceSchema,
  type ObservationEnvelope,
} from "@enoki/core";
import { openDatabase } from "@enoki/db";
import { readScenarioSamples } from "@enoki/test-scenarios";

import { tokenHash } from "../src/auth.ts";
import { createCheckService } from "../src/check-service.ts";
import { createObservability } from "../src/observability.ts";
import { createApp } from "../src/runtime.ts";
import { archivedObserver, centerRequest, laptopPeer } from "./center.ts";

void it("validates authentication before attribute parameter and reference checks", async () => {
  await (
    await createTestWorld({ now: 1234 })
  ).run(async (world) => {
    const request = centerRequest(world);
    for (const [path, status, code] of [
      ["/api/nodes/n00000001/attributes?typo=1", 400, "invalid_query"],
      [
        "/api/nodes/n00000001/attributes?at=bad",
        400,
        "invalid_observation_time",
      ],
      ["/api/nodes/n00000001/attributes", 404, "node_not_found"],
      [
        "/api/nodes/n00000001/attributes/sys.name?at=1.5",
        400,
        "invalid_observation_time",
      ],
      ["/api/nodes/n00000001/attributes/sys.name", 404, "node_not_found"],
      [
        "/api/nodes/n00000001/attributes/sys.name/observations?at=0&from=1",
        400,
        "invalid_attribute_window",
      ],
      [
        "/api/nodes/n00000001/attributes/sys.name/observations?limit=0",
        400,
        "invalid_attribute_window",
      ],
      [
        "/api/nodes/n00000001/attributes/sys.name/observations?cursor=bad",
        400,
        "invalid_cursor",
      ],
      [
        "/api/nodes/n00000001/attributes/sys.name/observations/not-a-ref?at=0",
        400,
        "invalid_query",
      ],
      [
        "/api/nodes/n00000001/attributes/sys.name/observations/not-a-ref",
        400,
        "invalid_observation_ref",
      ],
      [
        "/api/nodes/n00000001/attributes/sys.name/revisions?from=bad",
        400,
        "invalid_attribute_window",
      ],
      [
        "/api/nodes/n00000001/attributes/sys.name/revisions?cursor=bad",
        400,
        "invalid_cursor",
      ],
      [
        "/api/nodes/n00000001/attributes/sys.name/revisions/not-a-ref",
        400,
        "invalid_revision_ref",
      ],
    ] as const) {
      const anonymous = await fetch(new URL(path, world.url));
      assert.equal(anonymous.status, 401, path);
      assert.deepEqual(await anonymous.json(), { code: "unauthorized" });

      const response = await request(path);
      assert.equal(response.status, status, path);
      assert.deepEqual(await response.json(), { code });
    }
  });
});

void it("reads attribute key catalogs, collector error attributes, insufficient gaps, and Q21 backfill semantics", async () => {
  const proxySamples = readScenarioSamples("hybrid-home", {
    observerId: "proxy-2",
  });
  const sysInitial = proxySamples.find(
    (s) =>
      s.collectorId === "builtin:system" &&
      s.output.attributes?.["billing.reset_day"] === 7,
  );
  const sysDay8First = proxySamples.find(
    (s) =>
      s.collectorId === "builtin:system" &&
      s.output.attributes?.["billing.reset_day"] === 8,
  );
  const sysDay8Second = proxySamples.find(
    (s) =>
      sysDay8First !== undefined &&
      s.collectorId === "builtin:system" &&
      s.observedAt > sysDay8First.observedAt &&
      s.output.attributes?.["billing.reset_day"] === 8,
  );
  const egress = proxySamples.find(
    (s) =>
      s.collectorId === "cloud-egress" &&
      s.output.attributes?.["probe.egress_region"] !== undefined,
  );
  assert.ok(sysInitial && sysDay8First && sysDay8Second && egress);

  // Also test neighbor-observed attribute Q21 via NAS Tailnet polls of laptop.
  const nasPolls = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:tailscale",
  });
  const peerDirect = nasPolls.find(
    (s) =>
      laptopPeer(s)?.attributes?.["overlay.tailnet.transport"] === "direct",
  );
  const peerRelayFirst = nasPolls.find(
    (s) => laptopPeer(s)?.attributes?.["overlay.tailnet.transport"] === "relay",
  );
  const peerRelaySecond = nasPolls.find(
    (s) =>
      peerRelayFirst !== undefined &&
      s.observedAt > peerRelayFirst.observedAt &&
      laptopPeer(s)?.attributes?.["overlay.tailnet.transport"] === "relay",
  );
  assert.ok(peerDirect && peerRelayFirst && peerRelaySecond);

  const evaluations: unknown[] = [];
  await (
    await createTestWorld({
      now: Math.min(sysInitial.observedAt, peerDirect.observedAt),
      writeFailureLog(event) {
        if (event.event === "check_evaluation") evaluations.push(event);
      },
    })
  ).run(async (world) => {
    const send = archivedObserver(world);
    const request = centerRequest(world);

    // Deliver 10:00 (reset_day=7), then 10:20 (reset_day=8), plus a collector error attribute.
    await send(sysInitial);
    await send({
      ...sysDay8Second,
      output: {
        ...sysDay8Second.output,
        attributes: {
          ...sysDay8Second.output.attributes,
          "edge.collector.cloud-egress.last_error": "DNS lookup timed out",
        },
      },
    });
    // Later clear collector error and add probe.egress_region after sysInitial.
    const egressLater = {
      ...egress,
      observedAt: sysDay8Second.observedAt + 1000,
    };
    await send(egressLater);
    await send({
      ...sysDay8Second,
      envelopeId: "clear-collector-err",
      observedAt: egressLater.observedAt + 1000,
      output: {
        attributes: {
          "edge.collector.cloud-egress.last_error": null,
        },
      },
    });

    const { nodes } = await (await request("/api/nodes")).json();
    const proxyNode = nodes.find(
      (n: { title: string }) => n.title === "proxy-2",
    );
    assert.ok(proxyNode);

    evaluations.length = 0;

    // 1. Key catalog distinguishes normal keys and collector error keys, respecting ?at=.
    const catalogEarly = nodeAttributesCatalogSchema.parse(
      await (
        await request(
          `/api${proxyNode.href}/attributes?at=${sysInitial.observedAt}`,
        )
      ).json(),
    );
    assert.deepEqual(catalogEarly.keys, [
      { key: "billing.expires_at", isCollectorError: false },
      { key: "billing.quota_bytes", isCollectorError: false },
      { key: "billing.reset_day", isCollectorError: false },
      { key: "sys.hostname", isCollectorError: false },
      { key: "sys.name", isCollectorError: false },
    ]);

    const catalogCurrent = nodeAttributesCatalogSchema.parse(
      await (await request(`/api${proxyNode.href}/attributes`)).json(),
    );
    assert.deepEqual(catalogCurrent.keys, [
      { key: "billing.expires_at", isCollectorError: false },
      { key: "billing.quota_bytes", isCollectorError: false },
      { key: "billing.reset_day", isCollectorError: false },
      { key: "edge.collector.cloud-egress.last_error", isCollectorError: true },
      { key: "probe.egress_region", isCollectorError: false },
      { key: "sys.hostname", isCollectorError: false },
      { key: "sys.name", isCollectorError: false },
    ]);

    // Collector error key is readable both during failure and after clearing.
    const errActive = nodeAttributeValueResponseSchema.parse(
      await (
        await request(
          `/api${proxyNode.href}/attributes/edge.collector.cloud-egress.last_error?at=${sysDay8Second.observedAt}`,
        )
      ).json(),
    );
    assert.equal(errActive.status, "available");
    assert.equal(errActive.value, "DNS lookup timed out");

    const errCleared = nodeAttributeValueResponseSchema.parse(
      await (
        await request(
          `/api${proxyNode.href}/attributes/edge.collector.cloud-egress.last_error`,
        )
      ).json(),
    );
    assert.equal(errCleared.status, "available");
    assert.equal(errCleared.value, null);
    assert.equal(errCleared.previousValue, "DNS lookup timed out");

    // 2. Reading an attribute before its first observation returns 200 status: "insufficient",
    // while a never-observed attribute returns 404 attribute_not_found.
    const missingKeyRes = await request(
      `/api${proxyNode.href}/attributes/never.observed`,
    );
    assert.equal(missingKeyRes.status, 404);
    assert.deepEqual(await missingKeyRes.json(), {
      code: "attribute_not_found",
    });

    const beforeFirstRes = await request(
      `/api${proxyNode.href}/attributes/probe.egress_region?at=${sysInitial.observedAt}`,
    );
    assert.equal(beforeFirstRes.status, 200);
    const beforeFirst = nodeAttributeValueResponseSchema.parse(
      await beforeFirstRes.json(),
    );
    assert.equal(beforeFirst.status, "insufficient");
    assert.equal(beforeFirst.firstObservedAt, egressLater.observedAt);
    assert.deepEqual(beforeFirst.gaps, [
      {
        from: sysInitial.observedAt,
        to: egressLater.observedAt,
        reason: "before_first_observation",
      },
    ]);

    const partialObs = attributeObservationsResponseSchema.parse(
      await (
        await request(
          `/api${proxyNode.href}/attributes/probe.egress_region/observations?from=${sysInitial.observedAt}&at=${egressLater.observedAt}`,
        )
      ).json(),
    );
    assert.equal(partialObs.status, "partial");
    assert.deepEqual(partialObs.gaps, [
      {
        from: sysInitial.observedAt,
        to: egressLater.observedAt,
        reason: "before_first_observation",
      },
    ]);
    assert.equal(partialObs.observations.length, 1);

    // 3. Q21: Capture 10:20 revisionRef, observationRef, and timeline eventRef before backfill.
    const valAt1020Before = nodeAttributeValueResponseSchema.parse(
      await (
        await request(
          `/api${proxyNode.href}/attributes/billing.reset_day?at=${sysDay8Second.observedAt}`,
        )
      ).json(),
    );
    assert.equal(valAt1020Before.status, "available");
    assert.equal(valAt1020Before.value, 8);
    assert.equal(valAt1020Before.previousValue, 7);
    assert.equal(valAt1020Before.firstMs, sysDay8Second.observedAt);
    const oldRev1020Ref = valAt1020Before.revisionRef;

    const obsListBefore = attributeObservationsResponseSchema.parse(
      await (
        await request(
          `/api${proxyNode.href}/attributes/billing.reset_day/observations?at=${sysDay8Second.observedAt}`,
        )
      ).json(),
    );
    assert.equal(obsListBefore.observations.length, 2);
    const obs1020Ref = obsListBefore.observations[0]!.observationRef;

    const revBeforeDetail = attributeRevisionDetailResponseSchema.parse(
      await (
        await request(
          `/api${proxyNode.href}/attributes/billing.reset_day/revisions/${oldRev1020Ref}`,
        )
      ).json(),
    );
    assert.equal(revBeforeDetail.revision.firstMs, sysDay8Second.observedAt);

    const timelineBefore = timelineSurfaceSchema.parse(
      await (
        await request(
          `/api/timeline?kind=attributeRevision&node=${proxyNode.nodeId}&at=${sysDay8Second.observedAt}`,
        )
      ).json(),
    );
    const rev1020Event = timelineBefore.events.find(
      (e) =>
        e.kind === "attributeRevision" &&
        e.key === "billing.reset_day" &&
        e.revision.firstMs === sysDay8Second.observedAt,
    );
    assert.ok(rev1020Event);
    const event1020Detail = timelineEventDetailResponseSchema.parse(
      await (await request(`/api/timeline/${rev1020Event.eventRef}`)).json(),
    );
    assert.equal(event1020Detail.eventRef, rev1020Event.eventRef);

    // Now backfill the 10:15 sample with reset_day=8.
    await send(sysDay8First);

    // Old "from 10:20" revision and its timeline event must now return 404.
    const goneRevisionRes = await request(
      `/api${proxyNode.href}/attributes/billing.reset_day/revisions/${oldRev1020Ref}`,
    );
    assert.equal(goneRevisionRes.status, 404);
    assert.deepEqual(await goneRevisionRes.json(), {
      code: "attribute_revision_not_found",
    });

    const goneTimelineRes = await request(
      `/api/timeline/${rev1020Event.eventRef}`,
    );
    assert.equal(goneTimelineRes.status, 404);
    assert.deepEqual(await goneTimelineRes.json(), {
      code: "timeline_event_not_found",
    });

    // Querying at=10:20 still returns value 8 (now with firstMs=10:15 and new revisionRef).
    const valAt1020After = nodeAttributeValueResponseSchema.parse(
      await (
        await request(
          `/api${proxyNode.href}/attributes/billing.reset_day?at=${sysDay8Second.observedAt}`,
        )
      ).json(),
    );
    assert.equal(valAt1020After.status, "available");
    assert.equal(valAt1020After.value, 8);
    assert.equal(valAt1020After.previousValue, 7);
    assert.equal(valAt1020After.firstMs, sysDay8First.observedAt);
    assert.equal(valAt1020After.lastConfirmedMs, sysDay8Second.observedAt);
    assert.notEqual(valAt1020After.revisionRef, oldRev1020Ref);

    const newRevDetail = attributeRevisionDetailResponseSchema.parse(
      await (
        await request(
          `/api${proxyNode.href}/attributes/billing.reset_day/revisions/${valAt1020After.revisionRef}`,
        )
      ).json(),
    );
    assert.equal(newRevDetail.revision.firstMs, sysDay8First.observedAt);

    // The original 10:20 observation remains directly readable with its original provenance.
    const obs1020After = attributeObservationDetailResponseSchema.parse(
      await (
        await request(
          `/api${proxyNode.href}/attributes/billing.reset_day/observations/${obs1020Ref}`,
        )
      ).json(),
    );
    assert.equal(obs1020After.observationRef, obs1020Ref);
    assert.equal(obs1020After.value, 8);
    assert.equal(obs1020After.provenance.observedAt, sysDay8Second.observedAt);
    assert.equal(obs1020After.envelopeId, sysDay8Second.envelopeId);

    // Paginate observations & revisions via cursor.
    const obsP1 = attributeObservationsResponseSchema.parse(
      await (
        await request(
          `/api${proxyNode.href}/attributes/billing.reset_day/observations?at=${sysDay8Second.observedAt}&limit=2`,
        )
      ).json(),
    );
    assert.equal(obsP1.observations.length, 2);
    assert.ok(obsP1.nextCursor);
    const obsP2 = attributeObservationsResponseSchema.parse(
      await (
        await request(
          `/api${proxyNode.href}/attributes/billing.reset_day/observations?at=${sysDay8Second.observedAt}&limit=2&cursor=${encodeURIComponent(obsP1.nextCursor)}`,
        )
      ).json(),
    );
    assert.equal(obsP2.observations.length, 1);
    assert.equal(obsP2.nextCursor, undefined);
    assert.deepEqual(
      [...obsP1.observations, ...obsP2.observations].map(
        (o) => o.provenance.observedAt,
      ),
      [
        sysDay8Second.observedAt,
        sysDay8First.observedAt,
        sysInitial.observedAt,
      ],
    );

    const revP1 = attributeRevisionsResponseSchema.parse(
      await (
        await request(
          `/api${proxyNode.href}/attributes/billing.reset_day/revisions?at=${sysDay8Second.observedAt}&limit=1`,
        )
      ).json(),
    );
    assert.equal(revP1.revisions.length, 1);
    assert.ok(revP1.nextCursor);
    const revP2 = attributeRevisionsResponseSchema.parse(
      await (
        await request(
          `/api${proxyNode.href}/attributes/billing.reset_day/revisions?at=${sysDay8Second.observedAt}&limit=1&cursor=${encodeURIComponent(revP1.nextCursor)}`,
        )
      ).json(),
    );
    assert.equal(revP2.revisions.length, 1);
    assert.equal(revP2.nextCursor, undefined);
    assert.deepEqual(
      [...revP1.revisions, ...revP2.revisions].map((r) => r.value),
      [8, 7],
    );

    // 4. Neighbor-only node attributes resolve, follow Q21, and promote cleanly to canonical node IDs.
    await send(peerDirect);
    await send(peerRelaySecond);
    const allNodes = await (await request("/api/nodes")).json();
    const laptop = allNodes.nodes.find(
      (n: { title: string }) => n.title === "laptop",
    );
    assert.ok(laptop);
    assert.equal(laptop.claimAuthority, "neighbor");
    const provisionalLaptopId = laptop.nodeId;

    const peerRevBefore = nodeAttributeValueResponseSchema.parse(
      await (
        await request(
          `/api${laptop.href}/attributes/overlay.tailnet.transport?at=${peerRelaySecond.observedAt}`,
        )
      ).json(),
    );
    assert.equal(peerRevBefore.status, "available");
    assert.equal(peerRevBefore.claimAuthority, "neighbor");
    assert.equal(peerRevBefore.firstMs, peerRelaySecond.observedAt);

    await send(peerRelayFirst);
    assert.equal(
      (
        await request(
          `/api${laptop.href}/attributes/overlay.tailnet.transport/revisions/${peerRevBefore.revisionRef}`,
        )
      ).status,
      404,
    );
    const peerAfter = nodeAttributeValueResponseSchema.parse(
      await (
        await request(
          `/api${laptop.href}/attributes/overlay.tailnet.transport?at=${peerRelaySecond.observedAt}`,
        )
      ).json(),
    );
    assert.equal(peerAfter.status, "available");
    assert.equal(peerAfter.firstMs, peerRelayFirst.observedAt);

    // Self-attested laptop sample arrives later with both self value and same-ms observations.
    const laptopSelf = readScenarioSamples("hybrid-home", {
      observerId: "laptop",
      collectorId: "builtin:tailscale",
    })[0]!;
    assert.ok(laptopSelf);
    const sameMsAt = Math.max(laptopSelf.observedAt, world.clock.now() + 100);
    await send({
      ...laptopSelf,
      observedAt: sameMsAt,
      envelopeId: "laptop-same-ms-a",
      output: {
        ...laptopSelf.output,
        attributes: { "overlay.tailnet.transport": "self-direct" },
      },
    });
    await send({
      ...laptopSelf,
      observedAt: sameMsAt,
      envelopeId: "laptop-same-ms-b",
      output: {
        ...laptopSelf.output,
        attributes: { "overlay.tailnet.transport": "self-relay" },
      },
    });
    // Querying via provisional nodeId resolves cleanly and prefers self authority.
    const promotedAttr = nodeAttributeValueResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${provisionalLaptopId}/attributes/overlay.tailnet.transport?at=${sameMsAt}`,
        )
      ).json(),
    );
    assert.equal(promotedAttr.status, "available");
    assert.equal(promotedAttr.claimAuthority, "self");
    assert.equal(promotedAttr.value, "self-relay");

    // Same-millisecond observations paginate deterministically without duplicates.
    const sameMsObsPage1 = attributeObservationsResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${provisionalLaptopId}/attributes/overlay.tailnet.transport/observations?from=${sameMsAt}&at=${sameMsAt}&limit=1`,
        )
      ).json(),
    );
    assert.equal(sameMsObsPage1.observations.length, 1);
    assert.ok(sameMsObsPage1.nextCursor);
    const sameMsObsPage2 = attributeObservationsResponseSchema.parse(
      await (
        await request(
          `/api/nodes/${provisionalLaptopId}/attributes/overlay.tailnet.transport/observations?from=${sameMsAt}&at=${sameMsAt}&limit=1&cursor=${encodeURIComponent(sameMsObsPage1.nextCursor)}`,
        )
      ).json(),
    );
    assert.equal(sameMsObsPage2.observations.length, 1);
    assert.equal(sameMsObsPage2.nextCursor, undefined);
    assert.deepEqual(
      [
        sameMsObsPage1.observations[0]!.envelopeId,
        sameMsObsPage2.observations[0]!.envelopeId,
      ],
      ["laptop-same-ms-b", "laptop-same-ms-a"],
    );

    // Before the node was ever observed, attribute reads return 404 node_not_found.
    assert.equal(
      (
        await request(
          `/api${proxyNode.href}/attributes/sys.name?at=${sysInitial.observedAt - 1}`,
        )
      ).status,
      404,
    );

    // 5. Retirement freezes attribute reads at snapshotAt and omits post-retirement observations.
    const retiredAt = world.clock.advance(1000);
    assert.equal(
      (await request(`/api${proxyNode.href}/retire`, "POST", {})).status,
      200,
    );
    world.clock.advance(1000);
    await send({
      ...sysDay8Second,
      envelopeId: "post-retire-attr",
      observedAt: world.clock.now(),
      output: { attributes: { "post.retired": "hidden" } },
    });
    const retiredCatalog = nodeAttributesCatalogSchema.parse(
      await (await request(`/api${proxyNode.href}/attributes`)).json(),
    );
    assert.equal(retiredCatalog.retiredAt, retiredAt);
    assert.ok(retiredCatalog.snapshotAt !== undefined);
    assert.equal(
      retiredCatalog.keys.some((k) => k.key === "post.retired"),
      false,
    );
    assert.equal(
      (await request(`/api${proxyNode.href}/attributes/post.retired`)).status,
      404,
    );

    assert.equal(evaluations.length, 0);
  });
});

void it("returns 404 node_not_found on /attributes* for expired or reporter-retired unreferenced neighbors while keeping active, managed, and retained neighbors", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "enoki-attr-neighbor-expiry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const [nasSys] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:system",
  });
  const [nasTs] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:tailscale",
  });
  assert.ok(nasSys && nasTs && nasTs.leaseMs !== undefined);
  const start = Math.max(nasSys.observedAt, nasTs.observedAt);
  let now = start;
  const db = openDatabase(join(dir, "center.db"), () => now);
  t.after(() => db.close());

  let readObservationsCalls = 0;
  const spiedDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "readObservations") {
        return (at: number) => {
          readObservationsCalls++;
          return target.readObservations(at);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const telemetry = createObservability({ now: () => now }, () => {});
  const checkService = createCheckService(
    spiedDb,
    telemetry.checkEvaluationFinished,
  );
  const adminToken = "attr-neighbor-admin";
  const app = createApp(
    spiedDb,
    tokenHash(adminToken),
    telemetry,
    undefined,
    checkService,
  );
  const api = async (path: string, method = "GET", body?: unknown) =>
    app.request(
      new Request(`http://center.test${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${adminToken}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  const tokenRes = await api("/api/edge-tokens", "POST", { observerId: "nas" });
  assert.equal(tokenRes.status, 201);
  const { edgeToken } = (await tokenRes.json()) as { edgeToken: string };
  for (const envelope of [nasSys, nasTs]) {
    const ingestRes = await app.request(
      new Request("http://center.test/api/ingest", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${edgeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(envelope),
      }),
    );
    assert.equal(ingestRes.status, 202);
  }

  const nasId = spiedDb.nodeIdForObserver("nas")!;
  const nodes = nodeDirectoryListSchema.parse(
    await (await api("/api/nodes")).json(),
  ).nodes;
  const peer = nodes.find((n) => n.claimAuthority === "neighbor");
  assert.ok(peer);

  const peerCatalog = nodeAttributesCatalogSchema.parse(
    await (await api(`/api/nodes/${peer.nodeId}/attributes`)).json(),
  );
  const peerKey = peerCatalog.keys[0]?.key;
  assert.ok(peerKey);

  // Active neighbor and managed node use zero observation-graph builds.
  readObservationsCalls = 0;
  assert.equal((await api(`/api/nodes/${nasId}/attributes`)).status, 200);
  assert.equal(
    (await api(`/api/nodes/${nasId}/attributes/sys.name`)).status,
    200,
  );
  assert.equal((await api(`/api/nodes/${peer.nodeId}/attributes`)).status, 200);
  const peerVal = nodeAttributeValueResponseSchema.parse(
    await (await api(`/api/nodes/${peer.nodeId}/attributes/${peerKey}`)).json(),
  );
  assert.equal(peerVal.status, "available");
  const peerObs = attributeObservationsResponseSchema.parse(
    await (
      await api(`/api/nodes/${peer.nodeId}/attributes/${peerKey}/observations`)
    ).json(),
  );
  const peerObsRef = peerObs.observations[0]?.observationRef;
  assert.ok(peerObsRef);
  const peerRevs = attributeRevisionsResponseSchema.parse(
    await (
      await api(`/api/nodes/${peer.nodeId}/attributes/${peerKey}/revisions`)
    ).json(),
  );
  assert.ok(peerRevs.revisions.length > 0);
  assert.equal(
    (
      await api(
        `/api/nodes/${peer.nodeId}/attributes/${peerKey}/observations/${peerObsRef}`,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await api(
        `/api/nodes/${peer.nodeId}/attributes/${peerKey}/revisions/${peerVal.revisionRef}`,
      )
    ).status,
    200,
  );
  assert.equal(readObservationsCalls, 0);

  // Advance past lease expiry: managed node still uses fast path, unreferenced peer returns 404 node_not_found.
  now += 60 * 60_000;
  readObservationsCalls = 0;
  assert.equal((await api(`/api/nodes/${nasId}/attributes`)).status, 200);
  assert.equal(readObservationsCalls, 0);

  for (const path of [
    `/api/nodes/${peer.nodeId}/attributes`,
    `/api/nodes/${peer.nodeId}/attributes/${peerKey}`,
    `/api/nodes/${peer.nodeId}/attributes/${peerKey}/observations`,
    `/api/nodes/${peer.nodeId}/attributes/${peerKey}/revisions`,
    `/api/nodes/${peer.nodeId}/attributes/${peerKey}/observations/${peerObsRef}`,
    `/api/nodes/${peer.nodeId}/attributes/${peerKey}/revisions/${peerVal.revisionRef}`,
  ]) {
    const res = await api(path);
    assert.equal(res.status, 404, path);
    assert.deepEqual(await res.json(), { code: "node_not_found" }, path);
  }

  // Reporter retired before lease expiry also hides unreferenced neighbor at >= retiredAt.
  const retireAt = nasTs.observedAt + 1000;
  assert.ok(retireAt < nasTs.observedAt + nasTs.leaseMs);
  now = retireAt;
  assert.equal(
    (await api(`/api/nodes/${nasId}/retire`, "POST", {})).status,
    200,
  );

  readObservationsCalls = 0;
  assert.equal(
    (await api(`/api/nodes/${peer.nodeId}/attributes?at=${retireAt - 1}`))
      .status,
    200,
  );
  assert.equal(readObservationsCalls, 0);

  const retiredReporterRes = await api(
    `/api/nodes/${peer.nodeId}/attributes/${peerKey}?at=${retireAt}`,
  );
  assert.equal(retiredReporterRes.status, 404);
  assert.deepEqual(await retiredReporterRes.json(), {
    code: "node_not_found",
  });

  // Adding a guardrail retains the expired neighbor, matching full node visibility (200 OK).
  now = start + 60 * 60_000;
  assert.equal(
    (
      await api(`/api/nodes/${peer.nodeId}/guardrail`, "PUT", {
        name: "Peer Gateway",
        pointer: [],
        taboo: [],
      })
    ).status,
    200,
  );
  for (const path of [
    `/api/nodes/${peer.nodeId}/attributes`,
    `/api/nodes/${peer.nodeId}/attributes/${peerKey}`,
    `/api/nodes/${peer.nodeId}/attributes/${peerKey}/observations`,
    `/api/nodes/${peer.nodeId}/attributes/${peerKey}/revisions`,
  ]) {
    assert.equal((await api(path)).status, 200, path);
  }
});

void it("aligns /attributes* node visibility with resolveNeighborId for multi-anchor ownership, primary-only fallback, conflicts, and handover", async (t) => {
  async function createHarness(tag: string) {
    const dir = await mkdtemp(join(tmpdir(), `enoki-attr-anchors-${tag}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));

    let now = 1000;
    const db = openDatabase(join(dir, "center.db"), () => now);
    t.after(() => db.close());

    let readObservationsCalls = 0;
    const spiedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "readObservations") {
          return (at: number) => {
            readObservationsCalls++;
            return target.readObservations(at);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const telemetry = createObservability({ now: () => now }, () => {});
    const checkService = createCheckService(
      spiedDb,
      telemetry.checkEvaluationFinished,
    );
    const adminToken = `attr-anchors-${tag}`;
    const app = createApp(
      spiedDb,
      tokenHash(adminToken),
      telemetry,
      undefined,
      checkService,
    );
    const api = async (path: string, method = "GET", body?: unknown) =>
      app.request(
        new Request(`http://center.test${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${adminToken}`,
            ...(body === undefined
              ? {}
              : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const tokens = new Map<string, string>();
    const issueAndIngest = async (
      observerId: string,
      envelopes: ObservationEnvelope[],
    ) => {
      let edgeToken = tokens.get(observerId);
      if (edgeToken === undefined) {
        const tokenRes = await api("/api/edge-tokens", "POST", { observerId });
        assert.equal(tokenRes.status, 201);
        ({ edgeToken } = (await tokenRes.json()) as { edgeToken: string });
        tokens.set(observerId, edgeToken);
      }
      for (const envelope of envelopes) {
        const res = await app.request(
          new Request("http://center.test/api/ingest", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${edgeToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(envelope),
          }),
        );
        assert.equal(res.status, 202);
      }
    };
    const assertAttributesNotFound = async (
      nodeId: string,
      at: number,
      key: string,
      obsRef: string,
      revRef: string,
    ) => {
      for (const path of [
        `/api/nodes/${nodeId}/attributes?at=${at}`,
        `/api/nodes/${nodeId}/attributes/${key}?at=${at}`,
        `/api/nodes/${nodeId}/attributes/${key}/observations?at=${at}`,
        `/api/nodes/${nodeId}/attributes/${key}/revisions?at=${at}`,
        `/api/nodes/${nodeId}/attributes/${key}/observations/${obsRef}`,
        `/api/nodes/${nodeId}/attributes/${key}/revisions/${revRef}?at=${at}`,
      ]) {
        const res = await api(path);
        assert.equal(res.status, 404, path);
        assert.deepEqual(await res.json(), { code: "node_not_found" }, path);
      }
    };
    return {
      spiedDb,
      api,
      issueAndIngest,
      assertAttributesNotFound,
      setNow: (value: number) => {
        now = value;
      },
      resetReadCalls: () => {
        readObservationsCalls = 0;
      },
      readCalls: () => readObservationsCalls,
    };
  }

  // Counterexample 1: Multi-anchor neighbor claimed by live managed node.
  {
    const h = await createHarness("ce1");
    await h.issueAndIngest("router", [
      {
        observerId: "router",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "r-1",
        observedAt: 1000,
        leaseMs: 500,
        output: {
          topology: {
            anchors: ["tailscale:router"],
            neighbors: [
              {
                anchors: ["mac:02:00:00:00:00:aa"],
                attributes: { "overlay.dns_name": "old.home.enoki.test" },
              },
            ],
          },
        },
      },
    ]);
    const oldPeerId = "n00000002";
    const oldVal = nodeAttributeValueResponseSchema.parse(
      await (
        await h.api(
          `/api/nodes/${oldPeerId}/attributes/overlay.dns_name?at=1200`,
        )
      ).json(),
    );
    assert.equal(oldVal.status, "available");
    const oldObs = attributeObservationsResponseSchema.parse(
      await (
        await h.api(
          `/api/nodes/${oldPeerId}/attributes/overlay.dns_name/observations?at=1200`,
        )
      ).json(),
    );
    const oldObsRef = oldObs.observations[0]!.observationRef;

    await h.issueAndIngest("laptop", [
      {
        observerId: "laptop",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "l-1",
        observedAt: 1600,
        leaseMs: 60_000,
        output: {
          topology: { anchors: ["tailscale:laptop"] },
          attributes: { "sys.name": "laptop" },
        },
      },
    ]);
    await h.issueAndIngest("router", [
      {
        observerId: "router",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "r-2",
        observedAt: 2000,
        leaseMs: 60_000,
        output: {
          topology: {
            anchors: ["tailscale:router"],
            neighbors: [
              {
                anchors: ["mac:02:00:00:00:00:aa", "tailscale:laptop"],
                attributes: { "overlay.tailnet.online": true },
              },
            ],
          },
        },
      },
    ]);
    const laptopId = h.spiedDb.nodeIdForObserver("laptop")!;
    h.setNow(2500);
    await h.assertAttributesNotFound(
      oldPeerId,
      2500,
      "overlay.dns_name",
      oldObsRef,
      oldVal.revisionRef,
    );

    h.resetReadCalls();
    assert.equal(
      (await h.api(`/api/nodes/${laptopId}/attributes?at=2500`)).status,
      200,
    );
    const laptopOnlineAttr = nodeAttributeValueResponseSchema.parse(
      await (
        await h.api(
          `/api/nodes/${laptopId}/attributes/overlay.tailnet.online?at=2500`,
        )
      ).json(),
    );
    assert.equal(laptopOnlineAttr.status, "available");
    assert.equal(laptopOnlineAttr.value, true);
    assert.equal(h.readCalls(), 0);
  }

  // Counterexample 2: Pure unmanaged multi-anchor neighbor falls back only to anchors[0].
  {
    const h = await createHarness("ce2");
    await h.issueAndIngest("router", [
      {
        observerId: "router",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "r-1",
        observedAt: 1000,
        leaseMs: 500,
        output: {
          topology: {
            anchors: ["tailscale:router"],
            neighbors: [
              {
                anchors: ["mac:02:00:00:00:00:01"],
                attributes: { "overlay.dns_name": "p1.home.enoki.test" },
              },
              {
                anchors: ["tailscale:peer2"],
                attributes: { "overlay.dns_name": "p2.home.enoki.test" },
              },
            ],
          },
        },
      },
    ]);
    const p2Val = nodeAttributeValueResponseSchema.parse(
      await (
        await h.api("/api/nodes/n00000003/attributes/overlay.dns_name?at=1200")
      ).json(),
    );
    assert.equal(p2Val.status, "available");
    const p2Obs = attributeObservationsResponseSchema.parse(
      await (
        await h.api(
          "/api/nodes/n00000003/attributes/overlay.dns_name/observations?at=1200",
        )
      ).json(),
    );
    const p2ObsRef = p2Obs.observations[0]!.observationRef;

    await h.issueAndIngest("router", [
      {
        observerId: "router",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "r-2",
        observedAt: 2000,
        leaseMs: 60_000,
        output: {
          topology: {
            anchors: ["tailscale:router"],
            neighbors: [
              {
                anchors: ["mac:02:00:00:00:00:01", "tailscale:peer2"],
                attributes: { "overlay.tailnet.online": true },
              },
            ],
          },
        },
      },
    ]);
    h.setNow(2500);
    await h.assertAttributesNotFound(
      "n00000003",
      2500,
      "overlay.dns_name",
      p2ObsRef,
      p2Val.revisionRef,
    );

    h.resetReadCalls();
    assert.equal(
      (await h.api("/api/nodes/n00000002/attributes?at=2500")).status,
      200,
    );
    const p1Online = nodeAttributeValueResponseSchema.parse(
      await (
        await h.api(
          "/api/nodes/n00000002/attributes/overlay.tailnet.online?at=2500",
        )
      ).json(),
    );
    assert.equal(p1Online.status, "available");
    assert.equal(p1Online.value, true);
    assert.equal(h.readCalls(), 0);
  }

  // Counterexample 3: Shared anchor conflict discards peer attributes; expiry hands over ownership.
  {
    const h = await createHarness("ce3");
    await h.issueAndIngest("nas", [
      {
        observerId: "nas",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "nas-1",
        observedAt: 1000,
        leaseMs: 400,
        output: {
          topology: { anchors: ["tailscale:shared"] },
          attributes: { "sys.name": "nas" },
        },
      },
    ]);
    await h.issueAndIngest("laptop", [
      {
        observerId: "laptop",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "laptop-1",
        observedAt: 1200,
        leaseMs: 60_000,
        output: {
          topology: { anchors: ["tailscale:shared", "tailscale:laptop"] },
          attributes: { "sys.name": "laptop" },
        },
      },
    ]);
    await h.issueAndIngest("router", [
      {
        observerId: "router",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "router-1",
        observedAt: 1300,
        leaseMs: 60_000,
        output: {
          topology: {
            anchors: ["tailscale:router"],
            neighbors: [
              {
                anchors: ["tailscale:shared"],
                attributes: { "overlay.dns_name": "conflict.home.enoki.test" },
              },
            ],
          },
        },
      },
    ]);
    const nasId = h.spiedDb.nodeIdForObserver("nas")!;
    const laptopId = h.spiedDb.nodeIdForObserver("laptop")!;

    h.setNow(1350);
    h.resetReadCalls();
    assert.equal(
      (await h.api(`/api/nodes/${nasId}/attributes/overlay.dns_name?at=1350`))
        .status,
      404,
    );
    assert.equal(
      (
        await h.api(
          `/api/nodes/${laptopId}/attributes/overlay.dns_name?at=1350`,
        )
      ).status,
      404,
    );
    assert.equal(h.readCalls(), 0);

    await h.issueAndIngest("router", [
      {
        observerId: "router",
        collectorId: "builtin:tailscale",
        collectorVersion: "0.3.1",
        envelopeId: "router-2",
        observedAt: 2000,
        leaseMs: 60_000,
        output: {
          topology: {
            anchors: ["tailscale:router"],
            neighbors: [
              {
                anchors: ["tailscale:shared"],
                attributes: { "overlay.dns_name": "handed.home.enoki.test" },
              },
            ],
          },
        },
      },
    ]);

    h.setNow(2500);
    h.resetReadCalls();
    assert.equal(
      (await h.api(`/api/nodes/${nasId}/attributes/overlay.dns_name?at=2500`))
        .status,
      404,
    );
    const handedAttr = nodeAttributeValueResponseSchema.parse(
      await (
        await h.api(
          `/api/nodes/${laptopId}/attributes/overlay.dns_name?at=2500`,
        )
      ).json(),
    );
    assert.equal(handedAttr.status, "available");
    assert.equal(handedAttr.value, "handed.home.enoki.test");
    assert.equal(h.readCalls(), 0);
  }
});

import assert from "node:assert/strict";
import { it } from "node:test";

import { createTestWorld } from "@enoki/api/testing";
import {
  decodeTimelineCursor,
  timelineEventDetailResponseSchema,
  timelineSurfaceSchema,
  type TimelineEventListItem,
} from "@enoki/core";
import { rawRetentionMs } from "@enoki/db";
import {
  readScenarioArchive,
  readScenarioSamples,
  createScenarioClient,
} from "@enoki/test-scenarios";

import { centerRequest, archivedObserver, laptopPeer } from "./center.ts";

void it("records a retried recovery upload once and filters the frozen event by the observer's recovery time", async () => {
  const batches = readScenarioArchive("bypass-gateway").phases.flatMap(
    (p) => p.batches,
  );
  const batch = batches.find((b) => {
    if (!("envelopes" in b.body)) return false;
    const event = b.body.disconnectionRecord?.frozenSnapshot.networkEvent;
    return (
      typeof event === "object" &&
      event !== null &&
      "carrierUp" in event &&
      event.carrierUp === false
    );
  });
  assert.ok(
    batch && "envelopes" in batch.body && batch.body.disconnectionRecord,
  );
  const record = batch.body.disconnectionRecord;
  await (
    await createTestWorld({ now: batch.receivedAt })
  ).run(async (world) => {
    const { edgeToken } = await createScenarioClient(world).issueEdgeToken(
      batch.observerId,
    );
    for (let i = 0; i < 2; i++) {
      const response: Response = await fetch(
        new URL("/api/ingest", world.url),
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${edgeToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(batch.body),
        },
      );
      assert.equal(response.status, 202);
    }
    const request = centerRequest(world);
    const events = async (at: number) =>
      (
        await (
          await request(`/api/timeline?from=${record.startedAt}&at=${at}`)
        ).json()
      ).events.filter(
        (e: { kind: string }) => e.kind === "disconnectionRecord",
      );
    assert.deepEqual(await events(record.recoveredAt - 1), []);
    const records = await events(record.recoveredAt);
    assert.equal(records.length, 1);
    const summary = records[0];
    assert.equal("frozenSnapshot" in summary, false);
    assert.partialDeepStrictEqual(summary, {
      kind: "disconnectionRecord",
      observerId: batch.observerId,
      observedAt: record.recoveredAt,
      startedAt: record.startedAt,
      recoveredAt: record.recoveredAt,
    });
    const recent = record.frozenSnapshot.recent;
    assert.deepEqual(summary.snapshotSummary, {
      bytes: Buffer.byteLength(JSON.stringify(record.frozenSnapshot)),
      entries: Array.isArray(recent) ? recent.length : 0,
    });

    const detail = await (
      await request(
        `/api/timeline/${summary.eventRef}?at=${record.recoveredAt}`,
      )
    ).json();
    assert.equal(detail.eventRef, summary.eventRef);
    assert.deepEqual(detail.event.frozenSnapshot, record.frozenSnapshot);

    assert.ok(summary.nodeId);
    const node = await (
      await request(`/api/nodes/${summary.nodeId}?at=${record.recoveredAt}`)
    ).json();
    const nodeSummary = node.disconnectionRecords.find(
      (entry: { eventRef: string }) => entry.eventRef === summary.eventRef,
    );
    assert.ok(nodeSummary);
    assert.equal("frozenSnapshot" in nodeSummary, false);
    assert.deepEqual(nodeSummary.snapshotSummary, summary.snapshotSummary);
  });
});

void it("backfills an earlier direct contact without replacing the peer's newer relay revision", async () => {
  const polls = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:tailscale",
  });
  const key = "overlay.tailnet.transport";
  const [first, late] = polls.filter(
    (s) => laptopPeer(s)?.attributes?.[key] === "direct",
  );
  const relay = polls.find(
    (s) =>
      late &&
      s.observedAt > late.observedAt &&
      laptopPeer(s)?.attributes?.[key] === "relay",
  );
  assert.ok(
    first &&
      late &&
      relay &&
      first.observedAt < late.observedAt &&
      late.observedAt < relay.observedAt,
  );
  await (
    await createTestWorld({ now: first.observedAt })
  ).run(async (world) => {
    const send = archivedObserver(world);
    for (const sample of [first, relay, late, late]) await send(sample);
    const request = centerRequest(world);
    for (const [at, value, firstMs, lastConfirmed] of [
      [late.observedAt, "direct", first.observedAt, late],
      [relay.observedAt, "relay", relay.observedAt, relay],
    ] as const) {
      const { nodes } = await (await request(`/api/nodes?at=${at}`)).json();
      const peerEntry = nodes.find(
        (n: { title: string }) => n.title === "laptop",
      );
      assert.ok(peerEntry);
      const peer = await (
        await request(`/api/nodes/${peerEntry.nodeId}?at=${at}`)
      ).json();
      assert.partialDeepStrictEqual(peer.attributeRevisions[key], {
        value,
        firstMs,
        lastConfirmedMs: lastConfirmed.observedAt,
        provenance: {
          observerId: "nas",
          collectorId: "builtin:tailscale",
          collectorVersion: lastConfirmed.collectorVersion,
          observedAt: lastConfirmed.observedAt,
        },
      });
    }
  });
});

void it("validates timeline fields and window bounds after authentication", async () => {
  await (
    await createTestWorld({ now: 1234 })
  ).run(async (world) => {
    const request = centerRequest(world);
    for (const [query, code] of [
      ["before=0", "invalid_query"],
      ["at=0&at=0", "invalid_query"],
      ["from=1&from=2", "invalid_query"],
      ["limit=1&limit=1", "invalid_query"],
      ["kind=unknownKind", "invalid_query"],
      ["node=", "invalid_query"],
      ["alert=", "invalid_query"],
      ["cursor=not-a-cursor", "invalid_cursor"],
      ["at=1.5", "invalid_observation_time"],
      ["from=bad", "invalid_timeline_window"],
      ["at=0&from=1", "invalid_timeline_window"],
      ["limit=1.5", "invalid_timeline_window"],
      ["limit=0", "invalid_timeline_window"],
      ["limit=1001", "invalid_timeline_window"],
    ]) {
      const response = await request(`/api/timeline?${query}`);
      assert.equal(response.status, 400, query);
      assert.deepEqual(await response.json(), { code });
    }
    for (const [path, status, code] of [
      ["/api/timeline/not-an-event-ref", 400, "invalid_event_ref"],
      ["/api/timeline/alert-transition-0", 400, "invalid_event_ref"],
      [
        "/api/timeline/alert-transition-1?at=bad",
        400,
        "invalid_observation_time",
      ],
      ["/api/timeline/alert-transition-1?typo=1", 400, "invalid_query"],
      ["/api/timeline/alert-transition-999", 404, "timeline_event_not_found"],
    ] as const) {
      const anonymous = await fetch(new URL(path, world.url));
      assert.equal(anonymous.status, 401, path);
      const response = await request(path);
      assert.equal(response.status, status, path);
      assert.deepEqual(await response.json(), { code });
    }
    const unauthorized = await fetch(
      new URL("/api/timeline?before=0", world.url),
    );
    assert.equal(unauthorized.status, 401);
    for (const [query, at] of [
      ["", 1234],
      ["?at=0&from=0&limit=1", 0],
      ["?from=-1&limit=1000", 1234],
    ] as const) {
      const response = await request(`/api/timeline${query}`);
      assert.equal(response.status, 200, query);
      assert.deepEqual(await response.json(), { at, events: [] });
    }
  });
});

void it("filters all five timeline event kinds, opens event details with frozenSnapshot, reports retention gaps, and paginates same-millisecond ties", async () => {
  const archive = readScenarioArchive("bypass-gateway");
  const recoveryBatch = archive.phases
    .flatMap((p) => p.batches)
    .find(
      (b) => "envelopes" in b.body && b.body.disconnectionRecord !== undefined,
    );
  assert.ok(recoveryBatch && "envelopes" in recoveryBatch.body);
  const recovery = recoveryBatch.body.disconnectionRecord!;
  const splitSamples = readScenarioSamples("bypass-gateway", {
    observerId: "split",
    collectorId: "builtin:system",
  });
  const routerSample = readScenarioSamples("bypass-gateway", {
    observerId: "router",
    collectorId: "builtin:system",
  })[0]!;
  const splitBase = splitSamples[0]!;
  assert.ok(splitBase && routerSample);

  const sameMs = recovery.recoveredAt;
  await (
    await createTestWorld({ now: sameMs - 10_000 })
  ).run(async (world) => {
    const request = centerRequest(world);
    const client = createScenarioClient(world);
    const splitToken = (await client.issueEdgeToken("split")).edgeToken;
    const routerToken = (await client.issueEdgeToken("router")).edgeToken;

    // Seed initial observations before sameMs so check and retirement have targets.
    world.clock.advance(5000);
    await client.ingest(splitToken, {
      ...splitBase,
      observedAt: sameMs - 5000,
      envelopeId: "split-init",
    });
    await client.ingest(routerToken, {
      ...routerSample,
      observedAt: sameMs - 5000,
      envelopeId: "router-init",
    });

    // Install an alert on split that starts ok and transitions to warning on attribute change.
    const initialNodesBody = await (await request("/api/nodes")).json();
    const splitNode = initialNodesBody.nodes.find(
      (n: { title: string }) => n.title === "Bypass client",
    );
    const routerNode = initialNodesBody.nodes.find(
      (n: { nodeId: string }) => n.nodeId !== splitNode?.nodeId,
    );
    assert.ok(splitNode && routerNode);

    const pulled = await (await request("/api/workspace/pull")).json();
    const pushRes = await request("/api/workspace/push", "POST", {
      state: pulled.state,
      files: {
        ...pulled.files,
        "alerts/split-mode.ts": `import type { AlertDefinition } from "@enoki/sdk";
export default {
  scope: "node", title: "Split mode",
  evaluate(ctx) {
    if (ctx.self.id !== "${splitNode.nodeId}") return ctx.notApplicable();
    return ctx.self.attr("sys.hostname") === "split" ? ctx.ok() : ctx.warning({ value: "changed" });
  }
} satisfies AlertDefinition;`,
      },
    });
    assert.equal(pushRes.status, 200, await pushRes.clone().text());

    // Advance to sameMs and emit all 5 event kinds at the exact same millisecond:
    // 1) transitionEvent + attributeRevision (split changes sys.hostname + several attrs),
    // 2) disconnectionRecord (recoveryBatch at sameMs),
    // 3) caseArchived at sameMs,
    // 4) nodeRetired at sameMs.
    world.clock.advance(sameMs - world.clock.now());

    assert.equal(
      (
        await request("/api/cases", "POST", {
          caseId: "split-outage",
          title: "Carrier drop",
          verdict: "Tracing",
          nodeIds: [splitNode.nodeId],
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await request("/api/cases/split-outage/archive", "POST", {
          verdict: "Carrier recovered",
          ruleIds: ["alerts/split-mode.ts"],
        })
      ).status,
      200,
    );

    const extraAttributes: Record<string, string> = {};
    for (let i = 0; i < 6; i++) extraAttributes[`test.burst_${i}`] = `v${i}`;
    const recoveryIngest = await fetch(new URL("/api/ingest", world.url), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${splitToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        envelopes: [
          {
            ...splitBase,
            observedAt: sameMs,
            envelopeId: "split-same-ms",
            output: {
              ...splitBase.output,
              attributes: {
                ...splitBase.output.attributes,
                "sys.hostname": "split-drifted",
                ...extraAttributes,
              },
            },
          },
        ],
        disconnectionRecord: recovery,
      }),
    });
    assert.equal(recoveryIngest.status, 202);

    assert.equal(
      (await request(`/api${routerNode.href}/retire`, "POST", {})).status,
      200,
    );

    // Fetch full list at sameMs and compare against cursor pagination with limit=2.
    const full = timelineSurfaceSchema.parse(
      await (
        await request(`/api/timeline?from=${sameMs}&at=${sameMs}&limit=100`)
      ).json(),
    );
    assert.equal(full.nextCursor, undefined);
    const kindsPresent = new Set(full.events.map((e) => e.kind));
    assert.deepEqual(
      [...kindsPresent].sort(),
      [
        "attributeRevision",
        "caseArchived",
        "disconnectionRecord",
        "nodeRetired",
        "transitionEvent",
      ].sort(),
    );

    // Every one of the 5 event kinds opens from collection into GET /api/timeline/:eventRef,
    // while only the detail view carries the disconnection frozenSnapshot.
    for (const kind of kindsPresent) {
      const sampleEvent = full.events.find((e) => e.kind === kind)!;
      const detail = timelineEventDetailResponseSchema.parse(
        await (
          await request(`/api/timeline/${sampleEvent.eventRef}?at=${sameMs}`)
        ).json(),
      );
      assert.equal(detail.event.kind, sampleEvent.kind);
      assert.equal(detail.event.eventRef, sampleEvent.eventRef);
      if (sampleEvent.kind === "disconnectionRecord") {
        assert.equal("frozenSnapshot" in sampleEvent, false);
        assert.ok("snapshotSummary" in sampleEvent);
        assert.ok(detail.event.kind === "disconnectionRecord");
        assert.deepEqual(detail.event.frozenSnapshot, recovery.frozenSnapshot);
      } else {
        assert.deepEqual(detail.event, sampleEvent);
      }
      // Querying before observedAt hides the event (404).
      assert.equal(
        (
          await request(
            `/api/timeline/${sampleEvent.eventRef}?at=${sameMs - 1}`,
          )
        ).status,
        404,
      );
    }

    // Paginate same-millisecond events with limit=2: zero skips, zero duplicates.
    const paged: TimelineEventListItem[] = [];
    let cursor: string | undefined;
    for (;;) {
      const qs = new URLSearchParams({
        from: String(sameMs),
        at: String(sameMs),
        limit: "2",
        ...(cursor === undefined ? {} : { cursor }),
      });
      const page = timelineSurfaceSchema.parse(
        await (await request(`/api/timeline?${qs.toString()}`)).json(),
      );
      assert.ok(page.events.length <= 2);
      paged.push(...page.events);
      if (page.nextCursor === undefined) break;
      assert.ok(decodeTimelineCursor(page.nextCursor));
      cursor = page.nextCursor;
    }
    assert.deepEqual(
      paged.map((e) => e.eventRef),
      full.events.map((e) => e.eventRef),
    );
    assert.equal(new Set(paged.map((e) => e.eventRef)).size, paged.length);

    // Filter by kind, node (nodeId and observerId), and alert.
    const byAlert = timelineSurfaceSchema.parse(
      await (
        await request(
          `/api/timeline?alert=split-mode&from=${sameMs}&at=${sameMs}`,
        )
      ).json(),
    );
    assert.equal(byAlert.events.length, 1);
    assert.equal(byAlert.events[0]?.kind, "transitionEvent");

    const byObserver = timelineSurfaceSchema.parse(
      await (
        await request(`/api/timeline?node=router&kind=nodeRetired&at=${sameMs}`)
      ).json(),
    );
    assert.equal(byObserver.events.length, 1);
    assert.equal(byObserver.events[0]?.kind, "nodeRetired");

    const byNode = timelineSurfaceSchema.parse(
      await (
        await request(`/api/timeline?node=${splitNode.nodeId}&at=${sameMs}`)
      ).json(),
    );
    assert.ok(byNode.events.some((e) => e.kind === "disconnectionRecord"));
    assert.ok(byNode.events.some((e) => e.kind === "caseArchived"));
    assert.ok(
      byNode.events.every((e) =>
        e.kind === "caseArchived"
          ? e.nodeIds.includes(splitNode.nodeId)
          : e.kind === "transitionEvent"
            ? e.subjectNodeId === splitNode.nodeId
            : e.nodeId === splitNode.nodeId,
      ),
    );

    // Advance past sameMs + 365 days and verify retention coverage gap reporting.
    const futureNow = sameMs + rawRetentionMs + 10_000;
    world.clock.advance(futureNow - world.clock.now());
    const retainedFrom = futureNow - rawRetentionMs;
    const crossRetention = timelineSurfaceSchema.parse(
      await (
        await request(`/api/timeline?from=${sameMs}&at=${futureNow}`)
      ).json(),
    );
    assert.deepEqual(crossRetention.coverage, {
      status: "partial",
      retainedFrom,
      gaps: [{ from: sameMs, to: retainedFrom, reason: "retention" }],
    });

    const fullyExpired = timelineSurfaceSchema.parse(
      await (
        await request(`/api/timeline?from=${sameMs - 500}&at=${sameMs - 100}`)
      ).json(),
    );
    assert.deepEqual(fullyExpired.coverage, {
      status: "insufficient",
      retainedFrom,
      gaps: [{ from: sameMs - 500, to: sameMs - 100, reason: "retention" }],
    });
  });
});

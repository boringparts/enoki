import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import { startCenter, type CenterLogEvent } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import {
  briefSurfaceSchema,
  checkCatalogResponseSchema,
  checkDefinitionResponseSchema,
  checkEvaluationsResponseSchema,
  checkHistorySchema,
  checkResultResponseSchema,
  checkResultsCollectionSchema,
  checkRevisionResponseSchema,
  checkAvailabilityDetailSchema,
  encodeCheckEvaluationCursor,
  encodeCheckEvaluationId,
  lensResultsCollectionSchema,
  nodeDirectoryListSchema,
  nodeSurfaceSchema,
  recentCheckEvaluationLimit,
  recordedCheckEvaluationSchema,
  topologyLinkDetailResponseSchema,
  topologyWithStatusAndCheckLinksSchema,
} from "@enoki/core";
import { checkRawRetentionMs, rawRetentionMs } from "@enoki/db";
import {
  createScenarioClient,
  loadHighCardinalityNetwork,
  loadNetworkScenario,
  readScenarioSamples,
} from "@enoki/test-scenarios";

import {
  archivedObserver,
  centerRequest,
  metric,
  splitClientBackfillSamples,
} from "./center.ts";

void it("validates check catalog, definition, and revision query parameters after authentication", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    for (const [path, status, code] of [
      ["/api/checks?typo=1", 400, "invalid_query"],
      ["/api/checks?at=0&at=1", 400, "invalid_query"],
      ["/api/checks?node=a&node=b", 400, "invalid_query"],
      ["/api/checks?at=bad", 400, "invalid_observation_time"],
      ["/api/checks/absent/definition?typo=1", 400, "invalid_query"],
      ["/api/checks/absent/definition?at=1.5", 400, "invalid_observation_time"],
      ["/api/checks/absent/definition", 404, "check_not_found"],
      ["/api/checks/bad%2Fcheck/definition", 404, "check_not_found"],
      ["/api/checks/absent/revisions/1?at=0", 400, "invalid_query"],
      ["/api/checks/absent/revisions/0", 400, "invalid_revision_id"],
      ["/api/checks/absent/revisions/-1", 400, "invalid_revision_id"],
      ["/api/checks/absent/revisions/abc", 400, "invalid_revision_id"],
      ["/api/checks/absent/revisions/99", 404, "check_revision_not_found"],
      ["/api/checks/absent/result?typo=1", 400, "invalid_query"],
      ["/api/checks/absent/result?at=bad", 400, "invalid_observation_time"],
      ["/api/checks/absent/result", 404, "check_not_found"],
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

void it("lists active checks, filters by node, and reads definitions and revisions without evaluating checks", async () => {
  const logs: CenterLogEvent[] = [];
  const [sample] = readScenarioSamples("bypass-gateway", {
    observerId: "split",
    collectorId: "builtin:system",
  });
  assert.ok(sample);
  const world = await createTestWorld({
    now: sample.observedAt,
    log: (event) => logs.push(event),
  });
  await world.run(async () => {
    await archivedObserver(world)(sample);
    const request = centerRequest(world);
    const { nodes } = await (await request("/api/nodes")).json();
    const clientNode = nodes.find(
      (node: { title: string }) => node.title === "Bypass client",
    );
    assert.ok(clientNode);

    const beforePush = world.clock.now();
    world.clock.advance(100);
    const v1At = world.clock.now();
    const v1Source = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Split availability v1",
  source: "Bypass client",
  ttlSeconds: 60,
  debounce: 2,
  evaluate(ctx) {
    return ctx.self.metric("sys.uptime_seconds") >= ${metric(sample, "sys.uptime_seconds")} ? ctx.up("ok-v1") : ctx.down("low");
  },
} satisfies CheckDefinition;`;
    const v2Source = v1Source
      .replace("Split availability v1", "Split availability v2")
      .replace("ok-v1", "ok-v2");

    const pull1 = await (await request("/api/workspace/pull")).json();
    const push1 = await request("/api/workspace/push", "POST", {
      state: pull1.state,
      files: {
        ...pull1.files,
        "checks/split-availability.ts": v1Source,
        "checks/other.ts": v1Source.replace(
          "Split availability v1",
          "Other check",
        ),
      },
    });
    assert.equal(push1.status, 200, await push1.clone().text());

    world.clock.advance(100);
    const v2At = world.clock.now();
    const pull2 = await (await request("/api/workspace/pull")).json();
    const push2 = await request("/api/workspace/push", "POST", {
      state: pull2.state,
      files: { ...pull2.files, "checks/split-availability.ts": v2Source },
    });
    assert.equal(push2.status, 200, await push2.clone().text());

    world.clock.advance(100);
    const deletedAt = world.clock.now();
    const pull3 = await (await request("/api/workspace/pull")).json();
    const { "checks/split-availability.ts": _removed, ...remainingFiles } =
      pull3.files;
    const push3 = await request("/api/workspace/push", "POST", {
      state: pull3.state,
      files: remainingFiles,
    });
    assert.equal(push3.status, 200, await push3.clone().text());

    const evaluationsBeforeReads = logs.filter(
      (event) => event.event === "check_evaluation",
    ).length;
    assert.ok(evaluationsBeforeReads > 0);

    // Catalog before activation, during v1, and after deletion.
    const emptyCatalog = checkCatalogResponseSchema.parse(
      await (await request(`/api/checks?at=${beforePush}`)).json(),
    );
    assert.deepEqual(emptyCatalog, { at: beforePush, checks: [] });

    const v1Catalog = checkCatalogResponseSchema.parse(
      await (await request(`/api/checks?at=${v1At}`)).json(),
    );
    assert.deepEqual(
      v1Catalog.checks.map((c) => ({
        checkId: c.checkId,
        name: c.name,
        sourceId: c.sourceId,
        debounce: c.debounce,
      })),
      [
        {
          checkId: "other",
          name: "Other check",
          sourceId: clientNode.nodeId,
          debounce: 2,
        },
        {
          checkId: "split-availability",
          name: "Split availability v1",
          sourceId: clientNode.nodeId,
          debounce: 2,
        },
      ],
    );

    const filteredByTitle = checkCatalogResponseSchema.parse(
      await (
        await request(
          `/api/checks?at=${v2At}&node=${encodeURIComponent("Bypass client")}`,
        )
      ).json(),
    );
    assert.equal(filteredByTitle.checks.length, 2);

    const filteredAbsent = checkCatalogResponseSchema.parse(
      await (await request(`/api/checks?at=${v2At}&node=absent`)).json(),
    );
    assert.deepEqual(filteredAbsent, { at: v2At, checks: [] });

    const afterDeleteCatalog = checkCatalogResponseSchema.parse(
      await (await request(`/api/checks?at=${deletedAt}`)).json(),
    );
    assert.deepEqual(
      afterDeleteCatalog.checks.map((c) => c.checkId),
      ["other"],
    );

    // Revision history retains revisions up to at, including endedAt.
    const history = checkHistorySchema.parse(
      await (
        await request(`/api/checks/split-availability?at=${deletedAt}`)
      ).json(),
    );
    assert.equal(history.revisions.length, 2);
    const [rev2, rev1] = history.revisions;
    assert.ok(rev1 && rev2);
    assert.equal(rev1.activatedAt, v1At);
    assert.equal(rev1.endedAt, v2At);
    assert.equal(rev1.source, v1Source);
    assert.equal(rev2.activatedAt, v2At);
    assert.equal(rev2.endedAt, deletedAt);
    assert.equal(rev2.source, v2Source);

    // Definition distinguishes not-yet-active, active revisions, and deactivated.
    const defBefore = checkDefinitionResponseSchema.parse(
      await (
        await request(
          `/api/checks/split-availability/definition?at=${beforePush}`,
        )
      ).json(),
    );
    assert.deepEqual(defBefore, {
      at: beforePush,
      checkId: "split-availability",
      status: "inactive",
      firstActivatedAt: v1At,
    });

    const defV1 = checkDefinitionResponseSchema.parse(
      await (
        await request(`/api/checks/split-availability/definition?at=${v1At}`)
      ).json(),
    );
    assert.deepEqual(defV1, {
      at: v1At,
      checkId: "split-availability",
      status: "active",
      revisionId: rev1.revisionId,
      activatedAt: v1At,
      endedAt: v2At,
      header: {
        name: "Split availability v1",
        source: "Bypass client",
        ttlSeconds: 60,
        debounce: 2,
      },
      sourceId: clientNode.nodeId,
      source: v1Source,
    });

    const defAfterDelete = checkDefinitionResponseSchema.parse(
      await (
        await request(
          `/api/checks/split-availability/definition?at=${deletedAt}`,
        )
      ).json(),
    );
    assert.deepEqual(defAfterDelete, {
      at: deletedAt,
      checkId: "split-availability",
      status: "inactive",
      firstActivatedAt: v1At,
      latestEndedAt: deletedAt,
    });

    // Specific revision read and cross-check isolation.
    const revRead = checkRevisionResponseSchema.parse(
      await (
        await request(
          `/api/checks/split-availability/revisions/${rev1.revisionId}`,
        )
      ).json(),
    );
    assert.deepEqual(revRead, {
      checkId: "split-availability",
      revisionId: rev1.revisionId,
      activatedAt: v1At,
      endedAt: v2At,
      header: {
        name: "Split availability v1",
        source: "Bypass client",
        ttlSeconds: 60,
        debounce: 2,
      },
      source: v1Source,
    });

    const wrongCheckRevision = await request(
      `/api/checks/other/revisions/${rev1.revisionId}`,
    );
    assert.equal(wrongCheckRevision.status, 404);
    assert.deepEqual(await wrongCheckRevision.json(), {
      code: "check_revision_not_found",
    });

    // Reading catalog, definitions, history, and revisions must run zero check sandboxes.
    const evaluationsAfterReads = logs.filter(
      (event) => event.event === "check_evaluation",
    ).length;
    assert.equal(evaluationsAfterReads, evaluationsBeforeReads);
  });
});

void it("filters check catalog by dynamic VIP target owner across handover", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const scenario = await loadNetworkScenario(world, "bypass-gateway");
    const request = centerRequest(world);
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const push = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "checks/vip.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "VIP",
  source: "Primary client",
  target: { address: "192.168.2.254", scope: "lan" },
  ttlSeconds: 60,
  evaluate(ctx) { return ctx.up(ctx.target?.id); },
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());
    const tBefore = world.clock.now();
    await scenario.advance();
    const tAfter = world.clock.now();

    const topology = await (await request("/api/topology")).json();
    const primary = topology.nodes.find(
      (n: { title: string }) => n.title === "Primary router",
    );
    const bypass = topology.nodes.find(
      (n: { title: string }) => n.title === "Bypass router",
    );
    assert.ok(primary && bypass);

    const beforeForPrimary = checkCatalogResponseSchema.parse(
      await (
        await request(`/api/checks?at=${tBefore}&node=${primary.nodeId}`)
      ).json(),
    );
    assert.deepEqual(
      beforeForPrimary.checks.map((c) => ({
        checkId: c.checkId,
        targetId: c.targetId,
      })),
      [{ checkId: "vip", targetId: primary.nodeId }],
    );

    const afterForPrimary = checkCatalogResponseSchema.parse(
      await (
        await request(`/api/checks?at=${tAfter}&node=${primary.nodeId}`)
      ).json(),
    );
    assert.deepEqual(afterForPrimary.checks, []);

    const afterForBypass = checkCatalogResponseSchema.parse(
      await (
        await request(`/api/checks?at=${tAfter}&node=${bypass.nodeId}`)
      ).json(),
    );
    assert.deepEqual(
      afterForBypass.checks.map((c) => ({
        checkId: c.checkId,
        targetId: c.targetId,
      })),
      [{ checkId: "vip", targetId: bypass.nodeId }],
    );

    const vipBeforeResult = checkResultResponseSchema.parse(
      await (await request(`/api/checks/vip/result?at=${tBefore}`)).json(),
    );
    assert.equal(vipBeforeResult.status, "evaluated");
    if (vipBeforeResult.status === "evaluated") {
      assert.equal(vipBeforeResult.ownerNodeId, primary.nodeId);
      assert.equal(vipBeforeResult.verdict.detail, primary.nodeId);
    }

    const vipAfterResult = checkResultResponseSchema.parse(
      await (await request(`/api/checks/vip/result?at=${tAfter}`)).json(),
    );
    assert.equal(vipAfterResult.status, "evaluated");
    if (vipAfterResult.status === "evaluated") {
      assert.equal(vipAfterResult.ownerNodeId, bypass.nodeId);
      assert.equal(vipAfterResult.verdict.detail, bypass.nodeId);
    }
  });
});

void it("evaluates single check results across active, unknown, inactive, retired, insufficient, and failed states without side effects", async () => {
  const samples = readScenarioSamples("hybrid-home", {
    observerId: "proxy-2",
  });
  const [net1, net2] = samples.filter(
    (s) => s.collectorId === "builtin:network",
  );
  const sys = samples.find(
    (s) => typeof s.output.attributes?.["billing.reset_day"] === "number",
  );
  const [routerSys] = readScenarioSamples("hybrid-home", {
    observerId: "router",
    collectorId: "builtin:system",
  });
  assert.ok(net1 && net2 && sys && routerSys);
  const startAt = Math.min(
    sys.observedAt,
    net1.observedAt,
    routerSys.observedAt,
  );
  await (
    await createTestWorld({ now: startAt })
  ).run(async (world) => {
    const send = archivedObserver(world);
    for (const s of [sys, net1, routerSys].sort(
      (a, b) => a.observedAt - b.observedAt,
    ))
      await send(s);

    const request = centerRequest(world);
    const { nodes } = await (await request("/api/nodes")).json();
    const proxy2 = nodes.find((n: { title: string }) => n.title === "proxy-2");
    const router = nodes.find((n: { title: string }) => n.title === "router");
    assert.ok(proxy2 && router);

    const beforePush = world.clock.now();
    world.clock.advance(10);
    const v1At = world.clock.now();

    const pull1 = await (await request("/api/workspace/pull")).json();
    const push1 = await request("/api/workspace/push", "POST", {
      state: pull1.state,
      files: {
        ...pull1.files,
        "checks/attr-check.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Attr v1",
  source: "proxy-2",
  ttlSeconds: 600,
  evaluate(ctx) {
    const day = ctx.self.attr("billing.reset_day");
    return typeof day === "number" ? ctx.up("day=" + day) : ctx.unknown("no day");
  },
} satisfies CheckDefinition;`,
        "checks/metric-check.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Metric",
  source: "proxy-2",
  ttlSeconds: 30,
  evaluate(ctx) {
    const rx = ctx.self.metric("net.lan0.rx_bytes");
    return rx >= 0 ? ctx.degraded("rx=" + rx) : ctx.down("neg");
  },
} satisfies CheckDefinition;`,
        "checks/counter-check.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Counter",
  source: "proxy-2",
  ttlSeconds: 600,
  evaluate(ctx) {
    const d = ctx.self.counterDelta("net.lan0.rx_bytes", { monthlyResetDayAttr: "billing.reset_day" });
    return ctx.up("delta=" + d);
  },
} satisfies CheckDefinition;`,
        "checks/cross-check.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Cross",
  source: "router",
  target: { node: "proxy-2" },
  ttlSeconds: 600,
  evaluate(ctx) {
    return ctx.target?.onlineState === "up" ? ctx.up("target up") : ctx.down("target down");
  },
} satisfies CheckDefinition;`,
        "checks/explicit-unknown.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Explicit unknown",
  source: "router",
  ttlSeconds: 600,
  evaluate(ctx) {
    return ctx.unknown("waiting on external probe");
  },
} satisfies CheckDefinition;`,
        "checks/faulty.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Faulty",
  source: "proxy-2",
  ttlSeconds: 600,
  debounce: 2,
  evaluate(ctx) {
    if (ctx.at === "${new Date(net2.observedAt).toISOString()}" && ctx.self.metric("net.lan0.rx_bytes") > ${metric(net1, "net.lan0.rx_bytes")}) {
      throw new Error("boom in check");
    }
    return ctx.up("ok-before-boom");
  },
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(push1.status, 200, await push1.clone().text());

    // Only one counter sample so far -> counterDelta unavailable -> unknown (within raw retention).
    const counterSingle = checkResultResponseSchema.parse(
      await (
        await request(`/api/checks/counter-check/result?at=${v1At}`)
      ).json(),
    );
    assert.equal(counterSingle.status, "evaluated");
    assert.equal(counterSingle.verdict.state, "unknown");

    // Second counter sample makes delta available even with mid-month gap.
    await send(net2);
    const v2SampleAt = world.clock.now();
    const counterReady = checkResultResponseSchema.parse(
      await (
        await request(`/api/checks/counter-check/result?at=${v2SampleAt}`)
      ).json(),
    );
    assert.deepEqual(counterReady, {
      at: v2SampleAt,
      checkId: "counter-check",
      status: "evaluated",
      revisionId:
        counterSingle.status === "evaluated" ? counterSingle.revisionId : -1,
      name: "Counter",
      sourceId: proxy2.nodeId,
      ownerNodeId: proxy2.nodeId,
      verdict: {
        state: "up",
        detail: `delta=${metric(net2, "net.lan0.rx_bytes") - metric(net1, "net.lan0.rx_bytes")}`,
      },
    });

    // Cross-node check belongs to target nodeId and returns evaluated verdict.
    const crossResult = checkResultResponseSchema.parse(
      await (await request("/api/checks/cross-check/result")).json(),
    );
    assert.equal(crossResult.status, "evaluated");
    assert.equal(crossResult.sourceId, router.nodeId);
    assert.equal(crossResult.targetId, proxy2.nodeId);
    assert.equal(crossResult.ownerNodeId, proxy2.nodeId);

    // Explicit ctx.unknown returns evaluated with unknown verdict.
    const explicitUnknown = checkResultResponseSchema.parse(
      await (await request("/api/checks/explicit-unknown/result")).json(),
    );
    assert.equal(explicitUnknown.status, "evaluated");
    assert.deepEqual(explicitUnknown.verdict, {
      state: "unknown",
      detail: "waiting on external probe",
    });

    // Thrown error returns status: "failed" with check_evaluation_failed and lastConfirmed.
    const faultyResult = checkResultResponseSchema.parse(
      await (await request("/api/checks/faulty/result")).json(),
    );
    assert.equal(faultyResult.status, "failed");
    assert.equal(faultyResult.errorCode, "check_evaluation_failed");
    assert.equal(faultyResult.error, "boom in check");
    assert.equal(faultyResult.lastConfirmed?.verdict.state, "up");
    assert.equal(faultyResult.lastConfirmed?.verdict.detail, "ok-before-boom");

    // Push a timeout check and a revised attr-check, then check historical replay + timeout failure.
    world.clock.advance(10);
    const v2At = world.clock.now();
    const pull2 = await (await request("/api/workspace/pull")).json();
    const push2 = await request("/api/workspace/push", "POST", {
      state: pull2.state,
      files: {
        ...pull2.files,
        "checks/attr-check.ts": pull2.files["checks/attr-check.ts"].replace(
          'ctx.up("day=" + day)',
          'ctx.down("v2-override")',
        ),
        "checks/timeout.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Timeout",
  source: "proxy-2",
  ttlSeconds: 600,
  evaluate() {
    while (true) {}
  },
} satisfies CheckDefinition;`,
      },
      dryRun: false,
    });
    // dryRun=false activates timeout; wait: preview runs evaluateCheck!
    // In pushWorkspace, preview rejects checks that throw during push!
    assert.equal(push2.status, 422);

    // Push only revised attr-check, and verify timeout via conditional branch on time.
    const pull3 = await (await request("/api/workspace/pull")).json();
    const timeoutAt = v2At + 50;
    const push3 = await request("/api/workspace/push", "POST", {
      state: pull3.state,
      files: {
        ...pull3.files,
        "checks/attr-check.ts": pull3.files["checks/attr-check.ts"]
          .replace("Attr v1", "Attr v2")
          .replace('ctx.up("day=" + day)', 'ctx.down("v2-override")'),
        "checks/timeout.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Timeout",
  source: "proxy-2",
  ttlSeconds: 600,
  evaluate(ctx) {
    if (Date.parse(ctx.at) >= ${timeoutAt}) {
      while (true) {}
    }
    return ctx.up("fast");
  },
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(push3.status, 200, await push3.clone().text());

    // Before first activation -> inactive with firstActivatedAt.
    const beforeAttr = checkResultResponseSchema.parse(
      await (
        await request(`/api/checks/attr-check/result?at=${beforePush}`)
      ).json(),
    );
    assert.deepEqual(beforeAttr, {
      at: beforePush,
      checkId: "attr-check",
      status: "inactive",
      firstActivatedAt: v1At,
    });

    // At v1At -> evaluated against v1 revision!
    const v1Attr = checkResultResponseSchema.parse(
      await (await request(`/api/checks/attr-check/result?at=${v1At}`)).json(),
    );
    assert.equal(v1Attr.status, "evaluated");
    assert.equal(v1Attr.name, "Attr v1");
    assert.equal(v1Attr.verdict.state, "up");

    // At v2At -> evaluated against v2 revision!
    const v2Attr = checkResultResponseSchema.parse(
      await (await request(`/api/checks/attr-check/result?at=${v2At}`)).json(),
    );
    assert.equal(v2Attr.status, "evaluated");
    assert.equal(v2Attr.name, "Attr v2");
    assert.equal(v2Attr.verdict.state, "down");

    // Advance past timeoutAt -> the infinite check stops at its deterministic step budget.
    world.clock.advance(timeoutAt - world.clock.now());
    const timedOut = checkResultResponseSchema.parse(
      await (await request("/api/checks/timeout/result")).json(),
    );
    assert.equal(timedOut.status, "failed");
    assert.equal(timedOut.errorCode, "check_evaluation_failed");
    assert.match(timedOut.error, /step budget/u);

    // At 8 days (inside 365-day retention), metric and counter checks at v2SampleAt remain evaluated.
    assert.equal(rawRetentionMs, 365 * 24 * 3_600_000);
    const eightDays = 8 * 86_400_000;
    world.clock.advance(eightDays);
    const metric8d = checkResultResponseSchema.parse(
      await (
        await request(`/api/checks/metric-check/result?at=${v2SampleAt}`)
      ).json(),
    );
    assert.equal(metric8d.status, "evaluated");
    const counter8d = checkResultResponseSchema.parse(
      await (
        await request(`/api/checks/counter-check/result?at=${v2SampleAt}`)
      ).json(),
    );
    assert.equal(counter8d.status, "evaluated");

    // Advance past 365-day raw retention boundary -> metric and counter checks at v2SampleAt become insufficient,
    // while attr-check at v1At remains evaluated!
    world.clock.advance(rawRetentionMs + 1000 - eightDays);
    const retainedFrom = world.clock.now() - rawRetentionMs;
    const oldMetric = checkResultResponseSchema.parse(
      await (
        await request(`/api/checks/metric-check/result?at=${v2SampleAt}`)
      ).json(),
    );
    assert.deepEqual(oldMetric, {
      at: v2SampleAt,
      checkId: "metric-check",
      status: "insufficient",
      revisionId:
        oldMetric.status === "insufficient" ? oldMetric.revisionId : -1,
      name: "Metric",
      sourceId: proxy2.nodeId,
      ownerNodeId: proxy2.nodeId,
      coverage: { retainedFrom },
    });

    const oldCounter = checkResultResponseSchema.parse(
      await (
        await request(`/api/checks/counter-check/result?at=${v2SampleAt}`)
      ).json(),
    );
    assert.equal(oldCounter.status, "insufficient");
    if (oldCounter.status === "insufficient") {
      assert.equal(oldCounter.coverage.retainedFrom, retainedFrom);
    }

    const oldAttrStillWorks = checkResultResponseSchema.parse(
      await (await request(`/api/checks/attr-check/result?at=${v1At}`)).json(),
    );
    assert.equal(oldAttrStillWorks.status, "evaluated");
    if (oldAttrStillWorks.status === "evaluated") {
      assert.equal(oldAttrStillWorks.verdict.state, "up");
    }

    // Delete attr-check -> after deletion returns inactive with latestEndedAt.
    // The timed-out check must also leave the workspace before the next full-workspace gate.
    const pull4 = await (await request("/api/workspace/pull")).json();
    const {
      "checks/attr-check.ts": _drop,
      "checks/timeout.ts": _dropTimeout,
      ...withoutAttr
    } = pull4.files;
    const push4 = await request("/api/workspace/push", "POST", {
      state: pull4.state,
      files: withoutAttr,
    });
    assert.equal(push4.status, 200, await push4.clone().text());
    const deletedAt = world.clock.now();
    const afterDelete = checkResultResponseSchema.parse(
      await (
        await request(`/api/checks/attr-check/result?at=${deletedAt}`)
      ).json(),
    );
    assert.deepEqual(afterDelete, {
      at: deletedAt,
      checkId: "attr-check",
      status: "inactive",
      firstActivatedAt: v1At,
      latestEndedAt: deletedAt,
    });

    // Retire proxy-2 -> cross-check becomes inactive with retiredAt, and catalog omits it.
    world.clock.advance(10);
    const retiredAt = world.clock.now();
    assert.equal(
      (await request(`/api${proxy2.href}/retire`, "POST", {})).status,
      200,
    );
    const afterRetire = checkResultResponseSchema.parse(
      await (await request("/api/checks/cross-check/result")).json(),
    );
    assert.equal(afterRetire.status, "inactive");
    if (afterRetire.status === "inactive") {
      assert.equal(afterRetire.retiredAt, retiredAt);
    }
    const catalogAfterRetire = checkCatalogResponseSchema.parse(
      await (await request("/api/checks")).json(),
    );
    assert.equal(
      catalogAfterRetire.checks.some((c) => c.checkId === "cross-check"),
      false,
    );
  });
});

void it("agrees across single check, node detail, and brief when TTL expires between sweeps without adding heartbeats, transitions, or notifications", async (t) => {
  const notifications: string[] = [];
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    notifications.push(Buffer.concat(chunks).toString());
    res.writeHead(204).end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  t.after(() => {
    receiver.closeAllConnections();
    return new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const address = receiver.address();
  assert.ok(address && typeof address === "object");

  const [sample] = readScenarioSamples("bypass-gateway", {
    observerId: "split",
    collectorId: "builtin:system",
  });
  assert.ok(sample);
  const logs: CenterLogEvent[] = [];
  const world = await createTestWorld({
    now: sample.observedAt,
    log: (event) => logs.push(event),
  });
  await world.run(async () => {
    await archivedObserver(world)(sample);
    const request = centerRequest(world);
    assert.equal(
      (
        await request("/api/notification-sink", "PUT", {
          url: `http://127.0.0.1:${address.port}/events`,
        })
      ).status,
      204,
    );
    const { state, files } = await (
      await request("/api/workspace/pull")
    ).json();
    const push = await request("/api/workspace/push", "POST", {
      state,
      files: {
        ...files,
        "checks/fresh.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Fresh",
  source: "Bypass client",
  ttlSeconds: 30,
  evaluate(ctx) {
    ctx.self.metric("sys.uptime_seconds");
    return ctx.up();
  },
} satisfies CheckDefinition;`,
        "checks/unrelated.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Unrelated",
  source: "Bypass client",
  ttlSeconds: 60,
  evaluate(ctx) { return ctx.up("still up"); },
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    // Advance to the sweep tick where the 30s TTL is still valid.
    world.clock.advance(30_000);
    const beforeExpire = checkResultsCollectionSchema.parse(
      await (
        await request("/api/check-results?include=recent,availability")
      ).json(),
    );
    const freshCheck = beforeExpire.items.find((c) => c.checkId === "fresh");
    assert.ok(freshCheck?.status === "evaluated");
    assert.equal(freshCheck.verdict.state, "up");
    const sourceNodeId = freshCheck.sourceId;

    // Advance 1ms between sweeps so TTL expires, then read repeatedly.
    const betweenSweeps = world.clock.advance(1);
    for (let round = 0; round < 3; round++) {
      for (const query of ["", `?at=${betweenSweeps}`]) {
        const single = checkResultResponseSchema.parse(
          await (await request(`/api/checks/fresh/result${query}`)).json(),
        );
        assert.equal(single.status, "evaluated");
        if (single.status === "evaluated") {
          assert.equal(single.verdict.state, "unknown");
          const detail = await (
            await request(`/api/nodes/${sourceNodeId}${query}`)
          ).json();
          const detailCheck = detail.checks.find(
            (c: { checkId: string }) => c.checkId === "fresh",
          );
          assert.deepEqual(detailCheck.verdict, single.verdict);

          const brief = await (await request(`/api/brief${query}`)).json();
          const briefNode = brief.nodes.find(
            (n: { nodeId: string }) => n.nodeId === sourceNodeId,
          );
          const briefCheck = briefNode.checks.find(
            (c: { checkId: string }) => c.checkId === "fresh",
          );
          assert.deepEqual(briefCheck.verdict, single.verdict);
        }
      }
    }

    const duringChecks = checkResultsCollectionSchema.parse(
      await (
        await request("/api/check-results?include=recent,availability")
      ).json(),
    );
    assert.deepEqual(
      duringChecks.items.find((c) => c.checkId === "fresh")?.availability
        ?.counts,
      freshCheck.availability?.counts,
    );
    const duringTimeline = await (await request("/api/timeline")).json();
    assert.equal(
      duringTimeline.events.filter(
        (e: { kind: string; checkId?: string }) =>
          e.kind === "transitionEvent" && typeof e.checkId === "string",
      ).length,
      0,
    );
    assert.equal(notifications.length, 0);
  });
});

void it(
  "diagnoses single-check definition and evaluation overhead against composite node surfaces on the high-cardinality archive",
  { timeout: 120_000 },
  async (t) => {
    const logs: CenterLogEvent[] = [];
    const world = await createTestWorld({
      log: (event) => logs.push(event),
    });
    await world.run(async () => {
      const at = await loadHighCardinalityNetwork(world);
      const request = centerRequest(world);

      async function measure(path: string) {
        const evalOffset = logs.length;
        const started = performance.now();
        const response = await request(path);
        const text = await response.text();
        const elapsedMs = Math.round(performance.now() - started);
        assert.equal(response.status, 200, path);
        const evaluations = logs
          .slice(evalOffset)
          .filter((event) => event.event === "check_evaluation").length;
        return {
          body: JSON.parse(text) as unknown,
          bytes: Buffer.byteLength(text),
          elapsedMs,
          evaluations,
        };
      }

      const catalogCall = await measure(`/api/checks?at=${at}`);
      const catalog = checkCatalogResponseSchema.parse(catalogCall.body);
      assert.ok(catalog.checks.length >= 40);
      assert.equal(catalogCall.evaluations, 0);

      const localEntry = catalog.checks.find(
        (c) => c.targetId === undefined && c.checkId !== "backup-counter",
      );
      const crossDownEntry = catalog.checks.find(
        (c) => c.targetId !== undefined && c.name.startsWith("Peer online"),
      );
      assert.ok(localEntry && crossDownEntry && crossDownEntry.targetId);

      const defCall = await measure(
        `/api/checks/${localEntry.checkId}/definition?at=${at}`,
      );
      const def = checkDefinitionResponseSchema.parse(defCall.body);
      assert.equal(def.status, "active");
      assert.equal(defCall.evaluations, 0);

      const revCall = await measure(
        `/api/checks/${localEntry.checkId}/revisions/${localEntry.revisionId}`,
      );
      checkRevisionResponseSchema.parse(revCall.body);
      assert.equal(revCall.evaluations, 0);

      const singleLocalCall = await measure(
        `/api/checks/${localEntry.checkId}/result?at=${at}`,
      );
      const singleLocal = checkResultResponseSchema.parse(singleLocalCall.body);
      assert.equal(singleLocal.status, "evaluated");
      assert.equal(singleLocalCall.evaluations, 1);

      const counterCall = await measure(
        `/api/checks/backup-counter/result?at=${at}`,
      );
      const counterResult = checkResultResponseSchema.parse(counterCall.body);
      assert.equal(counterResult.status, "evaluated");
      assert.equal(counterCall.evaluations, 1);

      const singleCrossCall = await measure(
        `/api/checks/${crossDownEntry.checkId}/result?at=${at}`,
      );
      const singleCross = checkResultResponseSchema.parse(singleCrossCall.body);
      assert.equal(singleCross.status, "evaluated");
      assert.equal(singleCrossCall.evaluations, 1);

      const nodeCall = await measure(
        `/api/nodes/${singleLocal.ownerNodeId}?at=${at}`,
      );
      const nodeBody = nodeCall.body as {
        checks: Array<{ checkId: string; verdict: unknown }>;
      };
      const nodeLocal = nodeBody.checks.find(
        (c) => c.checkId === localEntry.checkId,
      );
      assert.ok(nodeLocal && singleLocal.status === "evaluated");
      assert.deepEqual(nodeLocal.verdict, singleLocal.verdict);
      assert.ok(nodeCall.evaluations < catalog.checks.length);

      const briefCall = await measure(`/api/brief?at=${at}`);
      const checkResultsCall = await measure(
        `/api/check-results?at=${at}&include=recent,availability`,
      );
      const checkResults = checkResultsCollectionSchema.parse(
        checkResultsCall.body,
      );
      const checkLocal = checkResults.items.find(
        (c) => c.checkId === localEntry.checkId,
      );
      assert.ok(checkLocal?.status === "evaluated");
      assert.deepEqual(checkLocal.verdict, singleLocal.verdict);
      assert.equal(briefCall.evaluations, catalog.checks.length);
      assert.equal(checkResultsCall.evaluations, catalog.checks.length);

      const globalLensCall = await measure(
        `/api/lens-results?at=${at}&scope=global`,
      );
      const globalLenses = lensResultsCollectionSchema.parse(
        globalLensCall.body,
      );
      assert.deepEqual(globalLenses.items, []);

      const nodeResultsCall = await measure(
        `/api/check-results?at=${at}&node=${encodeURIComponent(singleLocal.ownerNodeId)}&include=recent,availability`,
      );
      const nodeResults = checkResultsCollectionSchema.parse(
        nodeResultsCall.body,
      );
      assert.ok(nodeResultsCall.evaluations < catalog.checks.length);
      assert.ok(
        nodeResults.items.some(
          (item) =>
            item.checkId === localEntry.checkId &&
            item.status === "evaluated" &&
            item.availability?.availability !== undefined &&
            item.recent !== undefined,
        ),
      );

      t.diagnostic(
        [
          `catalog: ${catalogCall.evaluations} evals, ${catalogCall.bytes} B, ${catalogCall.elapsedMs} ms`,
          `definition: ${defCall.evaluations} evals, ${defCall.bytes} B, ${defCall.elapsedMs} ms`,
          `revision: ${revCall.evaluations} evals, ${revCall.bytes} B, ${revCall.elapsedMs} ms`,
          `single-local: ${singleLocalCall.evaluations} evals, ${singleLocalCall.bytes} B, ${singleLocalCall.elapsedMs} ms`,
          `single-counter: ${counterCall.evaluations} evals, ${counterCall.bytes} B, ${counterCall.elapsedMs} ms`,
          `single-cross: ${singleCrossCall.evaluations} evals, ${singleCrossCall.bytes} B, ${singleCrossCall.elapsedMs} ms`,
          `node-detail: ${nodeCall.evaluations} evals, ${nodeCall.bytes} B, ${nodeCall.elapsedMs} ms`,
          `brief: ${briefCall.evaluations} evals, ${briefCall.bytes} B, ${briefCall.elapsedMs} ms`,
          `check-results: ${checkResultsCall.evaluations} evals, ${checkResultsCall.bytes} B, ${checkResultsCall.elapsedMs} ms`,
          `lens-results-global: ${globalLensCall.evaluations} evals, ${globalLensCall.bytes} B, ${globalLensCall.elapsedMs} ms`,
        ].join(" | "),
      );
    });
  },
);

void it("reports insufficient when querying a legacy database whose target time only retains metric_hours", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-legacy-check-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "center.db");
  const start = Date.UTC(2025, 0, 1);
  const hour = 3_600_000;
  const day = 24 * hour;

  const old = new DatabaseSync(databasePath);
  old.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE edge_tokens (observer_id TEXT NOT NULL PRIMARY KEY, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL) STRICT;
    CREATE TABLE observations (observer_id TEXT NOT NULL, envelope_id TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY (observer_id, envelope_id)) STRICT;
    CREATE TABLE topology_nodes (id INTEGER PRIMARY KEY, alias_of INTEGER REFERENCES topology_nodes(id)) STRICT;
    CREATE TABLE topology_identities (identity TEXT PRIMARY KEY NOT NULL, node_id INTEGER NOT NULL REFERENCES topology_nodes(id)) STRICT;
    CREATE TABLE self_observations (observer_id TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY (observer_id, observed_at)) STRICT;
    CREATE TABLE attribute_confirmations (node_id INTEGER NOT NULL, key TEXT NOT NULL, authority TEXT NOT NULL, value TEXT NOT NULL, observer_id TEXT NOT NULL, collector_id TEXT NOT NULL, collector_version TEXT NOT NULL, envelope_id TEXT NOT NULL, observed_at INTEGER NOT NULL) STRICT;
    CREATE TABLE attribute_revisions (node_id INTEGER NOT NULL, key TEXT NOT NULL, authority TEXT NOT NULL, value TEXT NOT NULL, previous_value TEXT, first_ms INTEGER NOT NULL, last_confirmed_ms INTEGER NOT NULL, PRIMARY KEY (node_id, key, authority, first_ms)) STRICT;
    CREATE TABLE metric_series (id INTEGER PRIMARY KEY, observer_id TEXT NOT NULL, collector_id TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, unit TEXT NOT NULL, first_at INTEGER NOT NULL, UNIQUE (observer_id, collector_id, key, kind, unit)) STRICT;
    CREATE TABLE metric_samples (series_id INTEGER NOT NULL REFERENCES metric_series(id), observed_at INTEGER NOT NULL, envelope_id TEXT NOT NULL, sample_index INTEGER NOT NULL, value REAL NOT NULL, previous_value REAL, PRIMARY KEY (series_id, observed_at, envelope_id, sample_index)) STRICT;
    CREATE INDEX metric_samples_by_age ON metric_samples(observed_at);
    CREATE TABLE metric_hours (series_id INTEGER NOT NULL REFERENCES metric_series(id), hour_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (series_id, hour_at)) STRICT;
    CREATE INDEX metric_hours_by_age ON metric_hours(hour_at);

    INSERT INTO topology_nodes VALUES (1, NULL);
    INSERT INTO topology_identities VALUES ('observer:router', 1);
    INSERT INTO self_observations VALUES ('router', ${start + hour});
    INSERT INTO self_observations VALUES ('router', ${start + 2 * hour});
    INSERT INTO metric_series VALUES (1, 'router', 'network', 'sys.load_1m', 'gauge', 'count', ${start});
    INSERT INTO metric_hours VALUES (1, ${start + hour}, '${JSON.stringify({ kind: "gauge", count: 2, lastAt: start + 1.5 * hour, min: 1.5, avg: 2.5, max: 3.5 })}');
    INSERT INTO observations VALUES ('router', 'e-raw', ${start + 2 * hour});
    INSERT INTO attribute_confirmations VALUES (1, 'sys.name', 'self', '"router"', 'router', 'network', '0.8.0', 'e-raw', ${start + 2 * hour});
    INSERT INTO attribute_revisions VALUES (1, 'sys.name', 'self', '"router"', NULL, ${start + 2 * hour}, ${start + 2 * hour});
    INSERT INTO metric_samples VALUES (1, ${start + 2 * hour}, 'e-raw', 0, 4.25, NULL);
  `);
  old.close();

  let now = start + 10 * day;
  const center = await startCenter({
    adminToken: "legacy-checks-admin",
    databasePath,
    port: 0,
    clock: { now: () => now },
    log() {},
  });
  try {
    const request = centerRequest({
      ...center,
      adminToken: "legacy-checks-admin",
    });
    const pull = await (await request("/api/workspace/pull")).json();
    now = start + hour;
    const push = await request("/api/workspace/push", "POST", {
      state: pull.state,
      files: {
        ...pull.files,
        "checks/load.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Load",
  source: "router",
  ttlSeconds: 600,
  evaluate(ctx) {
    return ctx.self.metric("sys.load_1m") < 5 ? ctx.up("ok") : ctx.down("high");
  },
} satisfies CheckDefinition;`,
      },
      at: new Date(start + 2 * hour).toISOString(),
    });
    assert.equal(push.status, 200, await push.clone().text());

    now = start + 10 * day;
    const result = checkResultResponseSchema.parse(
      await (
        await request(`/api/checks/load/result?at=${start + 1.5 * hour}`)
      ).json(),
    );
    assert.equal(result.status, "insufficient");
    if (result.status === "insufficient") {
      assert.equal(result.coverage.retainedFrom, now - rawRetentionMs);
    }
    const collectionInsufficient = checkResultsCollectionSchema.parse(
      await (
        await request(`/api/check-results?at=${start + 1.5 * hour}`)
      ).json(),
    );
    assert.equal(collectionInsufficient.items.length, 1);
    assert.equal(collectionInsufficient.items[0]?.status, "insufficient");
    if (collectionInsufficient.items[0]?.status === "insufficient") {
      assert.equal(
        collectionInsufficient.items[0].coverage.retainedFrom,
        now - rawRetentionMs,
      );
    }
  } finally {
    await center.close();
  }
});

void it("validates check evaluation list and single evaluation parameters after authentication", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    const validId = encodeCheckEvaluationId(1000, "sweep:0");
    const wrongTypeCursor = encodeCheckEvaluationId(1000, "sweep:0");
    for (const [path, status, code] of [
      ["/api/checks/absent/evaluations?typo=1", 400, "invalid_query"],
      ["/api/checks/absent/evaluations?at=0&at=1", 400, "invalid_query"],
      [
        "/api/checks/absent/evaluations?at=bad",
        400,
        "invalid_observation_time",
      ],
      [
        "/api/checks/absent/evaluations?from=bad&at=10",
        400,
        "invalid_evaluation_window",
      ],
      [
        "/api/checks/absent/evaluations?from=20&at=10",
        400,
        "invalid_evaluation_window",
      ],
      [
        "/api/checks/absent/evaluations?limit=0",
        400,
        "invalid_evaluation_window",
      ],
      [
        "/api/checks/absent/evaluations?limit=1001",
        400,
        "invalid_evaluation_window",
      ],
      [
        "/api/checks/absent/evaluations?limit=1.5",
        400,
        "invalid_evaluation_window",
      ],
      [
        "/api/checks/absent/evaluations?limit=abc",
        400,
        "invalid_evaluation_window",
      ],
      ["/api/checks/absent/evaluations?cursor=bad", 400, "invalid_cursor"],
      [
        `/api/checks/absent/evaluations?cursor=${wrongTypeCursor}`,
        400,
        "invalid_cursor",
      ],
      ["/api/checks/absent/evaluations", 404, "check_not_found"],
      ["/api/checks/bad%2Fcheck/evaluations", 404, "check_not_found"],
      [`/api/checks/absent/evaluations/${validId}?at=0`, 400, "invalid_query"],
      [
        "/api/checks/absent/evaluations/not-an-eval-id",
        400,
        "invalid_evaluation_id",
      ],
      [
        `/api/checks/absent/evaluations/${encodeCheckEvaluationCursor(1000, "sweep:0")}`,
        400,
        "invalid_evaluation_id",
      ],
      [`/api/checks/absent/evaluations/${validId}`, 404, "check_not_found"],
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

void it("records real evaluations across arrival, revision, sweep, backfill non-overwrite, restart, and 365-day boundary", async () => {
  const logs: CenterLogEvent[] = [];
  const { initial, beforeSweep, backfill, sweepAt } =
    splitClientBackfillSamples();

  const world = await createTestWorld({
    now: initial.observedAt,
    log: (event) => logs.push(event),
  });
  await world.run(async () => {
    const client = createScenarioClient(world);
    const { edgeToken } = await client.issueEdgeToken(initial.observerId);
    await client.ingest(edgeToken, initial);
    world.clock.advance(beforeSweep.observedAt - world.clock.now());
    await client.ingest(edgeToken, beforeSweep);

    const request = centerRequest(world);
    const lateArriveAt = sweepAt + 600_000;
    const failAt = lateArriveAt + 30_000;
    const pull1 = await (await request("/api/workspace/pull")).json();
    const push1 = await request("/api/workspace/push", "POST", {
      state: pull1.state,
      files: {
        ...pull1.files,
        "checks/fresh.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Fresh",
  source: "Bypass client",
  ttlSeconds: 10,
  evaluate(ctx) {
    if (Date.parse(ctx.at) >= ${failAt}) {
      throw new Error("boom-after-late");
    }
    const v = ctx.self.metric("sys.uptime_seconds");
    return v >= 0 ? ctx.up("fresh-v1") : ctx.down("neg");
  },
} satisfies CheckDefinition;`,
        "checks/other.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Other",
  source: "Bypass client",
  ttlSeconds: 60,
  evaluate(ctx) { return ctx.up("other"); },
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(push1.status, 200, await push1.clone().text());
    const revisionAt = world.clock.now();

    // At the sweep, the last received reading is older than the check TTL.
    world.clock.advance(sweepAt - world.clock.now());
    const beforeBackfillList = checkEvaluationsResponseSchema.parse(
      await (await request("/api/checks/fresh/evaluations")).json(),
    );
    assert.equal(beforeBackfillList.status, "available");
    const sweepEval = beforeBackfillList.evaluations.find(
      (e) => e.observedAt === sweepAt,
    );
    assert.ok(sweepEval);
    assert.deepEqual(sweepEval.outcome, {
      status: "evaluated",
      verdict: {
        state: "unknown",
        detail: "sys.uptime_seconds is missing or older than 10s.",
      },
    });

    // Ten minutes later, the reading observed one second before the sweep arrives.
    world.clock.advance(lateArriveAt - world.clock.now());
    await client.ingest(edgeToken, backfill);

    // Re-evaluating at sweepAt now passes, while the original sweep heartbeat stays unknown!
    const reEvaluated = checkResultResponseSchema.parse(
      await (await request(`/api/checks/fresh/result?at=${sweepAt}`)).json(),
    );
    assert.equal(reEvaluated.status, "evaluated");
    if (reEvaluated.status === "evaluated") {
      assert.deepEqual(reEvaluated.verdict, {
        state: "up",
        detail: "fresh-v1",
      });
    }

    const originalById = recordedCheckEvaluationSchema.parse(
      await (
        await request(`/api/checks/fresh/evaluations/${sweepEval.evaluationId}`)
      ).json(),
    );
    assert.deepEqual(originalById, sweepEval);

    const lateEvalId = encodeCheckEvaluationId(
      backfill.observedAt,
      JSON.stringify(["envelope", backfill.observerId, backfill.envelopeId]),
    );
    assert.equal(
      (await request(`/api/checks/fresh/evaluations/${lateEvalId}`)).status,
      200,
    );
    // Cross-check isolation: fresh's envelope evaluation does not resolve under other.
    assert.equal(
      (await request(`/api/checks/other/evaluations/${lateEvalId}`)).status,
      404,
    );

    // Triggering a live failure on the next sweep records check_evaluation_failed with lastConfirmed,
    // and revising the check records a new revision heartbeat.
    world.clock.advance(30_000);
    const afterRestartFailSweep = world.clock.now();
    await world.restart();
    const restartedRequest = centerRequest(world);

    // Resend the same late envelope after restart (must stay deduplicated & keep original heartbeat).
    await createScenarioClient(world).ingest(edgeToken, backfill);
    assert.deepEqual(
      recordedCheckEvaluationSchema.parse(
        await (
          await restartedRequest(
            `/api/checks/fresh/evaluations/${sweepEval.evaluationId}`,
          )
        ).json(),
      ),
      sweepEval,
    );

    const evalCountBeforeRead = logs.filter(
      (event) => event.event === "check_evaluation",
    ).length;

    // Paginate all evaluations (revision, unknown sweep, late envelope, failed sweeps).
    const page1 = checkEvaluationsResponseSchema.parse(
      await (
        await restartedRequest("/api/checks/fresh/evaluations?limit=2")
      ).json(),
    );
    assert.equal(page1.status, "available");
    assert.equal(page1.evaluations.length, 2);
    assert.ok(page1.nextCursor);
    const failedEntry = page1.evaluations[0];
    assert.ok(failedEntry);
    assert.equal(failedEntry.observedAt, afterRestartFailSweep);
    assert.equal(failedEntry.outcome.status, "failed");
    if (failedEntry.outcome.status === "failed") {
      assert.equal(failedEntry.outcome.errorCode, "check_evaluation_failed");
      assert.equal(failedEntry.outcome.error, "boom-after-late");
      assert.deepEqual(failedEntry.outcome.lastConfirmed, {
        verdict: {
          state: "unknown",
          detail: "sys.uptime_seconds is missing or older than 10s.",
        },
        confirmedAt: lateArriveAt,
      });
    }

    const page2 = checkEvaluationsResponseSchema.parse(
      await (
        await restartedRequest(
          `/api/checks/fresh/evaluations?limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`,
        )
      ).json(),
    );
    assert.equal(page2.evaluations.length, 2);

    const collected = [...page1.evaluations, ...page2.evaluations];
    let cursor = page2.nextCursor;
    while (cursor !== undefined) {
      const next = checkEvaluationsResponseSchema.parse(
        await (
          await restartedRequest(
            `/api/checks/fresh/evaluations?limit=2&cursor=${encodeURIComponent(cursor)}`,
          )
        ).json(),
      );
      collected.push(...next.evaluations);
      cursor = next.nextCursor;
    }
    assert.ok(
      collected.some((e) => e.observedAt === revisionAt),
      "expected initial revision heartbeat",
    );
    assert.ok(
      collected.some(
        (e) =>
          e.observedAt === backfill.observedAt &&
          e.outcome.status === "evaluated" &&
          e.outcome.verdict.state === "up",
      ),
      "expected backfilled envelope heartbeat at original observedAt",
    );
    assert.ok(
      collected.some(
        (e) =>
          e.observedAt === sweepAt &&
          e.evaluationId === sweepEval.evaluationId &&
          e.outcome.status === "evaluated" &&
          e.outcome.verdict.state === "unknown",
      ),
      "expected preserved unknown sweep heartbeat",
    );
    assert.equal(
      logs.filter((event) => event.event === "check_evaluation").length,
      evalCountBeforeRead,
    );

    // 365-day boundary: at exactly 365 days, sweepEval is still readable; 1ms later it expires.
    const exactBoundary = sweepAt + checkRawRetentionMs;
    world.clock.advance(exactBoundary - world.clock.now());
    assert.equal(
      (
        await restartedRequest(
          `/api/checks/fresh/evaluations/${sweepEval.evaluationId}`,
        )
      ).status,
      200,
    );
    world.clock.advance(1);
    assert.equal(
      (
        await restartedRequest(
          `/api/checks/fresh/evaluations/${sweepEval.evaluationId}`,
        )
      ).status,
      404,
    );
    const expiredWindow = checkEvaluationsResponseSchema.parse(
      await (
        await restartedRequest(
          `/api/checks/fresh/evaluations?from=${revisionAt}&at=${sweepAt}`,
        )
      ).json(),
    );
    assert.equal(expiredWindow.status, "insufficient");
    assert.deepEqual(expiredWindow.evaluations, []);
    assert.deepEqual(expiredWindow.gaps, [
      { from: revisionAt, to: sweepAt, reason: "retention" },
    ]);

    const partialWindow = checkEvaluationsResponseSchema.parse(
      await (
        await restartedRequest(
          `/api/checks/fresh/evaluations?from=${revisionAt}&at=${lateArriveAt}`,
        )
      ).json(),
    );
    assert.equal(partialWindow.status, "partial");
    assert.deepEqual(partialWindow.gaps, [
      {
        from: revisionAt,
        to: world.clock.now() - checkRawRetentionMs,
        reason: "retention",
      },
    ]);
  });
});

void it("replays legacy check_hours stats, preserves legacy unknown records, and reports hourly_only gaps via HTTP", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "enoki-http-legacy-evals-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "center.db");
  const start = Date.UTC(2025, 0, 1);
  const hour = 3_600_000;
  const day = 24 * hour;

  const old = new DatabaseSync(databasePath);
  old.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE edge_tokens (observer_id TEXT NOT NULL PRIMARY KEY, hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL) STRICT;
    CREATE TABLE observations (observer_id TEXT NOT NULL, envelope_id TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY (observer_id, envelope_id)) STRICT;
    CREATE TABLE topology_nodes (id INTEGER PRIMARY KEY, alias_of INTEGER REFERENCES topology_nodes(id)) STRICT;
    CREATE TABLE topology_identities (identity TEXT PRIMARY KEY NOT NULL, node_id INTEGER NOT NULL REFERENCES topology_nodes(id)) STRICT;
    CREATE TABLE self_observations (observer_id TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY (observer_id, observed_at)) STRICT;
    CREATE TABLE attribute_confirmations (node_id INTEGER NOT NULL, key TEXT NOT NULL, authority TEXT NOT NULL, value TEXT NOT NULL, observer_id TEXT NOT NULL, collector_id TEXT NOT NULL, collector_version TEXT NOT NULL, envelope_id TEXT NOT NULL, observed_at INTEGER NOT NULL) STRICT;
    CREATE TABLE attribute_revisions (node_id INTEGER NOT NULL, key TEXT NOT NULL, authority TEXT NOT NULL, value TEXT NOT NULL, previous_value TEXT, first_ms INTEGER NOT NULL, last_confirmed_ms INTEGER NOT NULL, PRIMARY KEY (node_id, key, authority, first_ms)) STRICT;
    CREATE TABLE rule_revisions (revision_id INTEGER PRIMARY KEY, path TEXT NOT NULL, source TEXT NOT NULL, hash TEXT NOT NULL, javascript TEXT NOT NULL, binding TEXT NOT NULL, activated_at INTEGER NOT NULL, ended_at INTEGER) STRICT;
    CREATE TABLE check_evaluations (path TEXT NOT NULL, trigger TEXT NOT NULL, observed_at INTEGER NOT NULL, revision_id INTEGER NOT NULL REFERENCES rule_revisions(revision_id), state TEXT NOT NULL, detail TEXT NOT NULL, signals TEXT NOT NULL, PRIMARY KEY (path, trigger)) STRICT;
    CREATE TABLE check_hours (path TEXT NOT NULL, hour_at INTEGER NOT NULL, state TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (path, hour_at, state)) STRICT;

    INSERT INTO topology_nodes VALUES (1, NULL);
    INSERT INTO topology_identities VALUES ('observer:router', 1);
    INSERT INTO self_observations VALUES ('router', ${start + 8 * day});
    INSERT INTO attribute_confirmations VALUES (1, 'sys.name', 'self', '"router"', 'router', 'network', '0.8.0', 'e1', ${start + 8 * day});
    INSERT INTO attribute_revisions VALUES (1, 'sys.name', 'self', '"router"', NULL, ${start + 8 * day}, ${start + 8 * day});
    INSERT INTO rule_revisions VALUES (
      1,
      'checks/legacy.ts',
      'export default { name: "Legacy", source: "router", ttlSeconds: 60, evaluate(ctx) { return ctx.up("ok"); } };',
      'h1',
      'exports.default = { name: "Legacy", source: "router", ttlSeconds: 60, evaluate(ctx) { return ctx.up("ok"); } };',
      '{"kind":"check","header":{"name":"Legacy","source":"router","ttlSeconds":60},"sourceId":"n00000001","refs":{}}',
      ${start},
      NULL
    );
    INSERT INTO check_hours VALUES ('checks/legacy.ts', ${start + hour}, 'up', 4);
    INSERT INTO check_hours VALUES ('checks/legacy.ts', ${start + hour}, 'down', 1);
    INSERT INTO check_evaluations VALUES ('checks/legacy.ts', 'sweep:${start + 8 * day}', ${start + 8 * day}, 1, 'unknown', 'legacy unknown detail', '[]');
  `);
  old.close();

  const now = start + 10 * day;
  const center = await startCenter({
    adminToken: "legacy-evals-admin",
    databasePath,
    port: 0,
    clock: { now: () => now },
    log() {},
  });
  try {
    const request = centerRequest({
      ...center,
      adminToken: "legacy-evals-admin",
    });

    const historicalResults = checkResultsCollectionSchema.parse(
      await (
        await request(
          `/api/check-results?at=${start + 8 * day}&include=recent,availability`,
        )
      ).json(),
    );
    const historicalLegacy = historicalResults.items.find(
      (c) => c.checkId === "legacy",
    );
    assert.deepEqual(historicalLegacy?.availability?.counts, {
      up: 4,
      degraded: 0,
      down: 1,
      unknown: 1,
    });
    const currentResults = checkResultsCollectionSchema.parse(
      await (
        await request("/api/check-results?include=recent,availability")
      ).json(),
    );
    const currentLegacy = currentResults.items.find(
      (c) => c.checkId === "legacy",
    );
    assert.deepEqual(currentLegacy?.availability?.counts, {
      up: 5,
      degraded: 0,
      down: 1,
      unknown: 1,
    });

    assert.equal(
      (
        await request(
          `/api/checks/legacy/evaluations/${encodeCheckEvaluationId(start, "sweep:missing")}`,
        )
      ).status,
      404,
    );
    assert.deepEqual(
      await (
        await request(
          `/api/checks/legacy/evaluations/${encodeCheckEvaluationId(start, "sweep:missing")}`,
        )
      ).json(),
      { code: "check_evaluation_not_found" },
    );

    const hourlyOnly = checkEvaluationsResponseSchema.parse(
      await (
        await request(
          `/api/checks/legacy/evaluations?from=${start + hour}&at=${start + 2 * hour}`,
        )
      ).json(),
    );
    assert.equal(hourlyOnly.status, "insufficient");
    assert.deepEqual(hourlyOnly.evaluations, []);
    assert.deepEqual(hourlyOnly.gaps, [
      { from: start + hour, to: start + 2 * hour, reason: "hourly_only" },
    ]);

    const mixed = checkEvaluationsResponseSchema.parse(
      await (
        await request(
          `/api/checks/legacy/evaluations?from=${start + hour}&at=${start + 8 * day}`,
        )
      ).json(),
    );
    assert.equal(mixed.status, "partial");
    assert.deepEqual(mixed.gaps, [
      { from: start + hour, to: start + 2 * hour, reason: "hourly_only" },
    ]);
    const legacyUnknown = mixed.evaluations.find(
      (e) => e.observedAt === start + 8 * day,
    );
    assert.ok(legacyUnknown);
    assert.deepEqual(legacyUnknown.outcome, {
      status: "evaluated",
      verdict: { state: "unknown", detail: "legacy unknown detail" },
    });

    const singleLegacyUnknown = recordedCheckEvaluationSchema.parse(
      await (
        await request(
          `/api/checks/legacy/evaluations/${legacyUnknown.evaluationId}`,
        )
      ).json(),
    );
    assert.deepEqual(singleLegacyUnknown, legacyUnknown);

    // Single-check availability and check-results collection agree on legacy counts and legacy gap.
    const legacyAvailability = checkAvailabilityDetailSchema.parse(
      await (await request("/api/checks/legacy/availability")).json(),
    );
    assert.deepEqual(
      legacyAvailability.counts,
      currentLegacy?.availability?.counts,
    );
    assert.equal(legacyAvailability.availability, 5 / 6);
    assert.equal(legacyAvailability.status, "available");
    assert.deepEqual(legacyAvailability.gaps, []);

    const legacyItem = currentResults.items.find(
      (item) => item.checkId === "legacy",
    );
    assert.ok(legacyItem?.recent && legacyItem.availability);
    assert.equal(legacyItem.recent.hasLegacyGap, true);
    assert.equal(legacyItem.recent.evaluations.length, 2);
    assert.equal(legacyItem.recent.evaluations[0]?.observedAt, start + 8 * day);
    assert.equal(legacyItem.recent.evaluations[1]?.observedAt, now);
    assert.deepEqual(legacyItem.availability, {
      from: legacyAvailability.from,
      to: legacyAvailability.to,
      status: legacyAvailability.status,
      availability: legacyAvailability.availability,
      counts: legacyAvailability.counts,
      days: legacyAvailability.days,
      gaps: legacyAvailability.gaps,
    });
  } finally {
    await center.close();
  }
});

void it("validates check availability and check-results query parameters after authentication", async () => {
  await (
    await createTestWorld()
  ).run(async (world) => {
    const request = centerRequest(world);
    for (const [path, status, code] of [
      ["/api/checks/absent/availability?typo=1", 400, "invalid_query"],
      ["/api/checks/absent/availability?at=0&at=1", 400, "invalid_query"],
      [
        "/api/checks/absent/availability?at=bad",
        400,
        "invalid_observation_time",
      ],
      ["/api/checks/absent/availability", 404, "check_not_found"],
      ["/api/checks/bad%2Fcheck/availability", 404, "check_not_found"],
      ["/api/check-results?typo=1", 400, "invalid_query"],
      ["/api/check-results?at=0&at=1", 400, "invalid_query"],
      ["/api/check-results?node=a&node=b", 400, "invalid_query"],
      [
        "/api/check-results?include=recent&include=availability",
        400,
        "invalid_query",
      ],
      ["/api/check-results?at=bad", 400, "invalid_observation_time"],
      ["/api/check-results?include=", 400, "invalid_query"],
      ["/api/check-results?include=recent,", 400, "invalid_query"],
      ["/api/check-results?include=recent,recent", 400, "invalid_query"],
      ["/api/check-results?include=unknown", 400, "invalid_query"],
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

void it("matches single-check availability and result with check-results and node detail across onboarding, unknown-only, failure, and >recentCheckEvaluationLimit runs", async () => {
  const logs: CenterLogEvent[] = [];
  const samples = readScenarioSamples("bypass-gateway", {
    observerId: "split",
    collectorId: "builtin:system",
  }).sort((a, b) => a.observedAt - b.observedAt);
  assert.ok(samples.length >= 2);
  const first = samples[0]!;
  const world = await createTestWorld({
    now: first.observedAt,
    log: (event) => logs.push(event),
  });
  await world.run(async () => {
    const client = createScenarioClient(world);
    const { edgeToken } = await client.issueEdgeToken(first.observerId);
    await client.ingest(edgeToken, first);

    const request = centerRequest(world);
    const pull1 = await (await request("/api/workspace/pull")).json();
    const failThresholdAt =
      first.observedAt + (recentCheckEvaluationLimit + 6) * 30_000;
    const push1 = await request("/api/workspace/push", "POST", {
      state: pull1.state,
      files: {
        ...pull1.files,
        "checks/onboarded.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Onboarded check",
  source: "Bypass client",
  ttlSeconds: 7200,
  evaluate(ctx) {
    return ctx.self.metric("sys.uptime_seconds") >= 0 ? ctx.up("fresh-pass") : ctx.down("neg");
  },
} satisfies CheckDefinition;`,
        "checks/unknown-only.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Unknown only check",
  source: "Bypass client",
  ttlSeconds: 7200,
  evaluate(ctx) {
    return ctx.unknown("awaiting input");
  },
} satisfies CheckDefinition;`,
        "checks/fails-later.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Fails after passing",
  source: "Bypass client",
  ttlSeconds: 7200,
  evaluate(ctx) {
    if (Date.parse(ctx.at) >= ${failThresholdAt}) {
      throw new Error("boom-after-up");
    }
    return ctx.up("steady-up");
  },
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(push1.status, 200, await push1.clone().text());

    // Immediately after onboarding: 1 recorded evaluation, unknown-only has null availability.
    const onboardedAvailability = checkAvailabilityDetailSchema.parse(
      await (await request("/api/checks/onboarded/availability")).json(),
    );
    assert.equal(onboardedAvailability.availability, 1);
    assert.deepEqual(onboardedAvailability.counts, {
      up: 1,
      degraded: 0,
      down: 0,
      unknown: 0,
    });
    const unknownAvailability = checkAvailabilityDetailSchema.parse(
      await (await request("/api/checks/unknown-only/availability")).json(),
    );
    assert.equal(unknownAvailability.availability, null);
    assert.deepEqual(unknownAvailability.counts, {
      up: 0,
      degraded: 0,
      down: 0,
      unknown: 1,
    });

    // Ingest scenario samples and advance periodic 30s sweeps to record > recentCheckEvaluationLimit evaluations before failThresholdAt.
    for (const sample of samples.slice(1)) {
      const step = Math.max(0, sample.observedAt - world.clock.now());
      if (step > 0) world.clock.advance(step);
      await client.ingest(edgeToken, sample);
    }
    while (world.clock.now() + 30_000 < failThresholdAt) {
      world.clock.advance(30_000);
    }
    world.clock.advance(Math.max(30_000, failThresholdAt - world.clock.now()));
    const at = world.clock.now();
    const evalsBeforeReads = logs.filter(
      (event) => event.event === "check_evaluation",
    ).length;

    const allResults = checkResultsCollectionSchema.parse(
      await (
        await request(`/api/check-results?at=${at}&include=recent,availability`)
      ).json(),
    );
    assert.equal(allResults.at, at);
    assert.equal(allResults.items.length, 3);
    const evalsAfterAll = logs.filter(
      (event) => event.event === "check_evaluation",
    ).length;
    assert.equal(evalsAfterAll - evalsBeforeReads, 3);

    const ownerNodeId = allResults.items[0]!.ownerNodeId;
    const nodeFiltered = checkResultsCollectionSchema.parse(
      await (
        await request(
          `/api/check-results?at=${at}&node=${encodeURIComponent(ownerNodeId)}&include=recent,availability`,
        )
      ).json(),
    );
    assert.deepEqual(nodeFiltered, allResults);

    const aliasFiltered = checkResultsCollectionSchema.parse(
      await (
        await request(
          `/api/check-results?at=${at}&node=${encodeURIComponent("Bypass client")}&include=recent,availability`,
        )
      ).json(),
    );
    assert.deepEqual(aliasFiltered, allResults);

    const emptyNode = checkResultsCollectionSchema.parse(
      await (
        await request(
          `/api/check-results?at=${at}&node=absent&include=recent,availability`,
        )
      ).json(),
    );
    assert.deepEqual(emptyNode, { at, items: [] });

    const bareResults = checkResultsCollectionSchema.parse(
      await (await request(`/api/check-results?at=${at}`)).json(),
    );
    for (const item of bareResults.items) {
      assert.equal(item.recent, undefined);
      assert.equal(item.availability, undefined);
    }

    const nodeSurface = nodeSurfaceSchema.parse(
      await (await request(`/api/nodes/${ownerNodeId}?at=${at}`)).json(),
    );

    for (const item of allResults.items) {
      const singleResult = checkResultResponseSchema.parse(
        await (
          await request(`/api/checks/${item.checkId}/result?at=${at}`)
        ).json(),
      );
      assert.notEqual(singleResult.status, "inactive");
      const { at: _singleAt, ...expectedCore } = singleResult;
      const { recent, availability, ...actualCore } = item;
      assert.deepEqual(actualCore, expectedCore);

      const singleAvailability = checkAvailabilityDetailSchema.parse(
        await (
          await request(`/api/checks/${item.checkId}/availability?at=${at}`)
        ).json(),
      );
      assert.deepEqual(availability, {
        from: singleAvailability.from,
        to: singleAvailability.to,
        status: singleAvailability.status,
        availability: singleAvailability.availability,
        counts: singleAvailability.counts,
        days: singleAvailability.days,
        gaps: singleAvailability.gaps,
      });

      const nodeRow = nodeSurface.checks.find(
        (entry) => entry.checkId === item.checkId,
      );
      assert.deepEqual(nodeRow?.recent, recent);
      assert.deepEqual(nodeRow?.availability, availability);
    }

    // Verify recentCheckEvaluationLimit truncation & ascending order on onboarded, and 100% + failed tail on fails-later.
    const onboardedItem = allResults.items.find(
      (item) => item.checkId === "onboarded",
    );
    assert.ok(onboardedItem?.recent && onboardedItem.availability);
    assert.equal(
      onboardedItem.recent.evaluations.length,
      recentCheckEvaluationLimit,
    );
    assert.ok(
      onboardedItem.availability.counts.up > recentCheckEvaluationLimit,
    );
    for (let i = 1; i < onboardedItem.recent.evaluations.length; i++) {
      assert.ok(
        onboardedItem.recent.evaluations[i - 1]!.observedAt <=
          onboardedItem.recent.evaluations[i]!.observedAt,
      );
    }

    const failedItem = allResults.items.find(
      (item) => item.checkId === "fails-later",
    );
    assert.ok(failedItem?.recent && failedItem.availability);
    assert.equal(failedItem.status, "failed");
    assert.equal(failedItem.availability.availability, 1);
    assert.equal(failedItem.availability.counts.down, 0);
    assert.equal(failedItem.availability.counts.degraded, 0);
    const lastOutcome = failedItem.recent.evaluations.at(-1)?.outcome;
    assert.equal(lastOutcome?.status, "failed");
    if (lastOutcome?.status === "failed") {
      assert.equal(lastOutcome.error, "boom-after-up");
      assert.equal(lastOutcome.lastConfirmed?.verdict.state, "up");
    }
  });
});

void it("preserves historical lastConfirmed across later transitions, debounce-pending samples, and check deletion, and exposes real check status on composite surfaces", async () => {
  const day = 86_400_000;
  const [nasNet] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:network",
  });
  const [routerNet] = readScenarioSamples("hybrid-home", {
    observerId: "router",
    collectorId: "builtin:network",
  });
  assert.ok(nasNet && routerNet);

  await (
    await createTestWorld({ now: nasNet.observedAt })
  ).run(async (world) => {
    const request = centerRequest(world);
    const send = archivedObserver(world);
    await send(nasNet);
    const nas = nodeDirectoryListSchema.parse(
      await (await request("/api/nodes")).json(),
    ).nodes[0]!;
    await send(routerNet);
    const router = nodeDirectoryListSchema
      .parse(await (await request("/api/nodes")).json())
      .nodes.find((n) => n.nodeId !== nas.nodeId)!;
    assert.ok(nas && router);

    const t0 = world.clock.now();
    const t1 = t0 + 30_000;
    const t15 = t0 + 60_000;
    const t2 = t0 + 90_000;
    const t3 = t0 + 120_000;
    const pull = await (await request("/api/workspace/pull")).json();
    const push1 = await request("/api/workspace/push", "POST", {
      state: pull.state,
      files: {
        ...pull.files,
        "checks/recovery-after-fail.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Recovery after fail",
  source: "${router.nodeId}",
  target: { node: "${nas.nodeId}" },
  ttlSeconds: 3600,
  evaluate(ctx) {
    const at = Date.parse(ctx.at);
    if (at >= ${t2} && at < ${t3}) throw new Error("boom at t2");
    if (at >= ${t3}) return ctx.down("down at t3");
    return ctx.up("ok at t1");
  }
} satisfies CheckDefinition;`,
        "checks/same-state-after-fail.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Same state after fail",
  source: "${nas.nodeId}",
  debounce: 2,
  ttlSeconds: 3600,
  evaluate(ctx) {
    const at = Date.parse(ctx.at);
    if (at >= ${t15} && at < ${t2}) return ctx.down("pending down not confirmed");
    if (at >= ${t2} && at < ${t3}) throw new Error("boom2 at t2");
    return ctx.up(at >= ${t3} ? "up again at t3" : "ok at t1");
  }
} satisfies CheckDefinition;`,
        "checks/deleted-after-fail.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Deleted after fail",
  source: "${nas.nodeId}",
  ttlSeconds: 3600,
  evaluate(ctx) {
    if (Date.parse(ctx.at) >= ${t2}) throw new Error("boom3 at t2");
    return ctx.up("ok at t1");
  }
} satisfies CheckDefinition;`,
        "checks/insufficient-history.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Insufficient history",
  source: "${router.nodeId}",
  ttlSeconds: 3600,
  evaluate(ctx) {
    const val = ctx.self.metric("net.lan0.rx_bytes");
    return val === undefined ? ctx.unknown("missing") : ctx.up("v=" + val);
  }
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(push1.status, 200, await push1.clone().text());

    world.clock.advance(30_000); // t1
    world.clock.advance(30_000); // t15 (pending down)
    world.clock.advance(30_000); // t2 (all fail)
    world.clock.advance(30_000); // t3 (transition / same-state re-confirm)

    // Delete deleted-after-fail at t4 (removes check_runtime row).
    world.clock.advance(1000);
    const pull2 = await (await request("/api/workspace/pull")).json();
    const { "checks/deleted-after-fail.ts": _removed, ...remainingFiles } =
      pull2.files;
    const push2 = await request("/api/workspace/push", "POST", {
      state: pull2.state,
      files: remainingFiles,
    });
    assert.equal(push2.status, 200, await push2.clone().text());

    // Advance past 365 days so metric check becomes insufficient at older timestamp t0 - 1.
    for (const [checkId, expectedConfirmedAt] of [
      ["recovery-after-fail", t15],
      ["same-state-after-fail", t1],
      ["deleted-after-fail", t15],
    ] as const) {
      const res = checkResultResponseSchema.parse(
        await (await request(`/api/checks/${checkId}/result?at=${t2}`)).json(),
      );
      assert.equal(res.status, "failed", `${checkId} should be failed at t2`);
      if (res.status === "failed") {
        assert.equal(
          res.lastConfirmed?.verdict.state,
          "up",
          `${checkId} should recover lastConfirmed state`,
        );
        assert.equal(
          res.lastConfirmed?.verdict.detail,
          "ok at t1",
          `${checkId} should recover lastConfirmed detail`,
        );
        assert.equal(
          res.lastConfirmed?.confirmedAt,
          expectedConfirmedAt,
          `${checkId} should recover expected confirmedAt`,
        );
      }
    }

    // Check composite surfaces at t2 preserve cross-check status, error, and lastConfirmed.
    const topoAtT2 = topologyWithStatusAndCheckLinksSchema.parse(
      await (
        await request(`/api/topology?at=${t2}&include=status,checkLinks`)
      ).json(),
    );
    const crossLink = topoAtT2.checkLinks.find(
      (l) => l.checkId === "recovery-after-fail",
    );
    assert.equal(crossLink?.status, "failed");
    if (crossLink?.status === "failed") {
      assert.equal(crossLink.errorCode, "check_evaluation_failed");
      assert.equal(crossLink.error, "boom at t2");
      assert.equal(crossLink.lastConfirmed?.confirmedAt, t15);
    }

    const briefAtT2 = briefSurfaceSchema.parse(
      await (await request(`/api/brief?at=${t2}`)).json(),
    );
    const briefLink = briefAtT2.checkLinks.find(
      (l) => l.checkId === "recovery-after-fail",
    );
    assert.equal(briefLink?.status, "failed");
    if (briefLink?.status === "failed") {
      assert.equal(briefLink.errorCode, "check_evaluation_failed");
      assert.equal(briefLink.lastConfirmed?.confirmedAt, t15);
    }
    const briefNasAtT2 = briefAtT2.nodes.find((n) => n.nodeId === nas.nodeId)!;
    assert.equal("nodeCheckState" in briefNasAtT2, false);
    const nodeCheck = briefNasAtT2.checks.find(
      (c) => c.checkId === "recovery-after-fail",
    );
    assert.equal(nodeCheck?.status, "failed");

    const singleLink = topologyLinkDetailResponseSchema.parse(
      await (
        await request(`/api/topology/links/check:recovery-after-fail?at=${t2}`)
      ).json(),
    );
    assert.equal(singleLink.link.kind, "check");
    if (singleLink.link.kind === "check") {
      assert.equal(singleLink.link.status, "failed");
      assert.equal(singleLink.link.lastConfirmed?.confirmedAt, t15);
    }

    // Check insufficient status propagates to NodeSurface / BriefSurface after >365d retention passes.
    world.clock.advance(rawRetentionMs + 1000);
    const routerPast = nodeSurfaceSchema.parse(
      await (await request(`/api/nodes/${router.nodeId}?at=${t3}`)).json(),
    );
    const insuffCheck = routerPast.checks.find(
      (c) => c.checkId === "insufficient-history",
    );
    assert.equal(insuffCheck?.status, "insufficient");
    if (insuffCheck?.status === "insufficient") {
      assert.ok(typeof insuffCheck.coverage.retainedFrom === "number");
    }
    assert.equal("nodeCheckState" in routerPast, false);
    const briefPast = briefSurfaceSchema.parse(
      await (await request(`/api/brief?at=${t3}`)).json(),
    );
    const briefPastRouter = briefPast.nodes.find(
      (n) => n.nodeId === router.nodeId,
    )!;
    assert.equal("nodeCheckState" in briefPastRouter, false);
    const briefInsuff = briefPastRouter.checks.find(
      (c) => c.checkId === "insufficient-history",
    );
    assert.equal(briefInsuff?.status, "insufficient");
    void day;
  });
});

void it("distinguishes TTL-expired unknown from retention-insufficient point reads and blocks partial counterDelta across retainedFrom", async () => {
  const day = 86_400_000;
  const start = Date.UTC(2025, 0, 1);
  const [nasNet] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:network",
  });
  assert.ok(nasNet);
  const netValueAt = (observedAt: number, rxBytes: number) => ({
    ...nasNet,
    envelopeId: `f2-${observedAt}`,
    observedAt,
    output: {
      attributes: nasNet.output.attributes,
      metrics: [
        {
          key: "net.lan0.rx_bytes",
          kind: "counter" as const,
          unit: "bytes" as const,
          value: rxBytes,
        },
      ],
      topology: nasNet.output.topology,
    },
  });

  await (
    await createTestWorld({ now: start })
  ).run(async (world) => {
    const request = centerRequest(world);
    const send = archivedObserver(world);

    // Day 0: one cpu.temp sample (never sent again -> expires before Day 5) + counter samples on Day 0, Day 4, Day 8, Day 9.
    await send({
      ...netValueAt(start, 100),
      output: {
        attributes: nasNet.output.attributes,
        metrics: [
          {
            key: "cpu.temp",
            kind: "gauge" as const,
            unit: "celsius" as const,
            value: 45,
          },
          {
            key: "net.lan0.rx_bytes",
            kind: "counter" as const,
            unit: "bytes" as const,
            value: 100,
          },
        ],
        topology: nasNet.output.topology,
      },
    });

    const nas = nodeDirectoryListSchema.parse(
      await (await request("/api/nodes")).json(),
    ).nodes[0]!;

    const pull = await (await request("/api/workspace/pull")).json();
    const push = await request("/api/workspace/push", "POST", {
      state: pull.state,
      files: {
        ...pull.files,
        "checks/ttl-point.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "TTL point check",
  source: "${nas.nodeId}",
  ttlSeconds: 60,
  evaluate(ctx) {
    return ctx.up("temp=" + ctx.self.metric("cpu.temp"));
  }
} satisfies CheckDefinition;`,
        "checks/window-30d.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Rolling 30d counter",
  source: "${nas.nodeId}",
  ttlSeconds: 86_400,
  evaluate(ctx) {
    const delta = ctx.self.counterDelta("net.lan0.rx_bytes", { windowSeconds: ${30 * 86_400} });
    return ctx.up("delta=" + delta);
  }
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());

    await send(netValueAt(start + 4 * day, 400));
    await send(netValueAt(start + 8 * day, 800));
    await send(netValueAt(start + 9 * day, 950));
    await send({
      ...netValueAt(start + 8 * day, 10),
      envelopeId: "f2-born-day8",
      output: {
        attributes: nasNet.output.attributes,
        metrics: [
          {
            key: "net.born8.rx_bytes",
            kind: "counter" as const,
            unit: "bytes" as const,
            value: 10,
          },
        ],
        topology: nasNet.output.topology,
      },
    });
    await send({
      ...netValueAt(start + 9 * day, 35),
      envelopeId: "f2-born-day9",
      output: {
        attributes: nasNet.output.attributes,
        metrics: [
          {
            key: "net.born8.rx_bytes",
            kind: "counter" as const,
            unit: "bytes" as const,
            value: 35,
          },
        ],
        topology: nasNet.output.topology,
      },
    });
    const pull2 = await (await request("/api/workspace/pull")).json();
    const push2 = await request("/api/workspace/push", "POST", {
      state: pull2.state,
      files: {
        ...pull2.files,
        "checks/born-day8.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Born day 8 counter",
  source: "${nas.nodeId}",
  ttlSeconds: 86_400,
  evaluate(ctx) {
    const delta = ctx.self.counterDelta("net.born8.rx_bytes", { windowSeconds: ${30 * 86_400} });
    return ctx.up("delta=" + delta);
  }
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(push2.status, 200, await push2.clone().text());

    // Counterexample 1: advance to Day 370 (retainedFrom = Day 5).
    // At at = now = Day 370, [now - 60_000, now] lies strictly inside [Day 5, Day 370],
    // so ttl-point MUST return evaluated/unknown rather than insufficient.
    const day370 = start + 370 * day;
    world.clock.advance(day370 - world.clock.now());
    const retainedFrom = day370 - rawRetentionMs;
    assert.equal(retainedFrom, start + 5 * day);

    const pointAtNow = checkResultResponseSchema.parse(
      await (await request(`/api/checks/ttl-point/result?at=${day370}`)).json(),
    );
    assert.equal(pointAtNow.status, "evaluated");
    if (pointAtNow.status === "evaluated") {
      assert.equal(pointAtNow.verdict.state, "unknown");
    }

    // Conversely, when at - ttlSeconds*1000 reaches before retainedFrom (e.g. at = retainedFrom + 10s, ttl = 60s),
    // missing expired raw samples inside the TTL window must still yield insufficient.
    const edgeAt = retainedFrom + 10_000;
    const pointAcrossBoundary = checkResultResponseSchema.parse(
      await (await request(`/api/checks/ttl-point/result?at=${edgeAt}`)).json(),
    );
    assert.equal(pointAcrossBoundary.status, "insufficient");

    // Counterexample 2: at Day 10 (inside retention), 30d counterDelta has from = Day -20 < retainedFrom = Day 5,
    // with Day 4 expired and Day 8/Day 9 retained -> must report insufficient instead of silent partial delta.
    const day10 = start + 10 * day;
    const windowBoundary = checkResultResponseSchema.parse(
      await (await request(`/api/checks/window-30d/result?at=${day10}`)).json(),
    );
    assert.equal(windowBoundary.status, "insufficient");
    if (windowBoundary.status === "insufficient") {
      assert.equal(windowBoundary.coverage.retainedFrom, retainedFrom);
    }

    // Control: a series whose first ever observation occurred at Day 8 (>= retainedFrom = Day 5)
    // has no expired history before retainedFrom, so 30d counterDelta stays evaluated.
    const bornWindow = checkResultResponseSchema.parse(
      await (await request(`/api/checks/born-day8/result?at=${day10}`)).json(),
    );
    assert.equal(bornWindow.status, "evaluated");
    if (bornWindow.status === "evaluated") {
      assert.equal(bornWindow.verdict.state, "up");
      assert.equal(bornWindow.verdict.detail, "delta=25");
    }
  });
});

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import { startCenter, type CenterLogEvent } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import {
  checkCatalogResponseSchema,
  checkDefinitionResponseSchema,
  checkHistorySchema,
  checkResultResponseSchema,
  checkRevisionResponseSchema,
} from "@enoki/core";
import { rawRetentionMs } from "@enoki/db";
import {
  loadHighCardinalityNetwork,
  loadNetworkScenario,
  readScenarioSamples,
} from "@enoki/test-scenarios";

import { archivedObserver, centerRequest, metric } from "./center.ts";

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
  name: "Split uptime v1",
  source: "Bypass client",
  ttlSeconds: 60,
  debounce: 2,
  evaluate(ctx) {
    return ctx.self.metric("sys.uptime_seconds") >= ${metric(sample, "sys.uptime_seconds")} ? ctx.up("ok-v1") : ctx.down("low");
  },
} satisfies CheckDefinition;`;
    const v2Source = v1Source
      .replace("Split uptime v1", "Split uptime v2")
      .replace("ok-v1", "ok-v2");

    const pull1 = await (await request("/api/workspace/pull")).json();
    const push1 = await request("/api/workspace/push", "POST", {
      state: pull1.state,
      files: {
        ...pull1.files,
        "checks/split-uptime.ts": v1Source,
        "checks/other.ts": v1Source.replace("Split uptime v1", "Other check"),
      },
    });
    assert.equal(push1.status, 200, await push1.clone().text());

    world.clock.advance(100);
    const v2At = world.clock.now();
    const pull2 = await (await request("/api/workspace/pull")).json();
    const push2 = await request("/api/workspace/push", "POST", {
      state: pull2.state,
      files: { ...pull2.files, "checks/split-uptime.ts": v2Source },
    });
    assert.equal(push2.status, 200, await push2.clone().text());

    world.clock.advance(100);
    const deletedAt = world.clock.now();
    const pull3 = await (await request("/api/workspace/pull")).json();
    const { "checks/split-uptime.ts": _removed, ...remainingFiles } =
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
          checkId: "split-uptime",
          name: "Split uptime v1",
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
      await (await request(`/api/checks/split-uptime?at=${deletedAt}`)).json(),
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
        await request(`/api/checks/split-uptime/definition?at=${beforePush}`)
      ).json(),
    );
    assert.deepEqual(defBefore, {
      at: beforePush,
      checkId: "split-uptime",
      status: "inactive",
      firstActivatedAt: v1At,
    });

    const defV1 = checkDefinitionResponseSchema.parse(
      await (
        await request(`/api/checks/split-uptime/definition?at=${v1At}`)
      ).json(),
    );
    assert.deepEqual(defV1, {
      at: v1At,
      checkId: "split-uptime",
      status: "active",
      revisionId: rev1.revisionId,
      activatedAt: v1At,
      endedAt: v2At,
      header: {
        name: "Split uptime v1",
        source: "Bypass client",
        ttlSeconds: 60,
        debounce: 2,
      },
      sourceId: clientNode.nodeId,
      source: v1Source,
    });

    const defAfterDelete = checkDefinitionResponseSchema.parse(
      await (
        await request(`/api/checks/split-uptime/definition?at=${deletedAt}`)
      ).json(),
    );
    assert.deepEqual(defAfterDelete, {
      at: deletedAt,
      checkId: "split-uptime",
      status: "inactive",
      firstActivatedAt: v1At,
      latestEndedAt: deletedAt,
    });

    // Specific revision read and cross-check isolation.
    const revRead = checkRevisionResponseSchema.parse(
      await (
        await request(`/api/checks/split-uptime/revisions/${rev1.revisionId}`)
      ).json(),
    );
    assert.deepEqual(revRead, {
      checkId: "split-uptime",
      revisionId: rev1.revisionId,
      activatedAt: v1At,
      endedAt: v2At,
      header: {
        name: "Split uptime v1",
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
    if (ctx.self.metric("net.lan0.rx_bytes") > ${metric(net1, "net.lan0.rx_bytes")}) {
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

    // Advance past timeoutAt -> timeout check fails cleanly with 50ms limit error.
    world.clock.advance(timeoutAt - world.clock.now());
    const timedOut = checkResultResponseSchema.parse(
      await (await request("/api/checks/timeout/result")).json(),
    );
    assert.equal(timedOut.status, "failed");
    assert.equal(timedOut.errorCode, "check_evaluation_failed");
    assert.match(timedOut.error, /50ms/u);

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
    const pull4 = await (await request("/api/workspace/pull")).json();
    const { "checks/attr-check.ts": _drop, ...withoutAttr } = pull4.files;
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
    const beforeExpire = await (await request("/api/global")).json();
    const freshUptime = beforeExpire.uptime.find(
      (c: { checkId: string }) => c.checkId === "fresh",
    );
    assert.equal(freshUptime.verdict.state, "up");
    const sourceNodeId = freshUptime.sourceId as string;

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

    const duringGlobal = await (await request("/api/global")).json();
    assert.deepEqual(
      duringGlobal.uptime.find(
        (c: { checkId: string }) => c.checkId === "fresh",
      ).counts,
      freshUptime.counts,
    );
    const duringTimeline = await (await request("/api/timeline")).json();
    assert.equal(
      duringTimeline.events.filter(
        (e: { kind: string }) => e.kind === "transitionEvent",
      ).length,
      0,
    );
    assert.equal(notifications.length, 0);
  });
});

void it(
  "diagnoses single-check definition and evaluation overhead against composite fleet surfaces on the high-cardinality archive",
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
      const globalCall = await measure(`/api/global?at=${at}`);
      const globalBody = globalCall.body as {
        uptime: Array<{ checkId: string; verdict: unknown }>;
      };
      const globalLocal = globalBody.uptime.find(
        (c) => c.checkId === localEntry.checkId,
      );
      assert.ok(globalLocal);
      assert.deepEqual(globalLocal.verdict, singleLocal.verdict);
      assert.equal(briefCall.evaluations, catalog.checks.length);
      assert.equal(globalCall.evaluations, catalog.checks.length);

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
          `global: ${globalCall.evaluations} evals, ${globalCall.bytes} B, ${globalCall.elapsedMs} ms`,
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
  } finally {
    await center.close();
  }
});

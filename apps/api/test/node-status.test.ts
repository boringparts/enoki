import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import type { CenterLogEvent } from "@enoki/api";
import { createTestWorld } from "@enoki/api/testing";
import {
  briefSurfaceSchema,
  nodeDirectoryListSchema,
  nodeDirectoryWithStatusSchema,
  nodeStatusChecksSchema,
  nodeStatusConflictsSchema,
  nodeStatusFullSchema,
  nodeStatusIndicatorSchema,
  nodeStatusOnlineSchema,
  nodeSurfaceSchema,
  topologyGraphSchema,
  topologyWithCheckLinksSchema,
  topologyWithStatusAndCheckLinksSchema,
  type ObservationEnvelope,
} from "@enoki/core";
import { openDatabase } from "@enoki/db";
import {
  loadHighCardinalityNetwork,
  loadNetworkScenario,
  readScenarioSamples,
} from "@enoki/test-scenarios";

import { tokenHash } from "../src/auth.ts";
import { createCheckService } from "../src/check-service.ts";
import { createObservability } from "../src/observability.ts";
import { createApp } from "../src/runtime.ts";
import { archivedObserver, centerRequest } from "./center.ts";

void it("validates status, directory, topology, and brief queries and avoids check/lens sandboxes as specified", async () => {
  const logs: CenterLogEvent[] = [];
  await (
    await createTestWorld({
      log: (event) => logs.push(event),
    })
  ).run(async (world) => {
    await loadNetworkScenario(world, "hybrid-home");
    const request = centerRequest(world);

    for (const [path, status, code] of [
      ["/api/nodes/nas/status?part=bogus", 400, "invalid_query"],
      ["/api/nodes/nas/status?typo=1", 400, "invalid_query"],
      ["/api/nodes/nas/status?part=online&part=checks", 400, "invalid_query"],
      ["/api/nodes/nas/status?at=bad", 400, "invalid_observation_time"],
      ["/api/nodes/missing-node/status", 404, "node_not_found"],
      ["/api/nodes?include=blocks", 400, "invalid_query"],
      ["/api/nodes?include=status,status", 400, "invalid_query"],
      ["/api/nodes?at=bad", 400, "invalid_observation_time"],
      ["/api/topology?include=coords", 400, "invalid_query"],
      ["/api/topology?include=status,status", 400, "invalid_query"],
      ["/api/topology?at=bad", 400, "invalid_observation_time"],
      ["/api/brief?includeHost=yes", 400, "invalid_query"],
      ["/api/brief?typo=1", 400, "invalid_query"],
      ["/api/brief?at=bad", 400, "invalid_observation_time"],
    ] as const) {
      assert.equal((await fetch(new URL(path, world.url))).status, 401, path);
      const res = await request(path);
      assert.equal(res.status, status, path);
      assert.deepEqual(await res.json(), { code });
    }

    const dir = nodeDirectoryListSchema.parse(
      await (await request("/api/nodes")).json(),
    );
    const nas = dir.nodes.find((n) => n.title === "nas");
    const router = dir.nodes.find((n) => n.title === "router");
    assert.ok(nas && router);

    // Push 1 local check on nas, 1 cross check nas -> unobserved address target, and a lens that throws if run later.
    const pushAt = world.clock.now();
    const pull = await (await request("/api/workspace/pull")).json();
    const push = await request("/api/workspace/push", "POST", {
      state: pull.state,
      files: {
        ...pull.files,
        "checks/nas-local.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "NAS local",
  source: "${nas.nodeId}",
  ttlSeconds: 300,
  evaluate(ctx) { return ctx.up("healthy"); }
} satisfies CheckDefinition;`,
        "checks/router-self.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Router self",
  source: "${router.nodeId}",
  ttlSeconds: 300,
  evaluate(ctx) { return ctx.up("ok"); }
} satisfies CheckDefinition;`,
        "checks/switch-target.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Switch",
  source: "${nas.nodeId}",
  target: { address: "203.0.113.99" },
  ttlSeconds: 300,
  evaluate(ctx) { return ctx.up("reachable"); }
} satisfies CheckDefinition;`,
        "lenses/fail-if-run.ts": `import type { LensDefinition } from "@enoki/sdk";
export default {
  scope: "node",
  kind: "stat",
  id: "fail-if-run",
  title: "Must not execute",
  project(ctx) {
    if (Date.parse(ctx.at) > ${pushAt}) throw new Error("lens sandbox must not run");
    return ctx.stat({ value: "ok" });
  }
} satisfies LensDefinition;`,
      },
    });
    assert.equal(push.status, 200, await push.clone().text());
    world.clock.advance(10);

    const checkEvals = () =>
      logs.filter((e) => e.event === "check_evaluation").length;
    const lensErrors = () =>
      logs.filter((e) => e.event === "internal_error").length;

    const evalsAtRest = checkEvals();
    const lensErrsAtRest = lensErrors();

    // Default /api/nodes and /api/topology must include active address-* target without running checks or lenses.
    const defaultDir = nodeDirectoryListSchema.parse(
      await (await request("/api/nodes")).json(),
    );
    const defaultTopo = topologyGraphSchema.parse(
      await (await request("/api/topology")).json(),
    );
    const addressNode = defaultDir.nodes.find((n) =>
      n.nodeId.startsWith("address-"),
    );
    assert.ok(addressNode);
    assert.deepEqual(
      defaultTopo.nodes.map((n) => n.nodeId),
      defaultDir.nodes.map((n) => n.nodeId),
    );
    assert.equal("checkLinks" in defaultTopo, false);
    assert.equal("onlineState" in defaultDir.nodes[0]!, false);

    // part=online and part=conflicts execute zero check sandboxes and zero lens sandboxes.
    for (const targetId of [nas.nodeId, addressNode.nodeId]) {
      const online = nodeStatusOnlineSchema.parse(
        await (
          await request(`/api/nodes/${targetId}/status?part=online`)
        ).json(),
      );
      assert.equal("nodeCheckState" in online, false);
      const conflicts = nodeStatusConflictsSchema.parse(
        await (
          await request(`/api/nodes/${targetId}/status?part=conflicts`)
        ).json(),
      );
      assert.deepEqual(conflicts.topologyConflicts, []);
    }
    assert.equal(checkEvals(), evalsAtRest);
    assert.equal(lensErrors(), lensErrsAtRest);

    // include=checkLinks without status runs only the cross-node check (1), not self-checks (2), and 0 lenses.
    const onlyCheckLinks = topologyWithCheckLinksSchema.parse(
      await (await request("/api/topology?include=checkLinks")).json(),
    );
    assert.equal(onlyCheckLinks.checkLinks.length, 1);
    assert.equal("onlineState" in onlyCheckLinks.nodes[0]!, false);
    assert.equal(checkEvals(), evalsAtRest + 1);
    assert.equal(lensErrors(), lensErrsAtRest);

    // part=checks evaluates router's 1 check (not nas/switch); part=indicator and full status evaluate 0 checks (alerts/probes drive indicator).
    const evalsBeforeRouter = checkEvals();
    const routerChecks = nodeStatusChecksSchema.parse(
      await (
        await request(`/api/nodes/${router.nodeId}/status?part=checks`)
      ).json(),
    );
    assert.equal("nodeCheckState" in routerChecks, false);
    assert.equal(routerChecks.checks.length, 1);
    assert.equal(routerChecks.checks[0]?.status, "evaluated");
    assert.equal(checkEvals(), evalsBeforeRouter + 1);

    const routerIndicator = nodeStatusIndicatorSchema.parse(
      await (
        await request(`/api/nodes/${router.nodeId}/status?part=indicator`)
      ).json(),
    );
    assert.equal(routerIndicator.nodeIndicator, "healthy");
    assert.deepEqual(routerIndicator.activeAlerts, []);
    assert.equal(checkEvals(), evalsBeforeRouter + 1);

    const routerFull = nodeStatusFullSchema.parse(
      await (await request(`/api/nodes/${router.nodeId}/status`)).json(),
    );
    assert.equal(routerFull.onlineState, "up");
    assert.equal("nodeCheckState" in routerFull, false);
    assert.equal(routerFull.nodeIndicator, "healthy");
    assert.deepEqual(routerFull.activeAlerts, []);
    assert.equal(checkEvals(), evalsBeforeRouter + 1);

    // /api/nodes?include=status, /api/topology?include=status,checkLinks, and /api/brief never run lens sandboxes.
    nodeDirectoryWithStatusSchema.parse(
      await (await request("/api/nodes?include=status")).json(),
    );
    topologyWithStatusAndCheckLinksSchema.parse(
      await (await request("/api/topology?include=status,checkLinks")).json(),
    );
    const brief = briefSurfaceSchema.parse(
      await (await request("/api/brief?includeHost=false")).json(),
    );
    assert.equal(brief.guardrailScope, "current");
    assert.equal(brief.verdictScope, "current");
    assert.equal(lensErrors(), lensErrsAtRest);

    // Control check: opening full node detail actually executes the lens sandbox (triggering internal_error).
    await request(`/api/nodes/${nas.nodeId}`);
    assert.ok(lensErrors() > lensErrsAtRest);
  });
});

void it("renders online node grey on single check_evaluation_failed and red when paired with a down check across all endpoints", async () => {
  const [nasNet] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:network",
  });
  assert.ok(nasNet);
  await (
    await createTestWorld({ now: nasNet.observedAt })
  ).run(async (world) => {
    await archivedObserver(world)(nasNet);
    const request = centerRequest(world);
    const {
      nodes: [nas],
    } = nodeDirectoryListSchema.parse(
      await (await request("/api/nodes")).json(),
    );
    assert.ok(nas);

    const pushAt = world.clock.now();
    const pull = await (await request("/api/workspace/pull")).json();
    const throwingSource = `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Failing check",
  source: "${nas.nodeId}",
  ttlSeconds: 300,
  evaluate(ctx) {
    if (Date.parse(ctx.at) > ${pushAt}) throw new Error("boom in check sandbox");
    return ctx.up("ok at push");
  }
} satisfies CheckDefinition;`;
    const push1 = await request("/api/workspace/push", "POST", {
      state: pull.state,
      files: { ...pull.files, "checks/failing.ts": throwingSource },
    });
    assert.equal(push1.status, 200, await push1.clone().text());
    world.clock.advance(10);

    // Online node with failing/down checks keeps healthy alert-driven indicator while preserving real check failure semantics on surfaces.
    const statusChecks = nodeStatusChecksSchema.parse(
      await (
        await request(`/api/nodes/${nas.nodeId}/status?part=checks`)
      ).json(),
    );
    assert.equal("nodeCheckState" in statusChecks, false);
    assert.equal(statusChecks.checks[0]?.status, "failed");
    if (statusChecks.checks[0]?.status === "failed") {
      assert.equal(statusChecks.checks[0].errorCode, "check_evaluation_failed");
    }

    const fullStatus = nodeStatusFullSchema.parse(
      await (await request(`/api/nodes/${nas.nodeId}/status`)).json(),
    );
    assert.equal(fullStatus.onlineState, "up");
    assert.equal("nodeCheckState" in fullStatus, false);
    assert.equal(fullStatus.nodeIndicator, "healthy");

    const dirStatus = nodeDirectoryWithStatusSchema.parse(
      await (await request("/api/nodes?include=status")).json(),
    );
    const topoStatus = topologyWithStatusAndCheckLinksSchema.parse(
      await (await request("/api/topology?include=status,checkLinks")).json(),
    );
    const detail = nodeSurfaceSchema.parse(
      await (await request(`/api/nodes/${nas.nodeId}`)).json(),
    );
    const brief = briefSurfaceSchema.parse(
      await (await request("/api/brief")).json(),
    );
    const briefNas = brief.nodes.find((n) => n.nodeId === nas.nodeId)!;
    for (const surface of [
      dirStatus.nodes[0]!,
      topoStatus.nodes[0]!,
      detail,
      briefNas,
    ]) {
      assert.equal("nodeCheckState" in surface, false);
      assert.equal(surface.nodeIndicator, "healthy");
    }
    const failingSummary = detail.checks[0];
    assert.equal(failingSummary?.status, "failed");
    if (failingSummary?.status === "failed") {
      assert.equal(failingSummary.errorCode, "check_evaluation_failed");
      assert.equal(failingSummary.error, "boom in check sandbox");
    }
    const briefCheck = briefNas.checks[0];
    assert.equal(briefCheck?.status, "failed");
    if (briefCheck?.status === "failed") {
      assert.equal(briefCheck.errorCode, "check_evaluation_failed");
      assert.equal(briefCheck.error, "boom in check sandbox");
    }

    // Adding a down check on the same node promotes nodeCheckState -> down and nodeIndicator -> critical (red).
    const pull2 = await (await request("/api/workspace/pull")).json();
    const secondPushAt = world.clock.now();
    const push2 = await request("/api/workspace/push", "POST", {
      state: pull2.state,
      files: {
        ...pull2.files,
        "checks/failing.ts": throwingSource.replace(
          `> ${pushAt}`,
          `> ${secondPushAt}`,
        ),
        "checks/down.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Down check",
  source: "${nas.nodeId}",
  ttlSeconds: 300,
  evaluate(ctx) { return ctx.down("service stopped"); }
} satisfies CheckDefinition;`,
      },
    });
    assert.equal(push2.status, 200, await push2.clone().text());
    world.clock.advance(10);

    const fullCritical = nodeStatusFullSchema.parse(
      await (await request(`/api/nodes/${nas.nodeId}/status`)).json(),
    );
    const dirCritical = nodeDirectoryWithStatusSchema.parse(
      await (await request("/api/nodes?include=status")).json(),
    );
    const topoCritical = topologyWithStatusAndCheckLinksSchema.parse(
      await (await request("/api/topology?include=status,checkLinks")).json(),
    );
    const detailCritical = nodeSurfaceSchema.parse(
      await (await request(`/api/nodes/${nas.nodeId}`)).json(),
    );
    const briefCritical = briefSurfaceSchema
      .parse(await (await request("/api/brief")).json())
      .nodes.find((n) => n.nodeId === nas.nodeId)!;
    for (const surface of [
      fullCritical,
      dirCritical.nodes[0]!,
      topoCritical.nodes[0]!,
      detailCritical,
      briefCritical,
    ]) {
      assert.equal("nodeCheckState" in surface, false);
      assert.equal(surface.nodeIndicator, "healthy");
    }
    assert.ok(
      detailCritical.checks.some(
        (c) => c.status === "evaluated" && c.verdict.state === "down",
      ),
    );
  });
});

void it("preserves retired snapshotAt vs requested at, collector error provenance, and historical case filtering in /api/brief", async () => {
  const [sample] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:tailscale",
  });
  assert.ok(sample);
  const erroredSample = {
    ...structuredClone(sample),
    envelopeId: crypto.randomUUID(),
    output: {
      ...sample.output,
      attributes: {
        ...sample.output.attributes,
        "edge.collector.tailscale.last_error": "daemon socket timed out",
      },
    },
  };
  const logs: CenterLogEvent[] = [];
  await (
    await createTestWorld({
      now: sample.observedAt,
      log: (e) => logs.push(e),
    })
  ).run(async (world) => {
    await archivedObserver(world)(erroredSample);
    const request = centerRequest(world);
    const { nodes } = nodeDirectoryListSchema.parse(
      await (await request("/api/nodes")).json(),
    );
    const nas = nodes.find((n) => n.title === "nas");
    const peer = nodes.find((n) => n.claimAuthority === "neighbor");
    assert.ok(nas && peer);

    // Check collector error provenance on active node detail and brief.
    const detailWithError = nodeSurfaceSchema.parse(
      await (await request(`/api/nodes/${nas.nodeId}`)).json(),
    );
    assert.equal(
      detailWithError.collectorErrors?.["edge.collector.tailscale.last_error"],
      "daemon socket timed out",
    );
    assert.equal(
      detailWithError.attributeRevisions["edge.collector.tailscale.last_error"]
        ?.provenance.collectorId,
      erroredSample.collectorId,
    );

    const tOpen = world.clock.advance(10);
    await request("/api/cases", "POST", {
      caseId: "early-case",
      title: "Early issue",
      verdict: "Investigating",
      nodeIds: [nas.nodeId],
    });
    const tArchive = world.clock.advance(20);
    await request("/api/cases/early-case/archive", "POST", {
      verdict: "Fixed later",
      exemption: "Verified",
    });
    await request("/api/cases", "POST", {
      caseId: "future-case",
      title: "Future issue",
      verdict: "Opened after tOpen",
      nodeIds: [nas.nodeId],
    });

    const historicalBrief = briefSurfaceSchema.parse(
      await (await request(`/api/brief?at=${tOpen}`)).json(),
    );
    assert.deepEqual(
      historicalBrief.cases.map((c) => ({
        caseId: c.caseId,
        archivedAt: c.archivedAt,
        verdictScope: c.verdictScope,
      })),
      [
        {
          caseId: "early-case",
          archivedAt: undefined,
          verdictScope: "current",
        },
      ],
    );
    assert.equal(historicalBrief.guardrailScope, "current");
    assert.equal(historicalBrief.verdictScope, "current");

    const currentBrief = briefSurfaceSchema.parse(
      await (await request(`/api/brief?at=${tArchive}`)).json(),
    );
    assert.equal(currentBrief.cases.length, 2);

    // Retire peer after its lease expires (snapshotAt = sample.observedAt < retiredAt < queryAt).
    const snapshotAt = sample.observedAt;
    world.clock.advance((sample.leaseMs ?? 0) + 50);
    const retiredAt = world.clock.now();
    assert.equal(
      (await request(`/api/nodes/${peer.nodeId}/retire`, "POST", {})).status,
      200,
    );
    const queryAt = world.clock.advance(100);

    const retiredDetail = nodeSurfaceSchema.parse(
      await (await request(`/api/nodes/${peer.nodeId}?at=${queryAt}`)).json(),
    );
    assert.equal(retiredDetail.at, queryAt);
    assert.equal(retiredDetail.retiredAt, retiredAt);
    assert.equal(retiredDetail.snapshotAt, snapshotAt);
    assert.equal(retiredDetail.lifecycle, "retired");

    const evalsBeforeStatus = logs.filter(
      (e) => e.event === "check_evaluation",
    ).length;
    const retiredStatus = nodeStatusFullSchema.parse(
      await (
        await request(`/api/nodes/${peer.nodeId}/status?at=${queryAt}`)
      ).json(),
    );
    assert.equal(retiredStatus.at, queryAt);
    assert.equal(retiredStatus.retiredAt, retiredAt);
    assert.equal(retiredStatus.snapshotAt, snapshotAt);
    assert.equal(retiredStatus.lifecycle, "retired");
    assert.equal("nodeCheckState" in retiredStatus, false);
    assert.equal(retiredStatus.nodeIndicator, "unmanaged");
    assert.deepEqual(retiredStatus.activeAlerts, []);
    assert.equal(
      logs.filter((e) => e.event === "check_evaluation").length,
      evalsBeforeStatus,
    );
  });
});

void it(
  "keeps high-cardinality status and indicators identical across directory, topology, status, detail, and brief",
  { timeout: 120000 },
  async () => {
    await (
      await createTestWorld()
    ).run(async (world) => {
      const at = await loadHighCardinalityNetwork(world);
      const request = centerRequest(world);

      const dir = nodeDirectoryWithStatusSchema.parse(
        await (await request(`/api/nodes?at=${at}&include=status`)).json(),
      );
      const topo = topologyWithStatusAndCheckLinksSchema.parse(
        await (
          await request(`/api/topology?at=${at}&include=status,checkLinks`)
        ).json(),
      );
      const brief = briefSurfaceSchema.parse(
        await (await request(`/api/brief?at=${at}`)).json(),
      );

      const targets = [
        dir.nodes.find(
          (n) => n.onlineState === "up" && n.topologyConflicts.length === 0,
        )!,
        dir.nodes.find((n) => n.onlineState === "asleep")!,
        dir.nodes.find((n) => n.onlineState === "offline")!,
        dir.nodes.find((n) => n.topologyConflicts.length > 0)!,
      ];
      for (const target of targets) {
        assert.ok(target);
        const status = nodeStatusFullSchema.parse(
          await (
            await request(`/api/nodes/${target.nodeId}/status?at=${at}`)
          ).json(),
        );
        const detail = nodeSurfaceSchema.parse(
          await (await request(`/api/nodes/${target.nodeId}?at=${at}`)).json(),
        );
        const topoNode = topo.nodes.find((n) => n.nodeId === target.nodeId)!;
        const briefNode = brief.nodes.find((n) => n.nodeId === target.nodeId)!;
        for (const peer of [status, detail, topoNode, briefNode]) {
          assert.equal(peer.onlineState, target.onlineState);
          assert.equal(peer.nodeIndicator, target.nodeIndicator);
        }
        assert.deepEqual(status.topologyConflicts, target.topologyConflicts);
      }
    });
  },
);

void it("serves canonical and retired ?part=online with zero observation-graph builds and matches full status fields", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "enoki-status-fast-path-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const [nasSys, nasSys2] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:system",
  });
  const [nasTs] = readScenarioSamples("hybrid-home", {
    observerId: "nas",
    collectorId: "builtin:tailscale",
  });
  assert.ok(nasSys && nasSys2 && nasTs);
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
  const logs: CenterLogEvent[] = [];
  const telemetry = createObservability({ now: () => now }, (event) =>
    logs.push(event),
  );
  const checkService = createCheckService(
    spiedDb,
    telemetry.checkEvaluationFinished,
  );
  const adminToken = "fast-path-admin";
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

  const erroredTs = {
    ...nasTs,
    envelopeId: "fast-path-err",
    output: {
      ...nasTs.output,
      attributes: {
        ...nasTs.output.attributes,
        "edge.collector.tailscale.last_error": "tailscaled socket closed",
      },
    },
  };
  const tokenRes = await api("/api/edge-tokens", "POST", {
    observerId: "nas",
  });
  assert.equal(tokenRes.status, 201);
  const { edgeToken } = (await tokenRes.json()) as { edgeToken: string };
  for (const envelope of [nasSys, erroredTs]) {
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
  assert.ok(/^n[0-9]{8,}$/u.test(nasId));
  const peerNodes = nodeDirectoryListSchema.parse(
    await (await api("/api/nodes")).json(),
  ).nodes;
  const peer = peerNodes.find((n) => n.nodeId !== nasId)!;
  assert.ok(/^n[0-9]{8,}$/u.test(peer.nodeId));

  // Query active online node, offline/unmanaged peer, and collector errors at historical + live times.
  for (const nodeId of [nasId, peer.nodeId]) {
    const full = nodeStatusFullSchema.parse(
      await (await api(`/api/nodes/${nodeId}/status?at=${now}`)).json(),
    );
    readObservationsCalls = 0;
    const online = nodeStatusOnlineSchema.parse(
      await (
        await api(`/api/nodes/${nodeId}/status?part=online&at=${now}`)
      ).json(),
    );
    assert.equal(
      readObservationsCalls,
      0,
      `part=online for ${nodeId} must not build observationFrame`,
    );
    assert.equal(online.onlineState, full.onlineState);
    assert.equal(online.lifecycle, full.lifecycle);
    assert.equal(online.lastSelfAt, full.lastSelfAt);
    assert.equal(online.lastSeenAt, full.lastSeenAt);
    assert.deepEqual(online.collectorErrors, full.collectorErrors);
  }

  // Advance until nas goes offline (past lease) and test retired node too.
  now += 60 * 60_000;
  const offlineFull = nodeStatusFullSchema.parse(
    await (await api(`/api/nodes/${nasId}/status?at=${now}`)).json(),
  );
  readObservationsCalls = 0;
  const offlineOnline = nodeStatusOnlineSchema.parse(
    await (
      await api(`/api/nodes/${nasId}/status?part=online&at=${now}`)
    ).json(),
  );
  assert.equal(readObservationsCalls, 0);
  assert.equal(offlineOnline.onlineState, offlineFull.onlineState);
  assert.equal(offlineOnline.lastSelfAt, offlineFull.lastSelfAt);
  assert.equal(offlineOnline.lastSeenAt, offlineFull.lastSeenAt);
  assert.deepEqual(offlineOnline.collectorErrors, offlineFull.collectorErrors);

  const retireRes = await api(`/api/nodes/${nasId}/retire`, "POST", {});
  assert.equal(retireRes.status, 200);
  readObservationsCalls = 0;
  const retiredOnline = nodeStatusOnlineSchema.parse(
    await (await api(`/api/nodes/${nasId}/status?part=online`)).json(),
  );
  assert.equal(readObservationsCalls, 0);
  assert.equal(retiredOnline.lifecycle, "retired");
});

void it("keeps ?part=online parity with full /status on neighbor expiry, reporter retirement, retained peers, asleep nodes, and tailnet offline contacts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "enoki-status-m1-m2-"));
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
  const logs: CenterLogEvent[] = [];
  const telemetry = createObservability({ now: () => now }, (event) =>
    logs.push(event),
  );
  const checkService = createCheckService(
    spiedDb,
    telemetry.checkEvaluationFinished,
  );
  const adminToken = "m1-m2-admin";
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

  async function issueAndIngest(
    observerId: string,
    envelopes: ObservationEnvelope[],
  ) {
    const tokenRes = await api("/api/edge-tokens", "POST", { observerId });
    assert.equal(tokenRes.status, 201);
    const { edgeToken } = (await tokenRes.json()) as { edgeToken: string };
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
  }

  async function assertOnlineMatchesFull(nodeId: string, at: number) {
    const fullRes = await api(`/api/nodes/${nodeId}/status?at=${at}`);
    assert.equal(fullRes.status, 200, `${nodeId}@${at} full status`);
    const full = nodeStatusFullSchema.parse(await fullRes.json());
    readObservationsCalls = 0;
    const onlineRes = await api(
      `/api/nodes/${nodeId}/status?part=online&at=${at}`,
    );
    assert.equal(onlineRes.status, 200, `${nodeId}@${at} part=online`);
    const online = nodeStatusOnlineSchema.parse(await onlineRes.json());
    assert.equal(
      readObservationsCalls,
      0,
      `part=online for ${nodeId}@${at} must not build observationFrame`,
    );
    assert.equal(online.onlineState, full.onlineState);
    assert.equal(online.lifecycle, full.lifecycle);
    assert.equal(online.lastSelfAt, full.lastSelfAt);
    assert.equal(online.lastSeenAt, full.lastSeenAt);
    assert.deepEqual(online.collectorErrors, full.collectorErrors);
    return { full, online };
  }

  // nas self-reports at t=1000 (leaseMs=60_000).
  await issueAndIngest("nas", [
    {
      observerId: "nas",
      collectorId: "builtin:tailscale",
      collectorVersion: "0.3.1",
      envelopeId: "nas-self-1",
      observedAt: 1000,
      leaseMs: 60_000,
      output: {
        topology: {
          anchors: ["tailscale:nas"],
          neighbors: [
            {
              anchors: ["tailscale:ephemeral-peer"],
              attributes: { "overlay.dns_name": "peer.home.enoki.test" },
            },
            {
              anchors: ["tailscale:offline-with-lastseen"],
              attributes: {
                "overlay.dns_name": "off-ls.home.enoki.test",
                "overlay.tailnet.online": false,
                "overlay.tailnet.last_seen_at": 500,
              },
            },
            {
              anchors: ["tailscale:offline-no-lastseen"],
              attributes: {
                "overlay.dns_name": "off-nls.home.enoki.test",
                "overlay.tailnet.online": true,
              },
            },
          ],
        },
        attributes: { "sys.name": "nas" },
      },
    },
    {
      observerId: "nas",
      collectorId: "builtin:tailscale",
      collectorVersion: "0.3.1",
      envelopeId: "nas-self-2",
      observedAt: 1500,
      leaseMs: 60_000,
      output: {
        topology: {
          anchors: ["tailscale:nas"],
          neighbors: [
            {
              anchors: ["tailscale:ephemeral-peer"],
              attributes: { "overlay.dns_name": "peer.home.enoki.test" },
            },
            {
              anchors: ["tailscale:offline-with-lastseen"],
              attributes: {
                "overlay.dns_name": "off-ls.home.enoki.test",
                "overlay.tailnet.online": false,
                "overlay.tailnet.last_seen_at": 500,
              },
            },
            {
              anchors: ["tailscale:offline-no-lastseen"],
              attributes: {
                "overlay.dns_name": "off-nls.home.enoki.test",
                "overlay.tailnet.online": false,
              },
            },
            {
              anchors: ["tailscale:offline-never-online"],
              attributes: {
                "overlay.dns_name": "off-never.home.enoki.test",
                "overlay.tailnet.online": false,
              },
            },
          ],
        },
      },
    },
  ]);

  // Ephemeral managed node (asleep after lease expiry) + router reporting nas as neighbor at t=2000.
  now = 2000;
  await issueAndIngest("roamer", [
    {
      observerId: "roamer",
      collectorId: "builtin:system",
      collectorVersion: "0.3.1",
      envelopeId: "roamer-1",
      observedAt: 1200,
      leaseMs: 60_000,
      output: {
        topology: { anchors: ["tailscale:roamer"] },
        attributes: { "sys.lifecycle": "ephemeral", "sys.name": "roamer" },
      },
    },
  ]);
  await issueAndIngest("router", [
    {
      observerId: "router",
      collectorId: "builtin:tailscale",
      collectorVersion: "0.3.1",
      envelopeId: "router-1",
      observedAt: 2000,
      leaseMs: 60_000,
      output: {
        topology: {
          anchors: ["tailscale:router"],
          neighbors: [{ anchors: ["tailscale:nas"] }],
        },
        attributes: { "sys.name": "router" },
      },
    },
  ]);

  const nasId = spiedDb.nodeIdForObserver("nas")!;
  const routerId = spiedDb.nodeIdForObserver("router")!;
  const roamerId = spiedDb.nodeIdForObserver("roamer")!;
  const directory = nodeDirectoryListSchema.parse(
    await (await api("/api/nodes")).json(),
  ).nodes;
  const peer = directory.find((n) => n.title === "peer")!;
  const offlineWithLastSeen = directory.find((n) => n.title === "off-ls")!;
  const offlineNoLastSeen = directory.find((n) => n.title === "off-nls")!;
  const offlineNeverOnline = directory.find((n) => n.title === "off-never")!;
  assert.ok(
    peer && offlineWithLastSeen && offlineNoLastSeen && offlineNeverOnline,
  );

  // Active managed + active neighbor: nas lastSelfAt=1500, router reports nas at 2000 -> lastSeenAt=2000.
  const activeNas = await assertOnlineMatchesFull(nasId, 2500);
  assert.equal(activeNas.online.lastSelfAt, 1500);
  assert.equal(activeNas.online.lastSeenAt, 2000);

  // Active unmanaged peers (including tailnet offline with/without last_seen_at) match full /status with 0 graphBuilds.
  const activePeer = await assertOnlineMatchesFull(peer.nodeId, 2500);
  assert.equal(activePeer.online.onlineState, "unmanaged");
  assert.equal(activePeer.online.lastSeenAt, 1500);

  const offLs = await assertOnlineMatchesFull(offlineWithLastSeen.nodeId, 2500);
  assert.equal(offLs.online.lastSeenAt, 500);

  const offNls = await assertOnlineMatchesFull(offlineNoLastSeen.nodeId, 2500);
  assert.equal(offNls.online.lastSeenAt, 1000);

  const offNever = await assertOnlineMatchesFull(
    offlineNeverOnline.nodeId,
    2500,
  );
  assert.equal(offNever.online.lastSeenAt, undefined);

  // Push active check while offlineNeverOnline is alive at now=2500; retention at now=100_000 is verified below.
  now = 2500;
  const pull = await (await api("/api/workspace/pull")).json();
  const push = await api("/api/workspace/push", "POST", {
    state: pull.state,
    files: {
      ...pull.files,
      "checks/peer-check.ts": `import type { CheckDefinition } from "@enoki/sdk";
export default {
  name: "Peer check",
  source: "${nasId}",
  target: { node: "${offlineNeverOnline.nodeId}" },
  ttlSeconds: 60,
  evaluate(ctx) { return ctx.up("ok"); }
} satisfies CheckDefinition;`,
    },
  });
  assert.equal(push.status, 200, await push.clone().text());

  // Counterexample 1 (both leases expired at at=100_000): nas reverts to lastSelfAt=1500; roamer is asleep.
  now = 100_000;
  const expiredNas = await assertOnlineMatchesFull(nasId, 100_000);
  assert.equal(expiredNas.online.onlineState, "offline");
  assert.equal(expiredNas.online.lastSelfAt, 1500);
  assert.equal(expiredNas.online.lastSeenAt, 1500);
  const asleepRoamer = await assertOnlineMatchesFull(roamerId, 100_000);
  assert.equal(asleepRoamer.online.onlineState, "asleep");

  // Counterexample 2 (router retired at t=3000): at=2500 had lastSeenAt=2000, at=5000 excludes router -> 1500.
  now = 3000;
  assert.equal(
    (await api(`/api/nodes/${routerId}/retire`, "POST", {})).status,
    200,
  );
  const beforeRouterRetire = await assertOnlineMatchesFull(nasId, 2500);
  assert.equal(beforeRouterRetire.online.lastSeenAt, 2000);
  const afterRouterRetire = await assertOnlineMatchesFull(nasId, 5000);
  assert.equal(afterRouterRetire.online.lastSeenAt, 1500);

  // M1: Expired unreferenced neighbor returns 404 node_not_found across ?part=online and all other endpoints.
  now = 100_000;
  for (const path of [
    `/api/nodes/${peer.nodeId}/status?part=online`,
    `/api/nodes/${peer.nodeId}/status`,
    `/api/nodes/${peer.nodeId}/status?part=checks`,
    `/api/nodes/${peer.nodeId}/status?part=conflicts`,
    `/api/nodes/${peer.nodeId}/status?part=indicator`,
    `/api/nodes/${peer.nodeId}`,
    `/api/nodes/${peer.nodeId}/identity`,
    `/api/nodes/${peer.nodeId}/addresses`,
  ]) {
    const res = await api(path);
    assert.equal(res.status, 404, path);
    assert.deepEqual(await res.json(), { code: "node_not_found" }, path);
  }

  // Retained expired neighbor (via guardrail or case) returns 200 OK matching full /status.
  assert.equal(
    (
      await api(`/api/nodes/${peer.nodeId}/guardrail`, "PUT", {
        name: "Retained Peer",
        pointer: [],
        taboo: [],
      })
    ).status,
    200,
  );
  const retainedFull = nodeStatusFullSchema.parse(
    await (await api(`/api/nodes/${peer.nodeId}/status`)).json(),
  );
  const retainedOnline = nodeStatusOnlineSchema.parse(
    await (await api(`/api/nodes/${peer.nodeId}/status?part=online`)).json(),
  );
  assert.equal(retainedOnline.onlineState, retainedFull.onlineState);
  assert.equal(retainedOnline.lifecycle, retainedFull.lifecycle);
  assert.equal(retainedOnline.lastSelfAt, retainedFull.lastSelfAt);
  assert.equal(retainedOnline.lastSeenAt, retainedFull.lastSeenAt);

  // Retained via case as well (using offlineWithLastSeen, which has no guardrail).
  assert.equal(
    (
      await api("/api/cases", "POST", {
        caseId: "peer-case",
        title: "Offline peer",
        verdict: "Investigating",
        nodeIds: [offlineWithLastSeen.nodeId],
      })
    ).status,
    201,
  );
  const caseFull = nodeStatusFullSchema.parse(
    await (await api(`/api/nodes/${offlineWithLastSeen.nodeId}/status`)).json(),
  );
  const caseOnline = nodeStatusOnlineSchema.parse(
    await (
      await api(`/api/nodes/${offlineWithLastSeen.nodeId}/status?part=online`)
    ).json(),
  );
  assert.equal(caseOnline.onlineState, caseFull.onlineState);
  assert.equal(caseOnline.lastSeenAt, caseFull.lastSeenAt);

  // Retained via active check rule pushed at now=2500 (using offlineNeverOnline); ?part=online and full /status run 0 check sandboxes.
  const checkEvalsBefore = logs.filter(
    (e) => e.event === "check_evaluation",
  ).length;
  readObservationsCalls = 0;
  const ruleFull = nodeStatusFullSchema.parse(
    await (await api(`/api/nodes/${offlineNeverOnline.nodeId}/status`)).json(),
  );
  const fullGraphReads = readObservationsCalls;
  const evalsAfterFull = logs.filter(
    (e) => e.event === "check_evaluation",
  ).length;
  assert.equal(evalsAfterFull, checkEvalsBefore);
  readObservationsCalls = 0;
  const ruleOnline = nodeStatusOnlineSchema.parse(
    await (await api(`/api/nodes/off-never/status?part=online`)).json(),
  );
  // Single observationFrame build (reusing cachedQuery): 1 read at `now` + 1 read at retained `peerAt`.
  assert.equal(readObservationsCalls, fullGraphReads);
  assert.equal(readObservationsCalls, 2);
  assert.equal(
    logs.filter((e) => e.event === "check_evaluation").length,
    evalsAfterFull,
  );
  assert.equal(ruleOnline.onlineState, ruleFull.onlineState);
  assert.equal(ruleOnline.lastSeenAt, ruleFull.lastSeenAt);
});

void it("keeps ?part=online and full /status parity for multi-anchor ownership, primary-only fallback, shared anchor conflicts, and handover", async (t) => {
  async function createHarness(tag: string) {
    const dir = await mkdtemp(join(tmpdir(), `enoki-status-anchors-${tag}-`));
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
    const adminToken = `status-anchors-${tag}`;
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
    const assertOnlineMatchesFull = async (nodeId: string, at: number) => {
      const fullRes = await api(`/api/nodes/${nodeId}/status?at=${at}`);
      assert.equal(fullRes.status, 200, `${nodeId}@${at} full status`);
      const full = nodeStatusFullSchema.parse(await fullRes.json());
      readObservationsCalls = 0;
      const onlineRes = await api(
        `/api/nodes/${nodeId}/status?part=online&at=${at}`,
      );
      assert.equal(onlineRes.status, 200, `${nodeId}@${at} part=online`);
      const online = nodeStatusOnlineSchema.parse(await onlineRes.json());
      assert.equal(
        readObservationsCalls,
        0,
        `part=online for ${nodeId}@${at} must not build observationFrame`,
      );
      assert.equal(online.onlineState, full.onlineState);
      assert.equal(online.lifecycle, full.lifecycle);
      assert.equal(online.lastSelfAt, full.lastSelfAt);
      assert.equal(online.lastSeenAt, full.lastSeenAt);
      return { full, online };
    };
    const assertNodeNotFound = async (nodeId: string, at: number) => {
      for (const path of [
        `/api/nodes/${nodeId}/status?part=online&at=${at}`,
        `/api/nodes/${nodeId}/status?at=${at}`,
        `/api/nodes/${nodeId}?at=${at}`,
        `/api/nodes/${nodeId}/identity?at=${at}`,
        `/api/nodes/${nodeId}/addresses?at=${at}`,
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
      assertOnlineMatchesFull,
      assertNodeNotFound,
      setNow: (value: number) => {
        now = value;
      },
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
            neighbors: [{ anchors: ["mac:02:00:00:00:00:aa"] }],
          },
          attributes: { "sys.name": "router" },
        },
      },
    ]);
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
              { anchors: ["mac:02:00:00:00:00:aa", "tailscale:laptop"] },
            ],
          },
        },
      },
    ]);
    const oldPeerId = "n00000002";
    const laptopId = h.spiedDb.nodeIdForObserver("laptop")!;
    assert.equal(laptopId, "n00000003");
    h.setNow(2500);

    const graph = topologyGraphSchema.parse(
      await (await h.api("/api/topology?at=2500")).json(),
    );
    assert.equal(
      graph.nodes.some((n) => n.nodeId === oldPeerId),
      false,
    );
    await h.assertNodeNotFound(oldPeerId, 2500);
    const laptopStatus = await h.assertOnlineMatchesFull(laptopId, 2500);
    assert.equal(laptopStatus.online.lastSeenAt, 2000);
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
              { anchors: ["mac:02:00:00:00:00:01"] },
              { anchors: ["tailscale:peer2"] },
            ],
          },
          attributes: { "sys.name": "router" },
        },
      },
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
              { anchors: ["mac:02:00:00:00:00:01", "tailscale:peer2"] },
            ],
          },
        },
      },
    ]);
    h.setNow(2500);
    const graph = topologyGraphSchema.parse(
      await (await h.api("/api/topology?at=2500")).json(),
    );
    assert.equal(
      graph.nodes.some((n) => n.nodeId === "n00000003"),
      false,
    );
    await h.assertNodeNotFound("n00000003", 2500);
    const peer1Status = await h.assertOnlineMatchesFull("n00000002", 2500);
    assert.equal(peer1Status.online.onlineState, "unmanaged");
    assert.equal(peer1Status.online.lastSeenAt, 2000);
  }

  // Counterexample 3: Shared anchor conflict discards claims; expiry hands over ownership.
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
            neighbors: [{ anchors: ["tailscale:shared"] }],
          },
          attributes: { "sys.name": "router" },
        },
      },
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
            neighbors: [{ anchors: ["tailscale:shared"] }],
          },
        },
      },
    ]);
    const nasId = h.spiedDb.nodeIdForObserver("nas")!;
    const laptopId = h.spiedDb.nodeIdForObserver("laptop")!;
    assert.equal(nasId, "n00000001");
    assert.equal(laptopId, "n00000002");

    // Conflict at at=1350.
    h.setNow(1350);
    const conflictNas = await h.assertOnlineMatchesFull(nasId, 1350);
    const conflictLaptop = await h.assertOnlineMatchesFull(laptopId, 1350);
    assert.equal(conflictNas.online.lastSeenAt, 1000);
    assert.equal(conflictLaptop.online.lastSeenAt, 1200);

    // Handover at at=2500 after nas lease expired at 1400.
    h.setNow(2500);
    const handoverNas = await h.assertOnlineMatchesFull(nasId, 2500);
    const handoverLaptop = await h.assertOnlineMatchesFull(laptopId, 2500);
    assert.equal(handoverNas.online.onlineState, "offline");
    assert.equal(handoverNas.online.lastSeenAt, 1000);
    assert.equal(handoverLaptop.online.onlineState, "up");
    assert.equal(handoverLaptop.online.lastSeenAt, 2000);
  }
});

void it("matches full /status when sys.lifecycle has surrounding whitespace (alwaysOn and offline)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "enoki-status-lifecycle-trim-"));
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
  const adminToken = "status-lifecycle-trim";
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

  const tokenRes = await api("/api/edge-tokens", "POST", {
    observerId: "roamer",
  });
  assert.equal(tokenRes.status, 201);
  const { edgeToken } = (await tokenRes.json()) as { edgeToken: string };
  const ingestRes = await app.request(
    new Request("http://center.test/api/ingest", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${edgeToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        observerId: "roamer",
        collectorId: "builtin:system",
        collectorVersion: "0.3.1",
        envelopeId: "roamer-padded",
        observedAt: 1000,
        leaseMs: 500,
        output: {
          topology: { anchors: ["tailscale:roamer"] },
          attributes: {
            "sys.lifecycle": " ephemeral ",
            "sys.name": "roamer",
          },
        },
      }),
    }),
  );
  assert.equal(ingestRes.status, 202);

  const roamerId = spiedDb.nodeIdForObserver("roamer")!;
  now = 2000;
  const full = nodeStatusFullSchema.parse(
    await (await api(`/api/nodes/${roamerId}/status?at=2000`)).json(),
  );
  assert.equal(full.lifecycle, "alwaysOn");
  assert.equal(full.onlineState, "offline");

  readObservationsCalls = 0;
  const online = nodeStatusOnlineSchema.parse(
    await (
      await api(`/api/nodes/${roamerId}/status?part=online&at=2000`)
    ).json(),
  );
  assert.equal(readObservationsCalls, 0);
  assert.equal(online.lifecycle, full.lifecycle);
  assert.equal(online.onlineState, full.onlineState);
});

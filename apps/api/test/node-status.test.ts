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

    // part=checks, part=indicator, and full status on router only evaluate router's 1 check (not nas/switch).
    const evalsBeforeRouter = checkEvals();
    const routerChecks = nodeStatusChecksSchema.parse(
      await (
        await request(`/api/nodes/${router.nodeId}/status?part=checks`)
      ).json(),
    );
    assert.equal(routerChecks.nodeCheckState, "up");
    assert.equal(routerChecks.checks.length, 1);
    assert.equal(checkEvals(), evalsBeforeRouter + 1);

    const routerIndicator = nodeStatusIndicatorSchema.parse(
      await (
        await request(`/api/nodes/${router.nodeId}/status?part=indicator`)
      ).json(),
    );
    assert.equal(routerIndicator.nodeIndicator, "healthy");
    assert.equal(checkEvals(), evalsBeforeRouter + 2);

    const routerFull = nodeStatusFullSchema.parse(
      await (await request(`/api/nodes/${router.nodeId}/status`)).json(),
    );
    assert.equal(routerFull.onlineState, "up");
    assert.equal(routerFull.nodeCheckState, "up");
    assert.equal(routerFull.nodeIndicator, "healthy");
    assert.equal(checkEvals(), evalsBeforeRouter + 3);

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

    // Online node with single failing check must keep nodeCheckState=unknown while preserving real failure semantics on surfaces.
    const statusChecks = nodeStatusChecksSchema.parse(
      await (
        await request(`/api/nodes/${nas.nodeId}/status?part=checks`)
      ).json(),
    );
    assert.equal(statusChecks.nodeCheckState, "unknown");
    assert.equal(statusChecks.checks[0]?.status, "failed");
    if (statusChecks.checks[0]?.status === "failed") {
      assert.equal(statusChecks.checks[0].errorCode, "check_evaluation_failed");
    }

    const fullStatus = nodeStatusFullSchema.parse(
      await (await request(`/api/nodes/${nas.nodeId}/status`)).json(),
    );
    assert.equal(fullStatus.onlineState, "up");
    assert.equal(fullStatus.nodeCheckState, "unknown");
    assert.equal(fullStatus.nodeIndicator, "unknown");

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
      assert.equal(surface.nodeCheckState, "unknown");
      assert.equal(surface.nodeIndicator, "unknown");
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
      assert.equal(surface.nodeCheckState, "down");
      assert.equal(surface.nodeIndicator, "critical");
    }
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
    assert.equal(retiredStatus.nodeCheckState, "unchecked");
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
          assert.equal(peer.nodeCheckState, target.nodeCheckState);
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
  const telemetry = createObservability({ now: () => now }, () => {});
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

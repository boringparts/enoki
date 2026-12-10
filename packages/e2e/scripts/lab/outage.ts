import assert from "node:assert/strict";

import {
  notificationWebhookPayloadSchema,
  timelineEventDetailResponseSchema,
  timelineSurfaceSchema,
} from "@enoki/core";

import { docker, until } from "./command.ts";
import { packedCli } from "./production.ts";
import type { LabRun } from "./run.ts";
import type { Recovery, createScenario } from "./scenario.ts";

export async function verifyOutage(
  run: LabRun,
  lab: Awaited<ReturnType<typeof createScenario>>,
  nodeId: string,
) {
  const snapshots = new Map<string, Recovery["frozenSnapshot"]>();
  const node = async () => {
    const body = JSON.parse(
      await packedCli(lab.center.url, lab.adminToken, [
        "node",
        nodeId,
        "--output=structured",
      ]),
    ) as {
      data: {
        nodes: [
          {
            disconnectionRecords: {
              eventRef: string;
              startedAt: number;
              recoveredAt: number;
            }[];
          },
        ];
      };
    };
    const records = await Promise.all(
      body.data.nodes[0].disconnectionRecords.map(async (record) => {
        let frozenSnapshot = snapshots.get(record.eventRef);
        if (frozenSnapshot === undefined) {
          const response = await fetch(
            new URL(`/api/timeline/${record.eventRef}`, lab.center.url),
            {
              headers: { authorization: `Bearer ${lab.adminToken}` },
            },
          );
          assert.equal(response.status, 200, "disconnection snapshot detail");
          const detail = timelineEventDetailResponseSchema.parse(
            await response.json(),
          );
          if (detail.event.kind !== "disconnectionRecord")
            throw new Error("Timeline event is not a disconnection record");
          frozenSnapshot = detail.event
            .frozenSnapshot as unknown as Recovery["frozenSnapshot"];
          snapshots.set(record.eventRef, frozenSnapshot);
        }
        return { ...record, frozenSnapshot };
      }),
    );
    return { disconnectionRecords: records };
  };
  const carrier = (up: boolean) =>
    run.ns("switch", "ip", "link", "set", "split-lan0", up ? "up" : "down");
  const connectivity = (state: "up" | "unknown") =>
    until(
      `carrier and upstream probes are ${state}`,
      lab.topology,
      ({ probes, probeLinks }) => {
        const carrierProbe = probes.find(
          (c) => c.probeId === "carrier" && c.sourceId === nodeId,
        );
        return (
          carrierProbe?.status === "evaluated" &&
          carrierProbe.verdict.state === state &&
          probeLinks.some(
            (l) =>
              l.probeId === "upstream" &&
              l.sourceId === nodeId &&
              l.status === "evaluated" &&
              l.verdict.state === state,
          )
        );
      },
    );
  await connectivity("up");
  const start = Date.now();
  await carrier(false);
  assert.match(
    await run.ns("split", "ip", "link", "show", "lan0"),
    /NO-CARRIER/u,
  );
  // A sample taken while nsenter was starting could still reach the center.
  const unplugged = Date.now();
  // Another active observer supplies a center-visible time watermark while
  // the disconnected node continues sampling independently. Cover the full
  // 30-second sweep period after the five-second TTL so a replay with a
  // different sweep phase also sees expiry before any backfill arrives.
  const online = await until(
    "other gateway uploads during the unplugged interval",
    lab.accepted,
    (entries) =>
      entries.some(
        (e) => e.observerId === "router" && e.observedAt > unplugged + 36_000,
      ),
  );
  assert.ok(
    !online.some((e) => e.observerId === "split" && e.observedAt > unplugged),
  );
  // The center expires inputs on its maintenance cadence. Keep the cable
  // unplugged until both public verdicts have actually changed and the
  // offline buffer exceeds one 64-envelope drain chunk.
  const offlineStatus = await until(
    "split offline status shows multi-chunk backlog and upload error",
    () => lab.edgeStatus("split"),
    (status) =>
      status.observerId === "split" &&
      status.buffer.count >= 65 &&
      status.buffer.bytes > 0 &&
      status.upload.lastError !== null &&
      ["carrier", "default-route", "upstream"].every((id) =>
        status.collectors.some(
          (c) =>
            c.id === id &&
            c.runs > 0 &&
            c.lastDurationMs >= 0 &&
            c.lastSteps !== null &&
            c.maxSteps !== null,
        ),
      ),
  );
  assert.ok(offlineStatus.buffer.count >= 65);
  const offlineTopology = await until(
    "split becomes offline with critical nodeIndicator",
    lab.topology,
    (graph) => {
      const splitNode = graph.nodes.find((n) => n.nodeId === nodeId);
      return (
        splitNode?.onlineState === "offline" &&
        splitNode.nodeIndicator === "critical"
      );
    },
  );
  assert.ok(
    offlineTopology.nodes.some(
      (n) =>
        n.nodeId === nodeId &&
        n.onlineState === "offline" &&
        n.nodeIndicator === "critical",
    ),
  );
  await connectivity("unknown");
  const offlineQuery = new URLSearchParams({
    kind: "transitionEvent",
    alert: "builtin:node-offline",
    node: nodeId,
    from: String(start),
  });
  const offlineEvent = await until(
    "recorded split offline transition",
    async () => {
      const response = await fetch(
        `${lab.center.url}/api/timeline?${offlineQuery}`,
        {
          headers: { authorization: `Bearer ${lab.adminToken}` },
        },
      );
      assert.equal(response.status, 200);
      return timelineSurfaceSchema
        .parse(await response.json())
        .events.find(
          (event) =>
            event.kind === "transitionEvent" && event.toState === "critical",
        );
    },
    (event) => event !== undefined,
  );
  assert.ok(offlineEvent);
  // Late topology samples can fill the historical lease gap after recovery.
  const outageBrief = await lab.briefSurface(offlineEvent.observedAt);
  const split = outageBrief.nodes.find((n) => n.nodeId === nodeId);
  assert.equal(split?.onlineState, "offline");
  assert.equal(split?.nodeIndicator, "critical");
  await lab.checkpoint("unplugged");
  // Hold uploads briefly as carrier returns so split buffers `lan.stable_carrier = 1`
  // into the final recovery chunk while router stays online throughout multi-chunk backfill.
  await run.ns(
    "split",
    "iptables",
    "-I",
    "OUTPUT",
    "-d",
    "10.77.0.3",
    "-j",
    "REJECT",
  );
  const restored = Date.now();
  await carrier(true);
  await until(
    "split carrier collector samples recovered link before upload drains",
    async () => {
      const log = await docker(
        "exec",
        run.container("split"),
        "journalctl",
        "-u",
        "enoki-edge",
        "-o",
        "cat",
        "--no-pager",
        "--since",
        "@" + Math.floor(restored / 1000),
        "--grep",
        '"operation":"carrier"',
      );
      return log
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map(
          (line) =>
            JSON.parse(line) as {
              at: number;
              durationMs: number;
              event: string;
              errorCode: string | null;
            },
        );
    },
    (events) =>
      events.some(
        (e) =>
          e.event === "collection" &&
          (e.errorCode === null || e.errorCode === "buffer_eviction") &&
          e.at - e.durationMs >= restored,
      ),
  );
  await run.ns(
    "split",
    "iptables",
    "-D",
    "OUTPUT",
    "-d",
    "10.77.0.3",
    "-j",
    "REJECT",
  );
  // Reset any exponential upload backoff incurred during the brief hold so
  // persisted pre-recovery + `lan.stable_carrier = 1` envelopes drain immediately.
  await docker(
    "exec",
    run.container("split"),
    "systemctl",
    "restart",
    "enoki-edge",
  );
  const record = (
    await until(
      "downward carrier transition in the recovered node timeline",
      node,
      (n) =>
        n.disconnectionRecords?.some(
          (r) =>
            r.startedAt >= start &&
            r.frozenSnapshot.networkEvent?.kind === "carrier" &&
            r.frozenSnapshot.networkEvent.carrierUp === false,
        ),
    )
  ).disconnectionRecords.find(
    (r) =>
      r.startedAt >= start &&
      r.frozenSnapshot.networkEvent?.carrierUp === false,
  )!;
  assert.match(record.frozenSnapshot.reason, /^upload_(unreachable|timeout)$/u);
  assert.equal(record.frozenSnapshot.networkEvent?.interface, "lan0");
  assert.ok(record.recoveredAt >= restored && record.startedAt <= restored);
  assert.ok(
    record.frozenSnapshot.recent.some(
      (entry) =>
        entry.collectorId === "builtin:network" &&
        entry.observedAt <= record.startedAt,
    ),
  );
  const batches = await lab.acceptedBatches();
  const recoveryIndex = batches.findIndex(
    (batch) =>
      "envelopes" in batch &&
      batch.disconnectionRecord?.startedAt === record.startedAt &&
      batch.disconnectionRecord.recoveredAt === record.recoveredAt,
  );
  assert.ok(recoveryIndex >= 0, "Expected recovery batch in acceptedBatches");
  const splitOutageChunks = batches.slice(0, recoveryIndex + 1).filter(
    (
      batch,
    ): batch is {
      envelopes: Awaited<
        ReturnType<typeof lab.acceptedBatches>
      >[number] extends infer B
        ? B extends { envelopes: infer E }
          ? E
          : never
        : never;
      disconnectionRecord?: Recovery;
    } =>
      "envelopes" in batch &&
      (batch.disconnectionRecord?.startedAt === record.startedAt ||
        batch.envelopes.some(
          (e) =>
            e.observerId === "split" &&
            e.observedAt > unplugged &&
            e.observedAt < restored,
        )),
  );
  assert.ok(
    splitOutageChunks.length >= 2,
    `Expected chunked backfill (>=2 batches), got ${splitOutageChunks.length}`,
  );
  for (const [idx, chunk] of splitOutageChunks.entries()) {
    assert.ok(chunk.envelopes.length <= 64);
    if (idx < splitOutageChunks.length - 1) {
      assert.equal(chunk.disconnectionRecord, undefined);
    } else {
      assert.ok(
        chunk.envelopes.length > 1,
        "Expected observations in the recovery tail",
      );
      assert.equal(chunk.disconnectionRecord?.startedAt, record.startedAt);
      assert.equal(chunk.disconnectionRecord?.recoveredAt, record.recoveredAt);
    }
  }
  const encodings = await lab.ingestEncodings();
  assert.ok(
    encodings.some(
      (entry) =>
        entry.observerId === "split" &&
        entry.contentEncoding === "gzip" &&
        entry.compressedBytes < entry.uncompressedBytes,
    ),
    "Expected gzip-compressed ingest from split edge",
  );
  await until(
    "split edge buffer drains after reconnect",
    () => lab.edgeStatus("split"),
    (status) => status.buffer.count === 0 && status.upload.successes > 0,
  );
  const buffered = batches
    .flatMap((b) => ("envelopes" in b ? b.envelopes : [b]))
    .filter(
      (e) =>
        e.observerId === "split" &&
        e.observedAt > unplugged &&
        e.observedAt < restored,
    );
  const offline = buffered.filter((e) =>
    e.output.metrics?.some(
      (m) => m.key === "lan.stable_carrier" && m.value === 0,
    ),
  );
  assert.ok(
    offline.some((e) =>
      buffered
        .slice(0, buffered.indexOf(e))
        .some((earlier) => earlier.observedAt > e.observedAt),
    ),
    "A faster built-in measurement should precede a slow, earlier observation on replay",
  );
  for (const key of ["lan.stable_carrier", "lan.upstream_connected"]) {
    const response = await fetch(
      `${lab.center.url}/api/nodes/${nodeId}/metrics/${key}?from=${start}&at=${restored}`,
      { headers: { authorization: `Bearer ${lab.adminToken}` } },
    );
    assert.equal(response.status, 200);
    const window = (await response.json()) as {
      segments: {
        granularity: string;
        points: { observedAt: number; value: number }[];
      }[];
    };
    const points = window.segments
      .filter((s) => s.granularity === "raw")
      .flatMap((s) => s.points);
    const observations = buffered.filter((e) =>
      e.output.metrics?.some((m) => m.key === key && m.value === 0),
    );
    assert.ok(
      observations.length >= 2,
      `Expected repeated buffered readings for ${key}`,
    );
    for (const e of observations)
      assert.ok(
        points.some((p) => p.observedAt === e.observedAt && p.value === 0),
      );
  }
  await connectivity("up");
  await until(
    "offline and carrier-link incidents are preserved with their recovery transitions",
    async () => {
      const res = await fetch(
        `${lab.center.url}/api/timeline?kind=transitionEvent&from=${start}&limit=500`,
        { headers: { authorization: `Bearer ${lab.adminToken}` } },
      );
      assert.equal(res.status, 200);
      return timelineSurfaceSchema.parse(await res.json()).events;
    },
    (events) => {
      const splitEvents = events
        .filter((event) => event.kind === "transitionEvent")
        .filter((event) => event.subjectNodeId === nodeId);
      return (
        splitEvents.some(
          (event) =>
            event.eventRef === offlineEvent.eventRef &&
            event.toState === "critical",
        ) &&
        splitEvents.some(
          (event) =>
            event.alertId === "builtin:node-offline" &&
            event.observedAt > offlineEvent.observedAt &&
            event.fromState === "critical" &&
            event.toState === "ok",
        ) &&
        splitEvents.some(
          (event) =>
            event.alertId === "carrier-link" && event.toState === "critical",
        ) &&
        splitEvents.some(
          (event) =>
            event.alertId === "carrier-link" &&
            event.fromState === "critical" &&
            event.toState === "ok",
        )
      );
    },
  );
  const webhookDeliveries = await lab.webhookRequests();
  assert.equal(
    webhookDeliveries.some((req) => {
      const payload = notificationWebhookPayloadSchema.safeParse(
        JSON.parse(req.body),
      );
      return payload.success && payload.data.alertId === "carrier-link";
    }),
    false,
    "Expected zero stale carrier-link webhook notifications during multi-chunk backfill",
  );
  const splitFailures = (await lab.edgeStatus("split")).upload.failures;
  const lostRoute = Date.now();
  await run.ns("split", "ip", "route", "del", "default", "via", "192.168.2.2");
  assert.equal(await run.ns("split", "ip", "route", "show", "default"), "");
  // While the recorder is unreachable, the service journal confirms that the
  // local collector completed a sample with the default route still absent.
  const missingSince = Date.now();
  await until(
    "split client samples the absent default route",
    async () => {
      const log = await docker(
        "exec",
        run.container("split"),
        "journalctl",
        "-u",
        "enoki-edge",
        "-o",
        "cat",
        "--no-pager",
        "--since",
        "@" + Math.floor(missingSince / 1000),
        "--grep",
        '"operation":"default-route"',
      );
      return log
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map(
          (line) =>
            JSON.parse(line) as {
              at: number;
              durationMs: number;
              event: string;
              errorCode: string | null;
            },
        );
    },
    (events) =>
      events.some(
        (e) =>
          e.event === "collection" &&
          e.errorCode === null &&
          e.at - e.durationMs >= missingSince,
      ),
  );
  await until(
    "split upload fails while the default route is absent",
    () => lab.edgeStatus("split"),
    (status) =>
      status.upload.failures > splitFailures && status.buffer.count > 0,
  );
  await run.ns("split", "ip", "route", "add", "default", "via", "192.168.2.2");
  await until(
    "buffered observation of the missing default gateway",
    lab.accepted,
    (entries) =>
      entries.some(
        (e) =>
          e.observerId === "split" &&
          e.collectorId === "default-route" &&
          e.observedAt >= missingSince &&
          e.output.attributes?.["lan.default_gateway"] === null,
      ),
  );
  await until(
    "default route loss frozen in a separate recovery record",
    node,
    (n) =>
      n.disconnectionRecords?.some(
        (r) =>
          r.startedAt >= lostRoute &&
          /^upload_(unreachable|timeout)$/u.test(r.frozenSnapshot.reason) &&
          r.frozenSnapshot.networkEvent?.kind === "defaultRoute" &&
          r.frozenSnapshot.networkEvent.action === "removed" &&
          r.frozenSnapshot.networkEvent.nextHops?.some(
            (h) => h.gateway === "192.168.2.2",
          ),
      ),
  );
  // Fail the primary client's upload between periodic collections. The first
  // acknowledgement clears the small buffer, leaving recovery as its own request.
  const nextSample = Date.now();
  await until(
    "client completed its periodic network and gateway samples",
    lab.accepted,
    (entries) =>
      ["builtin:network", "default-route"].every((id) =>
        entries.some(
          (e) =>
            e.observerId === "client" &&
            e.collectorId === id &&
            e.observedAt >= nextSample,
        ),
      ),
  );
  const clientFailures = (await lab.edgeStatus("client")).upload.failures;
  const blockRecorder = [
    "OUTPUT",
    "-d",
    "10.77.0.3",
    "-p",
    "tcp",
    "--dport",
    "3000",
    "-j",
    "REJECT",
  ];
  const clientOutageAt = Date.now();
  await run.ns("client", "iptables", "-I", ...blockRecorder);
  try {
    await docker(
      "exec",
      run.container("client"),
      "/usr/local/bin/enoki-edge",
      "trigger",
      "builtin:network",
      "--config",
      "/etc/enoki/edge.toml",
    );
    await until(
      "primary client buffers a sample after an upload failure",
      () => lab.edgeStatus("client"),
      (status) =>
        status.upload.failures > clientFailures && status.buffer.count > 0,
    );
  } finally {
    await run.ns("client", "iptables", "-D", ...blockRecorder);
  }
  await until(
    "authenticated standalone recovery from the primary client",
    lab.recorded,
    (batches) =>
      batches.some(({ observerId, body }) => {
        if (
          observerId !== "client" ||
          !("envelopes" in body) ||
          body.envelopes.length !== 0
        )
          return false;
        const recovery = body.disconnectionRecord;
        const reason = recovery?.frozenSnapshot.reason;
        return (
          recovery !== undefined &&
          recovery.startedAt >= clientOutageAt &&
          typeof reason === "string" &&
          /^upload_(unreachable|timeout)$/u.test(reason)
        );
      }),
  );
}

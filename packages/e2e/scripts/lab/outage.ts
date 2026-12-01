import assert from "node:assert/strict";

import { docker, until } from "./command.ts";
import { packedCli } from "./production.ts";
import type { LabRun } from "./run.ts";
import type { Recovery, createScenario } from "./scenario.ts";

export async function verifyOutage(
  run: LabRun,
  lab: Awaited<ReturnType<typeof createScenario>>,
  nodeId: string,
) {
  const node = async () =>
    JSON.parse(
      await packedCli(lab.center.url, lab.adminToken, [
        "node",
        nodeId,
        "--output=structured",
      ]),
    ).data.nodes[0] as { disconnectionRecords: Recovery[] };
  const carrier = (up: boolean) =>
    run.ns("switch", "ip", "link", "set", "split-lan0", up ? "up" : "down");
  await until("live carrier measurement", lab.accepted, (entries) =>
    entries.some(
      (e) =>
        e.observerId === "split" &&
        e.output.metrics?.some(
          (m) => m.key === "lan.stable_carrier" && m.value === 1,
        ),
    ),
  );
  const start = Date.now();
  await carrier(false);
  assert.match(
    await run.ns("split", "ip", "link", "show", "lan0"),
    /NO-CARRIER/u,
  );
  // A sample taken while nsenter was starting could still reach the center.
  const unplugged = Date.now();
  // Another active observer supplies a center-visible time watermark while
  // the disconnected node continues sampling independently.
  const online = await until(
    "other gateway uploads during the unplugged interval",
    lab.accepted,
    (entries) =>
      entries.some(
        (e) => e.observerId === "router" && e.observedAt > unplugged + 5500,
      ),
  );
  assert.ok(
    !online.some((e) => e.observerId === "split" && e.observedAt > unplugged),
  );
  const restored = Date.now();
  await carrier(true);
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
  assert.equal(record.frozenSnapshot.reason, "network_change");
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
  assert.ok(
    batches.some(
      (batch) =>
        "envelopes" in batch &&
        batch.disconnectionRecord?.startedAt === record.startedAt &&
        batch.disconnectionRecord.recoveredAt === record.recoveredAt,
    ),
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
    offline.length >= 2,
    "Expected repeated carrier observations during disconnection",
  );
  assert.ok(
    offline.some((e) =>
      buffered
        .slice(0, buffered.indexOf(e))
        .some((earlier) => earlier.observedAt > e.observedAt),
    ),
    "A faster built-in measurement should precede a slow, earlier observation on replay",
  );
  const response = await fetch(
    `${lab.center.url}/api/nodes/${nodeId}/metrics/lan.stable_carrier?from=${start}&at=${restored}`,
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
  for (const e of offline)
    assert.ok(
      points.some((p) => p.observedAt === e.observedAt && p.value === 0),
    );
  const lostRoute = Date.now();
  await run.ns("split", "ip", "route", "del", "default", "via", "192.168.2.2");
  assert.equal(await run.ns("split", "ip", "route", "show", "default"), "");
  await run.ns("split", "ip", "route", "add", "default", "via", "192.168.2.2");
  await until(
    "default route loss frozen in a separate recovery record",
    node,
    (n) =>
      n.disconnectionRecords?.some(
        (r) =>
          r.startedAt >= lostRoute &&
          r.frozenSnapshot.networkEvent?.kind === "defaultRoute" &&
          r.frozenSnapshot.networkEvent.action === "removed" &&
          r.frozenSnapshot.networkEvent.nextHops?.some(
            (h) => h.gateway === "192.168.2.2",
          ),
      ),
  );
  // This client has no script in flight. Lose and restore its route between
  // periodic collections, then request exactly one measurement. On the first
  // acknowledgement the buffer is empty, leaving recovery as its own request.
  const nextSample = Date.now();
  await until(
    "client completed its periodic network sample",
    lab.accepted,
    (entries) =>
      entries.some(
        (e) =>
          e.observerId === "client" &&
          e.collectorId === "builtin:network" &&
          e.observedAt >= nextSample,
      ),
  );
  const lostClientRoute = Date.now();
  await run.ns("client", "ip", "route", "del", "default", "via", "192.168.2.1");
  await run.ns("client", "ip", "route", "add", "default", "via", "192.168.2.1");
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
    "authenticated standalone recovery from the primary client",
    lab.recorded,
    (batches) =>
      batches.some(
        ({ observerId, body }) =>
          observerId === "client" &&
          "envelopes" in body &&
          body.envelopes.length === 0 &&
          body.disconnectionRecord &&
          body.disconnectionRecord.startedAt >= lostClientRoute,
      ),
  );
}

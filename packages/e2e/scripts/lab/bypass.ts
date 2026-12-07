import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { activeAlertsResponseSchema, workspacePullSchema } from "@enoki/core";
import { loadScenarioContent } from "@enoki/test-scenarios";

import { docker, until } from "./command.ts";
import { bridge, connect } from "./network.ts";
import { verifyOutage } from "./outage.ts";
import { packedCli } from "./production.ts";
import type { LabRun } from "./run.ts";
import { createScenario } from "./scenario.ts";

const hosts = [
  ["router", "Primary router", 1],
  ["bypass", "Bypass router", 2],
  ["client", "Primary client", 10],
  ["split", "Bypass client", 20],
] as const;
const vip = "192.168.2.254";

export async function bypassGateway(run: LabRun) {
  const lab = await createScenario(run);
  await bridge(run, "lan");
  await run.ns("switch", "ip", "addr", "add", "192.168.2.253/24", "dev", "lan");
  const boot = fileURLToPath(
    new URL("../../lab/openwrt-disk.sh", import.meta.url),
  );
  for (const [role, , octet] of hosts) {
    if (role === "router")
      await lab.startNode(
        role,
        "openwrt",
        [
          "--privileged",
          "--mount",
          `type=bind,src=${boot},dst=/disk.sh,readonly`,
        ],
        ["/bin/sh", "/disk.sh"],
      );
    else await lab.startNode(role, role === "bypass" ? "openwrt" : "systemd");
    await connect(
      run,
      role,
      "lan",
      "lan0",
      `192.168.2.${octet}/24`,
      `02:00:00:02:00:${String(octet).padStart(2, "0")}`,
    );
    const next = role === "router" ? 253 : role === "split" ? 2 : 1;
    await run.ns(
      role,
      "ip",
      "route",
      "add",
      "default",
      "via",
      `192.168.2.${next}`,
    );
    if (role === "router" || role === "bypass") {
      await run.ns(role, "sysctl", "-w", "net.ipv4.ip_forward=1");
      await run.ns(
        role,
        "sysctl",
        "-w",
        "net.ipv4.conf.all.send_redirects=0",
        "net.ipv4.conf.lan0.send_redirects=0",
      );
    }
  }
  await run.ns("router", "ip", "addr", "add", vip + "/24", "dev", "lan0");
  for (const [role, title] of hosts) {
    await run.ns(
      role,
      "curl",
      "--noproxy",
      "*",
      "-s",
      "--max-time",
      "5",
      "http://10.77.0.3:3000/",
    );
    const collectors = [];
    if (role === "split" || role === "client")
      collectors.push({ id: "default-route", allowExec: ["/usr/bin/cat"] });
    if (role === "split")
      collectors.push(
        {
          id: "carrier",
          allowExec: ["/usr/bin/cat", "/usr/bin/sleep"],
          intervalMs: 2000,
        },
        { id: "upstream" },
      );
    await lab.install(role, {
      title,
      intervalMs: role === "split" ? 1000 : 4000,
      collectors,
    });
  }
  const surface = await until(
    "both clients attributed to their gateways on one LAN",
    lab.topology,
    ({ nodes, links }) => {
      const members = hosts.map(([, title]) =>
        nodes.find((n) => n.title === title),
      );
      const [primary, secondary, client, split] = members;
      return (
        !!primary &&
        !!secondary &&
        !!client &&
        !!split &&
        primary.lanScopes.some((scope) =>
          members.every((n) => n?.lanScopes.includes(scope)),
        ) &&
        [
          [client, primary],
          [split, secondary],
        ].every(([source, target]) =>
          links.some(
            (l) =>
              l.sourceId === source?.nodeId &&
              l.targetId === target?.nodeId &&
              l.kind === "gateway",
          ),
        )
      );
    },
  );
  const [primary, secondary] = hosts.map(
    ([, title]) => surface.nodes.find((n) => n.title === title)!.nodeId,
  );
  assert.ok(primary && secondary && primary !== secondary);
  const ownership = async (owners: string[], conflict: boolean) => {
    await until(
      "VIP holders and address conflict",
      lab.topology,
      ({ nodes }) => {
        const holders = nodes.filter((n) =>
          n.addresses.some(
            (a) => a.address === vip && a.claimAuthority === "self",
          ),
        );
        const conflicts = nodes.filter((n) =>
          n.topologyConflicts.some(
            (c) => c.kind === "address" && c.address === vip,
          ),
        );
        return (
          holders.length === owners.length &&
          owners.every((id) => holders.some((n) => n.nodeId === id)) &&
          (conflict
            ? conflicts.length === 2 &&
              conflicts.every(
                (n) =>
                  n.nodeIndicator === "critical" &&
                  n.topologyConflicts.some(
                    (c) =>
                      c.kind === "address" &&
                      c.address === vip &&
                      owners.every((id) => c.nodeIds.includes(id)),
                  ),
              )
            : conflicts.length === 0)
        );
      },
    );
  };
  await ownership([primary], false);
  await until(
    "both next hops, carrier, and upstream TCP samples",
    lab.accepted,
    (entries) =>
      ["client", "split"].every((role) =>
        entries.some(
          (e) =>
            e.observerId === role &&
            typeof e.output.attributes?.["lan.default_gateway"] === "string",
        ),
      ) &&
      ["lan.upstream_connected", "lan.stable_carrier"].every((key) =>
        entries.some(
          (e) =>
            e.observerId === "split" &&
            e.output.metrics?.some((m) => m.key === key && m.value === 1),
        ),
      ),
  );
  await lab.checkpoint("initial");
  await loadScenarioContent(
    { url: lab.center.url, adminToken: lab.adminToken },
    "bypass-gateway",
  );
  await until("VIP probe follows the primary router", lab.topology, (graph) =>
    graph.probeLinks.some(
      (l) =>
        l.probeId === "gateway-vip" &&
        l.targetId === primary &&
        l.status === "evaluated" &&
        l.verdict.state === "up",
    ),
  );
  await run.ns("router", "ip", "addr", "del", vip + "/24", "dev", "lan0");
  await run.ns("bypass", "ip", "addr", "add", vip + "/24", "dev", "lan0");
  await ownership([secondary], false);
  await until("VIP probe follows the standby router", lab.topology, (graph) =>
    graph.probeLinks.some(
      (l) =>
        l.probeId === "gateway-vip" &&
        l.targetId === secondary &&
        l.status === "evaluated" &&
        l.verdict.state === "down",
    ),
  );
  await until(
    "gateway-vip critical alert opens on failover",
    async () =>
      activeAlertsResponseSchema.parse(
        await (
          await fetch(`${lab.center.url}/api/alerts`, {
            headers: { authorization: `Bearer ${lab.adminToken}` },
          })
        ).json(),
      ),
    ({ alerts }) =>
      alerts.some(
        (a) => a.alertId === "gateway-vip" && a.severity === "critical",
      ),
  );
  await lab.checkpoint("handoff");
  await run.ns("router", "ip", "addr", "add", vip + "/24", "dev", "lan0");
  await ownership([primary, secondary], true);
  await until(
    "builtin topology-conflict alerts open on both routers",
    async () =>
      activeAlertsResponseSchema.parse(
        await (
          await fetch(`${lab.center.url}/api/alerts`, {
            headers: { authorization: `Bearer ${lab.adminToken}` },
          })
        ).json(),
      ),
    ({ alerts }) =>
      [primary, secondary].every((id) =>
        alerts.some(
          (a) =>
            a.alertId === "builtin:topology-conflict" &&
            a.severity === "critical" &&
            a.subjectNodeId === id,
        ),
      ),
  );
  await lab.checkpoint("conflict");
  await run.ns("router", "ip", "addr", "del", vip + "/24", "dev", "lan0");
  await ownership([secondary], false);
  await lab.checkpoint("repaired");
  const pid = await docker(
    "inspect",
    "-f",
    "{{.State.Pid}}",
    run.container("router"),
  );
  const disk = await run.ns(
    "router",
    "stat",
    "-f",
    "-c",
    "%T %S %b %f %a",
    `/proc/${pid}/root`,
  );
  const [kind, ...numbers] = disk.split(" ");
  assert.match(kind!, /ext[234]/);
  const [block, total, free, available] = numbers.map(Number) as [
    number,
    number,
    number,
    number,
  ];
  assert.ok(
    available > 0 && free > available && total * block <= 192 * 1024 * 1024,
  );
  await until(
    "OpenWrt reports nonprivileged disk availability",
    lab.accepted,
    (entries) =>
      entries.some((e) => {
        if (e.observerId !== "router" || e.collectorId !== "builtin:system")
          return false;
        const metrics = new Map(e.output.metrics?.map((m) => [m.key, m.value]));
        return (
          metrics.get("sys.disk_total_bytes") === total * block &&
          metrics.get("sys.disk_avail_bytes") === available * block
        );
      }),
  );
  const splitId = surface.nodes.find(
    (n) => n.title === "Bypass client",
  )!.nodeId;
  await packedCli(lab.center.url, lab.adminToken, [
    "sink",
    "set",
    "ops-hook",
    "--kind",
    "webhook",
    "--url",
    "http://10.77.0.3:8088/hook",
  ]);
  const pulled = workspacePullSchema.parse(
    await (
      await fetch(`${lab.center.url}/api/workspace/pull`, {
        headers: { authorization: `Bearer ${lab.adminToken}` },
      })
    ).json(),
  );
  const pushPolicyRes = await fetch(`${lab.center.url}/api/workspace/push`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${lab.adminToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      state: pulled.state,
      files: {
        ...pulled.files,
        "notifications.ts": `import type { NotificationPolicyDefinition } from "@enoki/sdk";
export default {
  route(ctx) {
    if (ctx.event.alertId === "carrier-link") return { sinks: ["ops-hook"] };
    return ctx.suppress("ignore-other");
  }
} satisfies NotificationPolicyDefinition;`,
      },
    }),
  });
  assert.equal(pushPolicyRes.status, 200, "push bypass notifications policy");
  await verifyOutage(run, lab, splitId);
  return {
    center: lab.center,
    adminToken: lab.adminToken,
    acceptedBatches: lab.acceptedBatches,
    ingestEncodings: lab.ingestEncodings,
    webhookRequests: lab.webhookRequests,
    edgeStatus: lab.edgeStatus,
    briefSurface: lab.briefSurface,
    topology: lab.topology,
    capture: () => lab.archive("recovered"),
    roles: hosts.map(([role]) => role),
    splitId,
    primaryId: primary,
    secondaryId: secondary,
  };
}

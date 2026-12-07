import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

import {
  activeAlertsResponseSchema,
  lensResultResponseSchema,
  metricWindowSchema,
  notificationWebhookPayloadSchema,
  timelineSurfaceSchema,
} from "@enoki/core";
import { reviseHybridStandard } from "@enoki/test-scenarios";

import { docker, until } from "./command.ts";
import { connectCloudProxy } from "./hybrid-network.ts";
import { phase } from "./lifecycle.ts";
import type { LabRun } from "./run.ts";
import type { createScenario } from "./scenario.ts";

type Lab = Awaited<ReturnType<typeof createScenario>>;

function trigger(run: LabRun, role: string, collector: string) {
  const dir = role === "nas" ? "/boot/enoki" : "/etc/enoki";
  return docker(
    "exec",
    run.container(role),
    "/usr/local/bin/enoki-edge",
    "trigger",
    collector,
    "--config",
    dir + "/edge.toml",
  );
}

async function readApi(lab: Lab, path: string) {
  const response = await fetch(lab.center.url + "/api/" + path, {
    headers: { authorization: "Bearer " + lab.adminToken },
  });
  assert.equal(response.status, 200, path);
  return response.json() as Promise<unknown>;
}

async function exerciseCounter(run: LabRun, lab: Lab, backupId: string) {
  const role = "proxy-2";
  // Send traffic in both directions over the interface that disappears on reboot.
  const burst = async () => {
    for (const [src, dst] of [
      ["switch", "10.12.0.11"],
      [role, "10.12.0.1"],
    ] as const)
      await run.ns(
        src,
        "python3",
        "-c",
        "import socket,sys; s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM); [s.sendto(b'x'*1024,(sys.argv[1],9090)) for i in range(800)]",
        dst,
      );
    await trigger(run, role, "builtin:network");
  };
  const key = (dir: string) => "net.lan0." + dir + "_bytes";
  const counters = async (after: number) => {
    const entries = await lab.accepted();
    return entries
      .filter((e) => e.observerId === role && e.observedAt >= after)
      .flatMap((e) => {
        const rx = e.output.metrics?.find((m) => m.key === key("rx"));
        const tx = e.output.metrics?.find((m) => m.key === key("tx"));
        return rx && tx
          ? [{ rx: rx.value, tx: tx.value, at: e.observedAt }]
          : [];
      });
  };
  const before = Date.now();
  await burst();
  const high = (
    await until(
      "bidirectional counter increase",
      () => counters(before),
      (points) => points.some((p) => p.rx > 700000 && p.tx > 700000),
    )
  ).at(-1)!;
  const name = run.container(role);
  await docker(
    "exec",
    name,
    "sed",
    "-i",
    '/^"billing.reset_day" = 7$/s/7$/8/',
    "/etc/enoki/edge.toml",
  );
  // The lab attaches the veth from outside the guest. Start the service when that routed link exists.
  await docker(
    "exec",
    name,
    "sh",
    "-ec",
    `mkdir -p /etc/systemd/system/enoki-edge.service.d
cat >/etc/systemd/system/enoki-edge.service.d/network.conf <<'UNIT'
[Service]
ExecStartPre=/bin/sh -c 'until curl -sf --max-time 1 http://10.77.0.4:8080/egress; do sleep 0.2; done'
UNIT`,
  );
  // The provider can restore IPv4 service before it forwards IPv6. Hold each
  // real state until the router reports both address families from one sample.
  const probe = async (v4: boolean, v6: boolean, verdict: string) => {
    const since = Date.now();
    await trigger(run, "router", "home-probes");
    await until(
      "router sees backup proxy reachability " + [v4, v6],
      lab.accepted,
      (samples) =>
        samples.some((e) => {
          const a = e.output.attributes;
          return (
            e.observedAt >= since &&
            e.observerId === "router" &&
            e.collectorId === "home-probes" &&
            a?.["probe.switch_http_status"] === 200 &&
            a["probe.proxy-1.v4.region"] === "CN" &&
            a["probe.proxy-1.v6.region"] === "CN" &&
            a["probe.proxy-2.v4.reachable"] === v4 &&
            a["probe.proxy-2.v6.reachable"] === v6 &&
            a["probe.proxy-2.v4.region"] === (v4 ? "SG" : null) &&
            a["probe.proxy-2.v6.region"] === (v6 ? "SG" : null)
          );
        }),
    );
    await until(
      "backup proxy probe reports " + verdict,
      lab.topology,
      (graph) =>
        graph.probeLinks.some(
          (l) =>
            l.probeId === "proxy-2-region" &&
            l.status === "evaluated" &&
            l.verdict.state === verdict,
        ),
    );
  };
  await docker("stop", name);
  await probe(false, false, "down");
  const backupIPv6Path = [
    "FORWARD",
    "-s",
    "2001:db8:12::11",
    "-d",
    "2001:db8:77::4",
    "-j",
    "REJECT",
  ];
  await run.ns("switch", "ip6tables", "-I", ...backupIPv6Path);
  await docker("start", name);
  await connectCloudProxy(run, role);
  const low = (
    await until(
      "fresh kernel counters after reboot",
      () => counters(high.at + 1),
      (points) => points.some((p) => p.rx < high.rx && p.tx < high.tx),
    )
  ).at(-1)!;
  await until(
    "restored proxy unit",
    () => docker("exec", name, "systemctl", "is-active", "lab-proxy"),
    (s) => s === "active",
  );
  await probe(true, false, "down");
  await until(
    "proxy-2-region warning alert during IPv6-only gap",
    async () =>
      activeAlertsResponseSchema.parse(await readApi(lab, "alerts")).alerts,
    (alerts) =>
      alerts.some(
        (a) =>
          a.alertId === "proxy-2-region" &&
          a.severity === "warning" &&
          a.reading?.value === "SG/不可达",
      ),
  );
  await run.ns("switch", "ip6tables", "-D", ...backupIPv6Path);
  await probe(true, true, "up");
  await burst();
  const later = (
    await until(
      "restored traffic on the new interface",
      () => counters(low.at + 1),
      (points) =>
        points.some((p) => p.rx > low.rx + 700000 && p.tx > low.tx + 700000),
    )
  ).at(-1)!;
  await until(
    "restarted agent confirms billing reset day",
    lab.accepted,
    (entries) =>
      entries.some(
        (e) =>
          e.observerId === role &&
          e.output.attributes?.["billing.reset_day"] === 8,
      ),
  );
  const at = later.at;
  let total = 0;
  for (const direction of ["rx", "tx"]) {
    const window = metricWindowSchema.parse(
      await readApi(
        lab,
        `nodes/${backupId}/metrics/${key(direction)}?window=billing&at=${at}`,
      ),
    );
    const points = window.segments.flatMap((s) =>
      s.granularity === "raw" ? s.points : [],
    );
    assert(
      points.some((p, i) => i > 0 && p.value < points[i - 1]!.value),
      "Counter must reset across the reboot",
    );
    const expected = points
      .slice(1)
      .reduce(
        (sum, p, i) =>
          sum +
          (p.value < points[i]!.value ? p.value : p.value - points[i]!.value),
        0,
      );
    assert.equal(window.delta, expected);
    total += expected;
  }
  const historical = lensResultResponseSchema.parse(
    await readApi(
      lab,
      `lenses/billing-traffic/result?at=${at}&node=${encodeURIComponent(backupId)}`,
    ),
  );
  assert.equal(historical.item.status, "available");
  if (
    historical.item.status === "available" &&
    historical.item.block.kind === "meter"
  ) {
    assert.equal(historical.item.block.current, total);
  } else {
    throw new Error("Expected billing-traffic meter lens for proxy-2");
  }
}

export async function exerciseHybridHome(
  run: LabRun,
  lab: Lab,
  ids: {
    ip: string;
    anchor: string;
    laptopId: string;
    nasId: string;
    routerId: string;
    backupId: string;
  },
) {
  await phase(run, "Moving the DNS VIP to the backup resolver");
  await run.ns("dns", "ip", "addr", "del", "192.168.10.53/24", "dev", "lan0");
  await run.ns(
    "router",
    "ip",
    "addr",
    "add",
    "192.168.10.53/24",
    "dev",
    "lan0",
  );
  for (const role of ["dns", "router"])
    await trigger(run, role, "builtin:network");
  await until("backup DNS owner downscales the VIP probe", lab.topology, (s) =>
    s.probeLinks.some(
      (l) =>
        l.targetId === ids.routerId &&
        l.probeId === "dns-vip" &&
        l.status === "evaluated" &&
        l.verdict.state === "down",
    ),
  );
  await until(
    "dns-vip critical notification delivered to SMTP and webhook",
    async () => ({
      smtp: await lab.smtpMessages(),
      webhooks: await lab.webhookRequests(),
    }),
    ({ smtp, webhooks }) =>
      smtp.some(
        (m) =>
          m.encrypted &&
          m.starttlsUpgraded &&
          /dns-vip|家庭 DNS/iu.test(m.body),
      ) &&
      webhooks.some(
        (r) =>
          notificationWebhookPayloadSchema.parse(JSON.parse(r.body)).alertId ===
          "dns-vip",
      ),
  );
  await lab.checkpoint("vip-failover");

  await phase(run, "Changing both observed proxy egress regions");
  await run.ns(
    "switch",
    "sh",
    "-ec",
    [
      "ip address add 192.0.2.99/32 dev lo",
      "ip address add 2001:db8:11::99/128 dev lo",
      "iptables -t nat -I POSTROUTING -s 10.12.0.10 -d 10.77.0.4 -j SNAT --to-source 192.0.2.99",
      "ip6tables -t nat -I POSTROUTING -s 2001:db8:12::10 -d 2001:db8:77::4 -j SNAT --to-source 2001:db8:11::99",
    ].join(" && "),
  );
  await trigger(run, "router", "home-probes");
  const transitions = async () =>
    timelineSurfaceSchema
      .parse(await readApi(lab, "timeline?limit=1000"))
      .events.filter(
        (e) =>
          e.kind === "transitionEvent" &&
          "alertId" in e &&
          e.alertId === "proxy-1-region",
      );
  await until("cross-cloud link reflects the CN egress", lab.topology, (s) =>
    s.probeLinks.some(
      (l) =>
        l.probeId === "proxy-1-region" &&
        l.status === "evaluated" &&
        l.verdict.state === "down",
    ),
  );
  await until("same-standard region change", transitions, (events) =>
    events.some(
      (e) =>
        e.kind === "transitionEvent" &&
        "alertId" in e &&
        e.cause === "realityChange" &&
        e.toState === "warning" &&
        e.reading?.value === "CN/CN",
    ),
  );
  await until(
    "proxy-1-region open notification delivered to SMTP and webhook",
    async () => ({
      smtp: await lab.smtpMessages(),
      webhooks: await lab.webhookRequests(),
    }),
    ({ smtp, webhooks }) =>
      smtp.some(
        (m) => /proxy-1-region/.test(m.body) && /Action: open/.test(m.body),
      ) &&
      webhooks.some((r) => {
        const parsed = notificationWebhookPayloadSchema.parse(
          JSON.parse(r.body),
        );
        return parsed.action === "open" && parsed.alertId === "proxy-1-region";
      }),
  );
  await lab.checkpoint("region-drift");

  await reviseHybridStandard({
    url: lab.center.url,
    adminToken: lab.adminToken,
  });
  await until(
    "new standard accepts the unchanged CN observation",
    transitions,
    (events) =>
      events.some(
        (e) =>
          e.kind === "transitionEvent" &&
          "alertId" in e &&
          e.cause === "standardChange" &&
          e.revisionId !== e.previousRevisionId &&
          e.toState === "ok",
      ),
  );
  const { smtp: threadMails, webhooks: allHooks } = await until(
    "proxy-1-region recovery email threads with open message",
    async () => ({
      smtp: await lab.smtpMessages(),
      webhooks: await lab.webhookRequests(),
    }),
    ({ smtp, webhooks }) =>
      smtp.some(
        (m) => /proxy-1-region/.test(m.body) && /Action: recover/.test(m.body),
      ) &&
      webhooks.some((r) => {
        const parsed = notificationWebhookPayloadSchema.parse(
          JSON.parse(r.body),
        );
        return (
          parsed.action === "recover" && parsed.alertId === "proxy-1-region"
        );
      }),
  );
  const proxyOpen = threadMails.find(
    (m) => /proxy-1-region/.test(m.body) && /Action: open/.test(m.body),
  );
  const proxyRecover = threadMails.find(
    (m) => /proxy-1-region/.test(m.body) && /Action: recover/.test(m.body),
  );
  assert.ok(proxyOpen && proxyRecover);
  assert.equal(proxyOpen.encrypted, true);
  assert.equal(proxyOpen.starttlsUpgraded, true);
  assert.equal(proxyRecover.encrypted, true);
  assert.equal(proxyRecover.starttlsUpgraded, true);
  assert.ok(proxyOpen.headers["message-id"]);
  assert.equal(
    proxyRecover.headers["in-reply-to"],
    proxyOpen.headers["message-id"],
  );
  assert.equal(
    proxyRecover.headers.references,
    proxyOpen.headers["message-id"],
  );
  for (const hook of allHooks) {
    assert.equal(hook.headers.authorization, "Bearer lab-webhook-token");
    assert.ok(hook.headers["idempotency-key"]);
    const expectedSig =
      "sha256=" +
      createHmac("sha256", "lab-webhook-secret")
        .update(hook.body, "utf8")
        .digest("hex");
    assert.equal(hook.headers["x-enoki-signature-256"], expectedSig);
  }
  const revised = Date.now();
  await trigger(run, "router", "home-probes");
  await until("unchanged region after revision", lab.accepted, (entries) =>
    entries.some(
      (e) =>
        e.observedAt >= revised &&
        e.output.attributes?.["probe.proxy-1.v6.region"] === "CN",
    ),
  );
  await lab.checkpoint("revised-standard");

  await phase(run, "Rebooting the NAT proxy and checking its billing window");
  await exerciseCounter(run, lab, ids.backupId);
  await lab.checkpoint("counter-reset");

  await phase(run, "Roaming off the direct WireGuard path");
  const roamingAt = Date.now();
  for (const tool of ["iptables", "ip6tables"]) {
    for (const chain of ["INPUT", "OUTPUT"])
      await run.ns(
        "laptop",
        tool,
        "-I",
        chain,
        "-p",
        "udp",
        chain === "INPUT" ? "--dport" : "--sport",
        "41641",
        "-j",
        "DROP",
      );
  }
  const derp = JSON.parse(
    await docker(
      "exec",
      run.container("nas"),
      "tailscale",
      "debug",
      "derp-map",
    ),
  );
  assert.deepEqual(Object.keys(derp.Regions), ["999"]);
  const ping = () =>
    docker(
      "exec",
      run.container("nas"),
      "tailscale",
      "ping",
      "--until-direct=false",
      "--c=1",
      "--timeout=2s",
      ids.ip,
    );
  await until(
    "NAS reaches the roaming laptop through the local DERP",
    ping,
    (s) => s.includes("via DERP(enoki)"),
    90000,
  );
  await until(
    "NAS reports the laptop via relay",
    async () => {
      await ping();
      await trigger(run, "nas", "builtin:tailscale");
      return lab.accepted();
    },
    (entries) =>
      entries.some(
        (e) =>
          e.observerId === "nas" &&
          e.observedAt >= roamingAt &&
          e.output.topology?.neighbors?.some(
            (n) =>
              n.anchors.includes(ids.anchor) &&
              n.attributes?.["overlay.tailnet.transport"] === "relay" &&
              !n.lanAddresses?.length,
          ),
      ),
    75000,
  );
  await lab.checkpoint("relayed");

  await phase(run, "Stopping the laptop until its self lease expires");
  await docker("stop", run.container("laptop"));
  await until(
    "NAS observes its laptop peer offline",
    lab.accepted,
    (entries) =>
      entries.some(
        (e) =>
          e.observerId === "nas" &&
          e.output.topology?.neighbors?.some(
            (n) =>
              n.anchors.includes(ids.anchor) &&
              n.attributes?.["overlay.tailnet.online"] === false,
          ),
      ),
    90000,
  );
  await until(
    "roaming laptop asleep while other nodes report",
    lab.topology,
    (s) =>
      s.nodes.some(
        (n) =>
          n.nodeId === ids.laptopId &&
          n.onlineState === "asleep" &&
          n.nodeIndicator === "asleep",
      ) &&
      s.nodes.some((n) => n.nodeId === ids.nasId && n.onlineState === "up"),
  );
  return lab.archive("asleep", ["laptop"]);
}

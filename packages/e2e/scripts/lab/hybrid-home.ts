import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { loadScenarioContent } from "@enoki/test-scenarios";

import { docker, until } from "./command.ts";
import { exerciseHybridHome } from "./hybrid-exercise.ts";
import { enrollHybridNode, startHybridServices } from "./hybrid-services.ts";
import { bridge, connect, guestLink } from "./network.ts";
import { startTailnet } from "./overlay.ts";
import type { LabRun } from "./run.ts";
import { createScenario } from "./scenario.ts";

const home = { router: "01", nas: "20", dns: "31", laptop: "50" } as const;

/** Attach a fresh proxy interface, including after a guest reboot resets its counters. */
export async function connectCloudProxy(
  run: LabRun,
  role: "proxy-1" | "proxy-2",
) {
  const host = role === "proxy-1" ? 10 : 11;
  await connect(
    run,
    role,
    "cloud",
    "lan0",
    `10.12.0.${host}/24`,
    `02:00:12:00:00:${host}`,
  );
  if (role === "proxy-1")
    await run.ns(role, "ip", "addr", "add", "203.0.113.10/24", "dev", "lan0");
  await run.ns(
    role,
    "ip",
    "addr",
    "add",
    `2001:db8:12::${host}/64`,
    "dev",
    "lan0",
  );
  await run.ns(role, "ip", "route", "add", "default", "via", "10.12.0.1");
  await run.ns(
    role,
    "ip",
    "-6",
    "route",
    "add",
    "default",
    "via",
    "fe80::1",
    "dev",
    "lan0",
  );
}

/** Wire the seven hosts before enrollment so discovery can record the unmanaged laptop. */
export async function createHybridHomeNetwork(run: LabRun) {
  const lab = await createScenario(run);
  const ip = (role: string, ...args: string[]) => run.ns(role, "ip", ...args);
  // Keep the service gateway MAC stable when the witness joins after Tailnet login.
  const serviceMac = await run.ns(
    "switch",
    "ip",
    "-json",
    "link",
    "show",
    "services",
  );
  await ip(
    "switch",
    "link",
    "set",
    "services",
    "address",
    JSON.parse(serviceMac)[0].address,
  );
  await bridge(run, "home");
  await bridge(run, "cloud");
  await bridge(run, "relay");
  await ip("switch", "link", "set", "cloud", "address", "02:00:12:00:00:01");
  await run.ns("switch", "sysctl", "-w", "net.ipv6.conf.all.forwarding=1");
  for (const [device, address] of [
    ["cloud", "10.12.0.1/24"],
    ["cloud", "203.0.113.1/24"],
    ["cloud", "2001:db8:12::1/64"],
    ["cloud", "fe80::1/64"],
    ["relay", "192.0.2.1/24"],
    ["relay", "2001:db8:11::1/64"],
    ["services", "fd77::1/64"],
  ] as const)
    await ip("switch", "addr", "add", address, "dev", device);
  const boot = fileURLToPath(
    new URL("../../lab/openwrt-disk.sh", import.meta.url),
  );
  await lab.startNode(
    "router",
    "openwrt",
    ["--privileged", "--mount", `type=bind,src=${boot},dst=/disk.sh,readonly`],
    ["/bin/sh", "/disk.sh"],
  );
  for (const role of [
    "nas",
    "dns",
    "laptop",
    "relay-cn",
    "proxy-1",
    "proxy-2",
  ] as const)
    await lab.startNode(role, role === "nas" ? "volatile-init" : "systemd");
  for (const [role, host] of Object.entries(home)) {
    const v4 = `192.168.10.${Number(host)}/24`;
    const mac = `02:00:00:10:00:${host}`;
    if (role === "dns")
      await guestLink(run, lab.images.systemd, mac, "nas", role, "lan0", v4);
    else await connect(run, role, "home", "lan0", v4, mac);
    await ip(role, "addr", "add", `fd10::${host}/64`, "dev", "lan0");
    if (role !== "router") {
      await ip(role, "route", "add", "default", "via", "192.168.10.1");
      await run.ns(role, "sysctl", "-w", "net.ipv6.conf.lan0.accept_ra=2");
    }
  }
  await connect(run, "router", "services", "wan0", "10.77.0.10/24");
  await ip("router", "addr", "add", "fd77::10/64", "dev", "wan0");
  await ip("router", "route", "add", "default", "via", "10.77.0.1");
  await ip("router", "-6", "route", "add", "default", "via", "fd77::1");
  await ip("switch", "route", "add", "192.168.10.0/24", "via", "10.77.0.10");
  for (const prefix of ["fd10::/64", "2001:db8:10::/64"])
    await ip("switch", "route", "add", prefix, "via", "fd77::10");
  await run.ns(
    "router",
    "sysctl",
    "-w",
    "net.ipv4.ip_forward=1",
    "net.ipv6.conf.all.forwarding=1",
  );
  await ip("router", "addr", "add", "2001:db8:10::1/64", "dev", "lan0");
  await ip("router", "tuntap", "add", "dev", "singtun0", "mode", "tun");
  await ip("router", "link", "set", "singtun0", "up");
  await ip("router", "addr", "add", "198.18.0.1/15", "dev", "singtun0");
  await ip("nas", "link", "add", "br-isolated", "type", "bridge");
  await ip("nas", "link", "set", "br-isolated", "up");
  await ip("nas", "addr", "add", "172.20.0.1/24", "dev", "br-isolated");
  await ip("dns", "addr", "add", "192.168.10.53/24", "dev", "lan0");
  const ra = fileURLToPath(
    new URL("../../lab/hybrid-home/advertise.py", import.meta.url),
  );
  await run.start(
    "ra",
    lab.images.systemd,
    [
      `--network=container:${run.container("router")}`,
      "--entrypoint=python3",
      "--mount",
      `type=bind,src=${ra},dst=/advertise.py,readonly`,
    ],
    ["/advertise.py"],
  );
  await connect(
    run,
    "relay-cn",
    "relay",
    "lan0",
    "192.0.2.10/24",
    "02:00:11:00:00:10",
  );
  await ip("relay-cn", "addr", "add", "2001:db8:11::10/64", "dev", "lan0");
  await ip("relay-cn", "route", "add", "default", "via", "192.0.2.1");
  await ip(
    "relay-cn",
    "-6",
    "route",
    "add",
    "default",
    "via",
    "2001:db8:11::1",
  );
  for (const role of ["proxy-1", "proxy-2"] as const)
    await connectCloudProxy(run, role);
  await startTailnet(run, "relay-cn", "192.0.2.10", [
    "nas",
    "laptop",
    "router",
    "relay-cn",
    "proxy-1",
  ]);
  return lab;
}

/** Start the healthy resident scenario. Only the capture journey changes real devices and rules. */
export async function hybridHome(run: LabRun) {
  const lab = await createHybridHomeNetwork(run);
  await startHybridServices(run, lab);
  const laptop = JSON.parse(
    await docker(
      "exec",
      run.container("laptop"),
      "tailscale",
      "status",
      "--json",
    ),
  ).Self;
  const ip = String(laptop.TailscaleIPs[0]);
  const anchor = "tailnet:" + String(laptop.ID);
  const ping = () =>
    docker(
      "exec",
      run.container("nas"),
      "tailscale",
      "ping",
      "--c=3",
      "--timeout=2s",
      ip,
    );
  await until("laptop is directly reachable on the home LAN", ping, (pong) =>
    pong.includes("41641"),
  );
  const roles = [
    "router",
    "nas",
    "dns",
    "relay-cn",
    "proxy-1",
    "proxy-2",
    "laptop",
  ] as const;
  for (const role of roles) {
    if (role === "laptop") break;
    await enrollHybridNode(lab, role);
  }
  await until(
    "NAS observes the laptop's direct endpoint and LAN MAC",
    async () => {
      await ping();
      return lab.accepted();
    },
    (entries) =>
      entries.filter(
        (e) =>
          e.observerId === "nas" &&
          e.output.topology?.neighbors?.some(
            (n) =>
              n.anchors.includes(anchor) &&
              n.attributes?.["overlay.tailnet.transport"] === "direct" &&
              n.lanAddresses?.some((a) => a.mac === "02:00:00:10:00:50"),
          ),
      ).length >= 2,
  );
  const before = await until("discovered laptop", lab.topology, ({ nodes }) =>
    nodes.some(
      (n) =>
        n.claimAuthority === "neighbor" &&
        n.addresses.some((a) => a.address === ip),
    ),
  );
  const laptopId = before.nodes.find((n) =>
    n.addresses.some((a) => a.address === ip),
  )!.nodeId;
  await lab.checkpoint("discovery");
  await enrollHybridNode(lab, "laptop");
  const base = await until(
    "seven managed nodes, hosted DNS and shared cloud gateway",
    lab.topology,
    ({ nodes, links }) => {
      const n = Object.fromEntries(nodes.map((n) => [n.title, n]));
      const gw = nodes.find((n) =>
        n.addresses.some((a) => a.address === "10.12.0.1"),
      );
      return (
        roles.every((role) => n[role]?.claimAuthority === "self") &&
        n.laptop?.nodeId === laptopId &&
        n.dns?.parentId === n.nas?.nodeId &&
        !!gw &&
        ["proxy-1", "proxy-2"].every((role) =>
          links.some(
            (l) =>
              l.kind === "gateway" &&
              l.sourceId === n[role]?.nodeId &&
              l.targetId === gw.nodeId,
          ),
        ) &&
        ["dns", "nas", "laptop"].every((role) =>
          n[role]?.addresses.some(
            (a) => a.scope === "global" && a.address.startsWith("2001:db8:10:"),
          ),
        ) &&
        !!n["proxy-2"]?.addresses.some(
          (a) => a.addressRole === "egress" && a.address === "198.51.100.11",
        )
      );
    },
  );
  const nodes = Object.fromEntries(base.nodes.map((n) => [n.title, n]));
  const nasId = nodes.nas!.nodeId;
  for (const [role, address] of [
    ["router", "198.18.0.1"],
    ["nas", "172.20.0.1"],
  ] as const)
    assert(
      nodes[role]!.addresses.some(
        (a) => a.address === address && a.scope === "host",
      ),
    );
  const homeScope = nodes.router!.addresses.find(
    (a) => a.address === "192.168.10.1",
  )!.scopeKey;
  for (const role of ["router", "nas", "dns", "laptop"]) {
    assert(
      nodes[role]!.addresses.some(
        (a) => a.address.startsWith("fd10:") && a.scopeKey === homeScope,
      ),
      role,
    );
    const slaac = nodes[role]!.addresses.filter((a) =>
      a.address.startsWith("2001:db8:10:"),
    );
    assert.equal(slaac.length, 1, role);
    assert.equal(slaac[0]!.scope, "global");
  }
  const backup = nodes["proxy-2"]!;
  assert(
    backup.addresses.some(
      (a) =>
        a.scope === "global" &&
        a.claimAuthority === "self" &&
        a.addressRole === "owned" &&
        a.address === "203.0.113.8",
    ),
  );
  assert(
    !backup.addresses.some(
      (a) =>
        a.address.startsWith("100.64.") ||
        a.address.startsWith("fd7a:115c:a1e0:"),
    ),
  );
  const keys = ["router", "nas", "relay-cn", "proxy-1", "laptop"];
  const members = await Promise.all(
    keys.map(
      async (role) =>
        [
          role,
          "tailnet:" +
            JSON.parse(
              await docker(
                "exec",
                run.container(role),
                "tailscale",
                "status",
                "--json",
              ),
            ).Self.ID,
        ] as const,
    ),
  );
  await until("five real overlay identities", lab.accepted, (envelopes) =>
    members.every(([role, id]) =>
      envelopes.some(
        (e) =>
          e.observerId === role && e.output.topology?.anchors?.includes(id),
      ),
    ),
  );
  const expiry = Date.parse(
    (
      await docker(
        "exec",
        run.container("relay-cn"),
        "openssl",
        "x509",
        "-in",
        "/tmp/probe.crt",
        "-noout",
        "-enddate",
      )
    ).split("=")[1]!,
  );
  await until(
    "dual-stack proxy, black-box and TLS observations",
    lab.accepted,
    (entries) =>
      entries.some(
        (e) =>
          Date.parse(String(e.output.attributes?.["probe.tls_expiry"])) ===
          expiry,
      ) &&
      entries.some((e) => {
        const a = e.output.attributes;
        return (
          a?.["probe.dns"] === "192.168.10.2" &&
          a["probe.switch_http_status"] === 200 &&
          ["v4", "v6"].every(
            (f) =>
              a[`probe.proxy-1.${f}.region`] === "JP" &&
              a[`probe.proxy-2.${f}.region`] === "SG",
          )
        );
      }),
  );
  const context = { url: lab.center.url, adminToken: lab.adminToken };
  await loadScenarioContent(context, "hybrid-home");
  const ready = await until(
    "healthy switch, DNS VIP, cloud and billing checks",
    lab.topology,
    ({ nodes: views, checkLinks }) =>
      ["dns-vip", "proxy-1-region", "proxy-2-region", "switch-http"].every(
        (id) =>
          checkLinks.some((l) => l.checkId === id && l.verdict.state === "up"),
      ) &&
      ["monthly-traffic", "relay-certificate"].every((id) =>
        views.some((n) =>
          n.checks.some(
            (c) => c.checkId === id && c.verdict.state !== "unknown",
          ),
        ),
      ),
  );
  const switchId = ready.checkLinks.find(
    (l) => l.checkId === "switch-http",
  )!.targetId;
  const sw = ready.nodes.find((n) => n.nodeId === switchId)!;
  assert.equal(sw.onlineState, "unmanaged");
  assert.equal(sw.nodeIndicator, "healthy");
  assert.equal(
    ready.checkLinks.find((l) => l.checkId === "dns-vip")!.targetId,
    nodes.dns!.nodeId,
  );
  await lab.checkpoint("baseline");
  return {
    ...lab,
    roles,
    laptopId,
    nasId,
    capture: () =>
      exerciseHybridHome(run, lab, {
        ip,
        anchor,
        laptopId,
        nasId,
        routerId: nodes.router!.nodeId,
        backupId: backup.nodeId,
      }),
  };
}

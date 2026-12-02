import { fileURLToPath } from "node:url";

import { until } from "./command.ts";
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
  await run.ns(role, "ip", "route", "add", "default", "via", "10.12.0.1");
}

/** Restore the overseas IPv6 path after its interface is attached. */
export async function connectCloudIPv6(
  run: LabRun,
  role: "proxy-1" | "proxy-2",
) {
  const host = role === "proxy-1" ? 10 : 11;
  await run.ns(
    role,
    "ip",
    "addr",
    "add",
    `2001:db8:12::${host}/64`,
    "dev",
    "lan0",
  );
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
  // Router advertisements need a usable link-local source after IPv6 duplicate address detection.
  await until(
    "router LAN link-local source",
    () =>
      ip(
        "router",
        "-6",
        "addr",
        "show",
        "dev",
        "lan0",
        "scope",
        "link",
        "-tentative",
      ),
    (output) => output.includes("inet6 fe80:"),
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
  for (const role of ["proxy-1", "proxy-2"] as const) {
    await connectCloudProxy(run, role);
    await connectCloudIPv6(run, role);
  }
  await startTailnet(run, "relay-cn", "192.0.2.10", [
    "nas",
    "laptop",
    "router",
    "relay-cn",
    "proxy-1",
  ]);
  return lab;
}

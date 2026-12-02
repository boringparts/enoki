import assert from "node:assert/strict";

import { docker, until } from "./command.ts";
import { bridge, connect, guestLink } from "./network.ts";
import type { LabRun } from "./run.ts";
import { createScenario } from "./scenario.ts";

export async function allInOne(run: LabRun) {
  const lab = await createScenario(run);
  const roles = ["hypervisor", "router", "nas"];
  await bridge(run, "lan");
  await lab.startNode("hypervisor", "systemd");
  await lab.startNode("router", "openwrt");
  await lab.startNode("nas", "volatile-init");
  await connect(run, "hypervisor", "lan", "uplink", undefined);
  await connect(run, "hypervisor", "lan", "guest-uplink", undefined);
  const host = (...args: string[]) => run.ns("hypervisor", ...args);
  const internal = "br-0123456789ab";
  for (const [name, addr] of [
    ["br-lan", "10.8.10.2/24"],
    [internal, "172.18.0.1/24"],
  ] as const) {
    await host("ip", "link", "add", name, "type", "bridge");
    await host("ip", "link", "set", name, "alias", run.name, "up");
    await host("ip", "addr", "add", addr, "dev", name);
  }
  await host("ip", "link", "set", "uplink", "master", "br-lan");
  const routerMac = "02:00:00:08:00:01";
  const nasMac = "02:00:00:08:00:03";
  const privateMac = "02:00:00:18:00:02";
  const guestPort = await connect(
    run,
    "router",
    "br-lan",
    "lan0",
    "10.8.10.1/24",
    routerMac,
    "hypervisor",
  );
  const hiddenPort = await connect(
    run,
    "router",
    internal,
    "private0",
    "172.18.0.2/24",
    privateMac,
    "hypervisor",
  );
  await connect(run, "router", "services", "wan0", "10.77.0.4/24");
  await guestLink(
    run,
    lab.images.systemd,
    nasMac,
    "hypervisor",
    "nas",
    "guest-uplink",
    "10.8.10.3/24",
  );
  await run.ns("router", "sysctl", "-w", "net.ipv4.ip_forward=1");
  await run.ns(
    "switch",
    "ip",
    "route",
    "add",
    "10.8.10.0/24",
    "via",
    "10.77.0.4",
  );
  for (const role of ["hypervisor", "nas"]) {
    await run.ns(role, "ip", "route", "add", "default", "via", "10.8.10.1");
    await run.ns(
      role,
      "curl",
      "--noproxy",
      "*",
      "--max-time",
      "5",
      "-s",
      "http://10.77.0.3:3000/",
    );
  }
  await docker(
    "exec",
    run.container("router"),
    "ping",
    "-c",
    "1",
    "-W",
    "1",
    "172.18.0.1",
  );
  assert.match(
    await host("bridge", "fdb", "show", "dev", guestPort),
    new RegExp(routerMac),
  );
  assert.match(
    await host("bridge", "fdb", "show", "dev", hiddenPort),
    new RegExp(privateMac),
  );
  for (const [role, title] of [
    ["hypervisor", "Virtualization host"],
    ["router", "Virtual router"],
    ["nas", "Virtual NAS"],
  ] as const)
    await lab.install(role, { title, intervalMs: 4000 });
  await until(
    "LAN bridge FDB and macvtap guest MACs; container FDB excluded",
    lab.accepted,
    (envelopes) =>
      envelopes.some((e) => {
        if (
          e.observerId !== "hypervisor" ||
          e.collectorId !== "builtin:network"
        )
          return false;
        const guests = e.output.topology?.hostedGuestMacs ?? [];
        return (
          guests.some(
            (g) => g.interface === guestPort && g.mac === routerMac,
          ) &&
          guests.some((g) => g.interface === "macvtap0" && g.mac === nasMac) &&
          guests.every(
            (g) => g.interface !== hiddenPort && g.mac !== privateMac,
          )
        );
      }),
  );
  await until(
    "both managed guests belong to the hypervisor",
    lab.topology,
    ({ nodes }) => {
      const hypervisor = nodes.find((n) => n.title === "Virtualization host");
      return (
        !!hypervisor &&
        hypervisor.addresses.some(
          (a) => a.address === "172.18.0.1" && a.scope === "host",
        ) &&
        ["Virtual router", "Virtual NAS"].every(
          (title) =>
            nodes.find((n) => n.title === title)?.parentId ===
            hypervisor.nodeId,
        )
      );
    },
  );
  await lab.checkpoint("guests");
  return {
    capture: () => lab.archive("sampled"),
    center: lab.center,
    adminToken: lab.adminToken,
    acceptedBatches: lab.acceptedBatches,
    roles,
  };
}

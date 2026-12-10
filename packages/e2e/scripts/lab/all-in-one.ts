import assert from "node:assert/strict";

import { timelineSurfaceSchema } from "@enoki/core";
import { loadScenarioContent } from "@enoki/test-scenarios";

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
  const internal = "br-isolated";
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
  // An unmanaged endpoint produces real FDB traffic without enrolling a second node in the island.
  const hiddenPort = await connect(
    run,
    "switch",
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
  await run.ns(
    "switch",
    "python3",
    "-c",
    'import socket; socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b"hello", ("172.18.0.1", 9))',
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
    await lab.install(role, {
      title,
      intervalMs: 4000,
      collectors: [
        {
          id: "container-memory",
          readRoots: ["/sys/fs/cgroup/memory.current"],
        },
        ...(role === "hypervisor"
          ? [{ id: "upstream", intervalMs: 6000 }]
          : []),
      ],
    });
  await until(
    "memory samples from all three private cgroups",
    lab.accepted,
    (entries) =>
      roles.every((role) =>
        entries.some(
          (entry) =>
            entry.observerId === role &&
            entry.collectorId === "container-memory" &&
            entry.output.metrics?.some(
              (metric) =>
                metric.key === "lab.memory_used_bytes" && metric.value > 0,
            ),
        ),
      ),
  );
  await until(
    "kernel FDB on both bridges and the macvtap guest MAC",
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
          guests.some((g) => g.interface === hiddenPort && g.mac === privateMac)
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
  await until("host can reach the upstream service", lab.accepted, (entries) =>
    entries.some(
      (e) =>
        e.observerId === "hypervisor" &&
        e.output.metrics?.some(
          (m) => m.key === "lan.upstream_connected" && m.value === 1,
        ),
    ),
  );
  await lab.checkpoint("guests");
  await loadScenarioContent(
    { url: lab.center.url, adminToken: lab.adminToken },
    "all-in-one",
  );
  return {
    capture: async () => {
      const { nodes } = await lab.topology();
      const hypervisor = nodes.find((n) => n.title === "Virtualization host")!;
      const baseline = await lab.edgeStatus("hypervisor");
      const start = Date.now();
      const port = "vethchurn0";
      await host(
        "ip",
        "link",
        "add",
        port,
        "type",
        "veth",
        "peer",
        "name",
        "vethchurn1",
      );
      try {
        const switchPid = await docker(
          "inspect",
          "-f",
          "{{.State.Pid}}",
          run.container("switch"),
        );
        await host("ip", "link", "set", "vethchurn1", "netns", switchPid);
        await run.ns("switch", "ip", "link", "set", "vethchurn1", "up");
        for (const state of ["up", "down", "up"]) {
          await host("ip", "link", "set", port, state);
        }
        const raised = Date.now();
        const samples = await until(
          "host network sample while the subordinate veth is present",
          lab.accepted,
          (entries) =>
            entries.some(
              (e) =>
                e.observerId === "hypervisor" &&
                e.collectorId === "builtin:network" &&
                e.observedAt > raised,
            ),
        );
        const sample = samples.find(
          (e) =>
            e.observerId === "hypervisor" &&
            e.collectorId === "builtin:network" &&
            e.observedAt > raised,
        )!;
        assert.ok(
          sample.output.metrics?.some((m) => m.key === "net.br-lan.rx_bytes"),
        );
        assert.ok(
          !sample.output.metrics?.some((m) => m.key.startsWith(`net.${port}.`)),
        );
      } finally {
        await host("ip", "link", "del", port);
      }
      const removed = Date.now();
      await until("host uploads after veth deletion", lab.accepted, (entries) =>
        entries.some(
          (e) =>
            e.observerId === "hypervisor" &&
            e.collectorId === "builtin:network" &&
            e.observedAt > removed,
        ),
      );
      const status = await until(
        "host upload buffer drains after veth deletion",
        () => lab.edgeStatus("hypervisor"),
        (edge) => edge.buffer.count === 0,
      );
      assert.equal(status.upload.failures, baseline.upload.failures);
      const response = await fetch(
        `${lab.center.url}/api/timeline?kind=disconnectionRecord&node=${encodeURIComponent(hypervisor.nodeId)}&from=${start}`,
        { headers: { authorization: `Bearer ${lab.adminToken}` } },
      );
      assert.equal(response.status, 200);
      assert.deepEqual(
        timelineSurfaceSchema.parse(await response.json()).events,
        [],
      );
      return lab.archive("sampled");
    },
    center: lab.center,
    adminToken: lab.adminToken,
    acceptedBatches: lab.acceptedBatches,
    edgeStatus: lab.edgeStatus,
    ingestEncodings: lab.ingestEncodings,
    roles,
  };
}

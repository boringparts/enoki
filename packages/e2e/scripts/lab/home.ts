import assert from "node:assert/strict";

import { docker, until } from "./command.ts";
import { bridge, connect, guestLink } from "./network.ts";
import { overlay } from "./overlay.ts";
import { packedCli } from "./production.ts";
import type { LabRun } from "./run.ts";
import { createScenario, type BriefNode } from "./scenario.ts";
const title = {
  router: "Home router",
  nas: "Home NAS",
  guest: "Home guest",
  terminal: "Living room",
};
const lan = { router: "1", nas: "20", guest: "31", terminal: "50" };
type Role = keyof typeof title;
function mac(role: Role) {
  return `02:00:00:10:00:${lan[role].padStart(2, "0")}`;
}

export async function home(run: LabRun) {
  const {
    center,
    adminToken,
    images,
    startNode,
    install,
    brief,
    checkpoint,
    archive,
    topology,
    accepted,
    acceptedBatches,
    restart,
  } = await createScenario(run, false);
  await bridge(run, "lan");
  await run.ns("switch", "ip", "addr", "add", "192.168.10.2/24", "dev", "lan");
  for (const role of ["router", "nas", "guest", "terminal"] as const) {
    await startNode(
      role,
      role === "router"
        ? "openwrt"
        : role === "nas"
          ? "volatile-init"
          : "systemd",
    );
    if (role !== "guest")
      await connect(
        run,
        role,
        "lan",
        "lan0",
        `192.168.10.${lan[role]}/24`,
        mac(role),
      );
  }
  await connect(run, "router", "services", "wan0", "10.77.0.1/24");
  await run.ns("router", "sysctl", "-w", "net.ipv4.ip_forward=1");
  await guestLink(
    run,
    images.systemd,
    mac("guest"),
    "nas",
    "guest",
    "lan0",
    "192.168.10.31/24",
  );
  for (const role of ["nas", "guest", "terminal"] as const) {
    await run.ns(role, "ip", "route", "add", "default", "via", "192.168.10.1");
    // Private router has no upstream route. LAN ARP entries originate in actual traffic.
    await run.ns(
      role,
      "curl",
      "--noproxy",
      "*",
      "--max-time",
      "3",
      "--silent",
      "http://10.77.0.3:3000/",
    );
  }
  const peer = await overlay(run);
  assert.match(
    await run.ns("nas", "ip", "neigh", "show", "192.168.10.50"),
    new RegExp(mac("terminal")),
  );
  for (const role of ["router", "nas", "guest"] as const)
    await install(role, { title: title[role] });
  const peers = (nodes: BriefNode[]) =>
    nodes.filter((node) => node.addresses.some((a) => a.address === peer.ip));
  const before = await until(
    "unmanaged terminal on the home LAN",
    brief,
    (nodes) => {
      const [terminal] = peers(nodes);
      return (
        peers(nodes).length === 1 &&
        terminal?.claimAuthority === "neighbor" &&
        terminal.addresses.some(
          (a) => a.address === "192.168.10.50" && a.scope === "lan",
        )
      );
    },
  );
  const discovered = peers(before)[0]!;
  assert.ok(
    (await accepted()).some(
      (e) =>
        e.observerId === "nas" &&
        e.collectorId === "builtin:tailscale" &&
        e.output.topology?.neighbors?.some(
          (n) =>
            n.anchors.includes(peer.anchor) &&
            n.lanAddresses?.some(
              (a) => a.address === "192.168.10.50" && a.mac === mac("terminal"),
            ),
        ),
    ),
  );
  await checkpoint("discovered");
  await install("terminal", { title: title.terminal });
  const nodes = await until(
    "terminal enrolled under its discovered identity",
    brief,
    (views) =>
      peers(views).length === 1 &&
      peers(views)[0]?.nodeId === discovered.nodeId &&
      peers(views)[0]?.claimAuthority === "self" &&
      peers(views)[0]?.title === title.terminal,
  );
  const addressDomain =
    discovered.addresses.find((a) => a.address === "192.168.10.50")?.scopeKey ??
    discovered.lanScopes[0];
  assert.ok(addressDomain);
  for (const role of Object.keys(title) as Role[]) {
    const matches = nodes.filter((node) =>
      node.addresses.some((a) => a.address === `192.168.10.${lan[role]}`),
    );
    assert.equal(matches.length, 1, role);
    assert.equal(matches[0]?.title, title[role]);
    assert.ok(matches[0]?.lanScopes.includes(addressDomain), role);
  }
  const guest = nodes.find((node) => node.title === title.guest)!;
  const nas = nodes.find((node) => node.title === title.nas)!;
  await until(
    "guest linked to NAS by its macvtap",
    async () =>
      JSON.parse(
        await packedCli(center.url, adminToken, [
          "node",
          guest.nodeId,
          "--output=structured",
        ]),
      ).data.nodes[0]?.parentId,
    (id) => id === nas.nodeId,
  );
  await until("accepted self anchor", accepted, (batches) =>
    batches.some(
      (e) =>
        e.observerId === "terminal" &&
        e.collectorId === "builtin:tailscale" &&
        e.output.topology?.anchors?.includes(peer.anchor) === true,
    ),
  );
  // Drop only the direct LAN UDP path. The pinned control server's TCP
  // connection and the embedded DERP relay stay reachable on the same LAN.
  await checkpoint("enrolled");
  const disconnected = Date.now();
  for (const [role, address] of [
    ["nas", "192.168.10.50"],
    ["terminal", "192.168.10.20"],
  ] as const) {
    await run.ns(
      role,
      "iptables",
      "-I",
      "OUTPUT",
      "-p",
      "udp",
      "-d",
      address,
      "-j",
      "DROP",
    );
  }
  await until(
    "WireGuard peer falls back to the local DERP server",
    () =>
      docker(
        "exec",
        run.container("nas"),
        "tailscale",
        "ping",
        "--until-direct=false",
        "--c=1",
        "--timeout=2s",
        peer.ip,
      ),
    (pong) => pong.includes("via DERP(enoki)"),
    90000,
  );
  await until(
    "edge reports the same peer over the relay without a direct LAN endpoint",
    async () => {
      await docker(
        "exec",
        run.container("nas"),
        "ping",
        "-c",
        "1",
        "-W",
        "2",
        peer.ip,
      );
      await docker(
        "exec",
        run.container("nas"),
        "/usr/local/bin/enoki-edge",
        "trigger",
        "builtin:tailscale",
        "--config",
        "/boot/enoki/edge.toml",
      );
      return await accepted();
    },
    (entries) =>
      entries.some(
        (e) =>
          e.observerId === "nas" &&
          e.observedAt >= disconnected &&
          e.output.topology?.neighbors?.some(
            (n) =>
              n.anchors.includes(peer.anchor) &&
              n.attributes?.["overlay.tailnet.transport"] === "relay" &&
              !n.lanAddresses?.length,
          ),
      ),
    75000,
  );
  return {
    center,
    adminToken,
    acceptedBatches,
    capture: async () => {
      await checkpoint("relay");
      const before = (await topology()).links.find(
        (l) =>
          l.sourceId === nas.nodeId &&
          l.targetId === discovered.nodeId &&
          l.kind === "neighbor",
      );
      assert.ok(before);
      const stoppedAt = Date.now();
      await docker(
        "exec",
        run.container("nas"),
        "pkill",
        "-TERM",
        "-x",
        "tailscaled",
      );
      await until("withdrawal after tailscaled stops", accepted, (entries) =>
        entries.some(
          (e) =>
            e.observedAt >= stoppedAt &&
            e.observerId === "nas" &&
            e.collectorId === "builtin:tailscale" &&
            e.output.topology?.globalAddresses?.length === 0 &&
            e.output.topology?.anchors?.length === 0 &&
            e.output.topology?.neighbors?.length === 0,
        ),
      );
      await until(
        "withdrawn overlay link",
        topology,
        (surface) =>
          !surface.links.some(
            (l) =>
              l.sourceId === before.sourceId &&
              l.targetId === before.targetId &&
              l.kind === before.kind,
          ),
      );
      await until(
        "terminal sees its overlay peer offline",
        accepted,
        (entries) =>
          entries.some(
            (e) =>
              e.observerId === "terminal" &&
              e.observedAt >= stoppedAt &&
              e.output.topology?.neighbors?.some(
                (n) => n.attributes?.["overlay.tailnet.online"] === false,
              ),
          ),
        75000,
      );
      return archive("withdrawn");
    },
    terminalId: discovered.nodeId,
    nasId: nas.nodeId,
    restart,
    roles: Object.keys(title),
  };
}

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { docker, command, secret, until } from "./command.ts";
import { bridge, connect, guestLink } from "./network.ts";
import { overlay } from "./overlay.ts";
import { productionImage, packedCli } from "./production.ts";
import type { LabRun } from "./run.ts";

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

interface NodeView {
  nodeId: string;
  title: string;
  claimAuthority: string;
  parentId?: string;
  lanScopes: string[];
  addresses: { address: string; scope: string; scopeKey?: string }[];
}
interface Envelope {
  observerId: string;
  collectorId: string;
  output: {
    topology?: {
      anchors?: string[];
      neighbors?: {
        anchors: string[];
        lanAddresses?: { address: string; mac?: string }[];
      }[];
    };
  };
}

export async function home(run: LabRun) {
  const image = await productionImage();
  const { systemd, openwrt, unraid } = JSON.parse(
    await readFile(
      new URL("../../.local/lab/images.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, string>;
  assert.ok(systemd && openwrt && unraid, "Missing node image preparation");
  const adminToken = secret(randomBytes(32).toString("base64url"));
  const net = run.container("management");
  const data = await run.volume("data");
  await docker("network", "create", ...run.labels, net);
  await run.start(
    "switch",
    systemd,
    ["--network=none", "--entrypoint=sleep"],
    ["infinity"],
  );
  await bridge(run, "lan");
  await bridge(run, "services");
  await run.ns("switch", "ip", "addr", "add", "192.168.10.2/24", "dev", "lan");
  const startCenter = async (role: string) => {
    const name = await run.start(role, image, [
      "--network",
      net,
      "-p",
      "127.0.0.1::3000",
      "-v",
      `${data}:/data`,
      "-e",
      `ENOKI_ADMIN_TOKEN=${adminToken}`,
    ]);
    // Preserve replies through Docker's published port. Only the isolated lab
    // service segment can originate connections from the application.
    await run.ns(
      role,
      "iptables",
      "-I",
      "OUTPUT",
      "-o",
      "eth0",
      "-m",
      "conntrack",
      "--ctstate",
      "NEW",
      "-j",
      "REJECT",
    );
    await connect(run, role, "services", "lab0", "10.77.0.2/24");
    const port = await docker("port", name, "3000/tcp");
    assert.match(port, /^127\.0\.0\.1:\d+$/);
    const url = `http://${port}`;
    await until(
      "published center health",
      async () =>
        (
          await fetch(`${url}/api/health`, {
            signal: AbortSignal.timeout(1200),
          })
        ).status,
      (status) => status === 200,
    );
    return { url, name };
  };
  const center = await startCenter("center");
  const recorder = fileURLToPath(new URL("./record.ts", import.meta.url));
  await run.start(
    "recorder",
    image,
    [
      "--network=none",
      "--no-healthcheck",
      "--tmpfs=/data",
      "--entrypoint=node",
      "--mount",
      `type=bind,src=${recorder},dst=/tmp/record.ts,readonly`,
    ],
    ["/tmp/record.ts"],
  );
  await connect(run, "recorder", "services", "lab0", "10.77.0.3/24");
  await run.ns(
    "recorder",
    "ip",
    "route",
    "add",
    "192.168.10.0/24",
    "via",
    "10.77.0.1",
  );
  const base = ["--network=none", "--privileged", "--cgroupns=private"];
  for (const role of ["router", "nas", "guest", "terminal"] as const) {
    const name = run.container(role);
    if (role === "router") {
      await run.start(role, openwrt, [
        "--network=none",
        "--cap-add=NET_ADMIN",
        "--device=/dev/net/tun",
      ]);
      await until(
        "OpenWrt service bus",
        () => docker("exec", name, "ubus", "call", "service", "list"),
        Boolean,
      );
      assert.equal(await docker("exec", name, "cat", "/proc/1/comm"), "procd");
    } else if (role === "nas") {
      await run.start(role, unraid, [
        ...base,
        "--read-only",
        "-v",
        `${await run.volume("boot")}:/boot`,
      ]);
      await until(
        "Unraid persistent boot",
        () =>
          docker(
            "exec",
            name,
            "sh",
            "-ec",
            'test "$(cat /proc/1/comm)" = init && test "$(stat -f -c %T /)" = tmpfs && test -f /boot/config/go',
          ).then(() => true),
        Boolean,
      );
    } else {
      await run.start(role, systemd, [
        ...base,
        "--tmpfs",
        "/run",
        "--tmpfs",
        "/run/lock",
      ]);
      await until(
        `${role} systemd`,
        () =>
          docker("exec", name, "systemctl", "show", "-p", "Version", "--value"),
        Boolean,
      );
      assert.equal(
        await docker("exec", name, "cat", "/proc/1/comm"),
        "systemd",
      );
    }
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
  await guestLink(run, systemd, mac("guest"));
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
  const arch = await docker("version", "--format", "{{.Server.Arch}}");
  assert.ok(
    arch === "amd64" || arch === "arm64",
    `Unsupported Docker architecture: ${arch}`,
  );
  const artifact = arch === "amd64" ? "x86_64" : "aarch64";
  const archive = await readFile(
    fileURLToPath(import.meta.resolve(`@enoki/enoki-edge/archive/${artifact}`)),
  );
  const install = async (role: Role) => {
    const name = run.container(role);
    const response = await fetch(`${center.url}/api/edge-tokens`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ observerId: role }),
    });
    assert.equal(response.status, 201);
    const { edgeToken } = await response.json();
    secret(edgeToken);
    const dir = role === "nas" ? "/boot/config/enoki" : "/etc/enoki";
    const config = [
      `observer_id = "${role}"`,
      `edge_token = "${edgeToken}"`,
      'center_url = "http://10.77.0.3:3000"',
      "interval_ms = 10000",
      "[attributes]",
      `"sys.name" = "${title[role]}"`,
    ].join("\n");
    await command(
      "docker",
      ["exec", "-i", name, "tar", "-xzf", "-", "-C", "/tmp"],
      archive,
    );
    await command(
      "docker",
      [
        "exec",
        "-i",
        name,
        "sh",
        "-ec",
        `umask 077; mkdir -p ${dir}; cat >${dir}/edge.toml; /tmp/enoki-edge service install`,
      ],
      config,
    );
    if (role === "router") {
      await until(
        "procd edge instance",
        async () =>
          JSON.parse(
            await docker(
              "exec",
              name,
              "ubus",
              "call",
              "service",
              "list",
              '{"name":"enoki-edge"}',
            ),
          ),
        (result) =>
          Object.values(result["enoki-edge"]?.instances ?? {}).some(
            (instance) => (instance as { running: boolean }).running,
          ),
      );
    } else if (role === "nas") {
      await until(
        "Unraid edge service log",
        () => docker("exec", name, "logread"),
        (log) => /enoki-edge.*"event":"daemon_started"/u.test(log),
        12000,
      );
    } else {
      await until(
        `${role} installed unit`,
        () => docker("exec", name, "systemctl", "is-active", "enoki-edge"),
        (state) => state === "active",
      );
    }
    await until(
      `${role} trigger socket`,
      () =>
        docker("exec", name, "/usr/local/bin/enoki-edge", "trigger").then(
          () => true,
        ),
      Boolean,
    );
  };
  for (const role of ["router", "nas", "guest"] as const) await install(role);
  const brief = async (): Promise<NodeView[]> =>
    JSON.parse(
      await packedCli(center.url, adminToken, ["brief", "--output=structured"]),
    ).data.nodes;
  const peers = (nodes: NodeView[]) =>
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
  const accepted = async (): Promise<Envelope[]> =>
    (
      await docker(
        "exec",
        run.container("recorder"),
        "cat",
        "/tmp/accepted.ndjson",
      )
    )
      .split("\n")
      .flatMap((line) => {
        const body = JSON.parse(line) as Envelope | { envelopes: Envelope[] };
        return "envelopes" in body ? body.envelopes : [body];
      });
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
  await install("terminal");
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
  return {
    center,
    adminToken,
    terminalId: discovered.nodeId,
    nasId: nas.nodeId,
    restart: () => startCenter("center2"),
  };
}

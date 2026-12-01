import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { command, docker, until } from "./command.ts";
import { bridge, connect } from "./network.ts";
import { packedCli } from "./production.ts";
import type { LabRun } from "./run.ts";
import { createScenario } from "./scenario.ts";

const fixtures = fileURLToPath(new URL("../../lab/vps/", import.meta.url));
const fleet = [
  { role: "vps-1", title: "VPS 1", region: 0, host: 10 },
  { role: "vps-4", title: "VPS 4", region: 0, host: 13 },
  { role: "vps-5", title: "VPS 5", region: 1, host: 14 },
  { role: "vps-8", title: "VPS 8", region: 2, host: 17 },
];

async function startTargets(run: LabRun, image: string) {
  const target = await run.start(
    "targets",
    image,
    [
      "--network=none",
      "--entrypoint=python3",
      "--mount",
      `type=bind,src=${fixtures},dst=/lab,readonly`,
    ],
    ["/lab/endpoint.py"],
  );
  await connect(run, "targets", "services", "lab0", "10.77.0.4/24");
  await run.ns("targets", "ip", "route", "add", "default", "via", "10.77.0.1");
  await docker(
    "exec",
    target,
    "sh",
    "-ec",
    `
    cd /tmp
    openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=Enoki-lab-root \
      -addext basicConstraints=critical,CA:TRUE -keyout ca.key -out ca.crt
    openssl req -new -newkey rsa:2048 -nodes -subj /CN=probe.vps.test -keyout leaf.key -out leaf.csr
    printf '%s\\n' 'basicConstraints=critical,CA:FALSE' 'subjectAltName=DNS:probe.vps.test' 'extendedKeyUsage=serverAuth' > leaf.ext
    openssl x509 -req -in leaf.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 1 -extfile leaf.ext -out leaf.crt
  `,
  );
  await docker(
    "exec",
    "-d",
    target,
    "openssl",
    "s_server",
    "-quiet",
    "-www",
    "-accept",
    "8443",
    "-cert",
    "/tmp/leaf.crt",
    "-key",
    "/tmp/leaf.key",
  );
  await docker("exec", "-d", target, "coredns", "-conf", "/lab/Corefile");
  const expiry = await docker(
    "exec",
    target,
    "openssl",
    "x509",
    "-enddate",
    "-noout",
    "-in",
    "/tmp/leaf.crt",
  );
  return {
    ca: await docker("exec", target, "cat", "/tmp/ca.crt"),
    expiresAt: Date.parse(expiry.replace(/^notAfter=/u, "")),
  };
}

/** Install the static release on four cloud hosts and verify their live gateways and probes. */
export async function vps(run: LabRun) {
  const {
    center,
    adminToken,
    images,
    startNode,
    archive,
    checkpoint,
    install,
    topology,
    accepted,
    acceptedBatches,
  } = await createScenario(run);
  const targets = await startTargets(run, images.systemd);
  for (const region of [0, 1, 2]) {
    const network = `cloud${region}`;
    await bridge(run, network);
    // Keep the gateway's ARP witness stable as the bridge gains ports.
    await run.ns(
      "switch",
      "ip",
      "link",
      "set",
      network,
      "address",
      `02:00:12:0${region}:00:01`,
    );
    await run.ns(
      "switch",
      "ip",
      "addr",
      "add",
      `10.12.${region}.1/24`,
      "dev",
      network,
    );
  }
  // Only connections to the private target cross this simulated provider NAT.
  await run.ns("switch", "ip", "addr", "add", "198.51.100.1/32", "dev", "lo");
  await run.ns(
    "switch",
    "iptables",
    "-t",
    "nat",
    "-A",
    "POSTROUTING",
    "-s",
    "10.12.0.0/16",
    "-d",
    "10.77.0.4",
    "-j",
    "SNAT",
    "--to-source",
    "198.51.100.1",
  );
  for (const { role, title, region, host } of fleet) {
    await startNode(role, "systemd");
    await connect(
      run,
      role,
      `cloud${region}`,
      "lan0",
      `10.12.${region}.${host}/24`,
      `02:00:12:0${region}:00:${host}`,
    );
    await run.ns(
      role,
      "ip",
      "route",
      "add",
      "default",
      "via",
      `10.12.${region}.1`,
    );
    let config = "";
    if (role === "vps-8") {
      const devices = JSON.parse(
        await run.ns(role, "ip", "-j", "addr", "show"),
      ) as {
        ifname: string;
        addr_info: { local: string }[];
      }[];
      assert.ok(
        devices.every(
          (dev) =>
            dev.ifname !== "tailscale0" &&
            dev.addr_info.every((addr) => addr.local !== "203.0.113.8"),
        ),
      );

      const name = run.container(role);
      await command(
        "docker",
        [
          "exec",
          "-i",
          name,
          "sh",
          "-ec",
          "cat >/etc/pki/ca-trust/source/anchors/vps.crt && update-ca-trust && mkdir -p /etc/enoki",
        ],
        targets.ca + "\n",
      );
      await docker(
        "cp",
        fixtures + "collect.js",
        name + ":/etc/enoki/collect.js",
      );
      config =
        'announce_addresses = ["203.0.113.8"]\n[[collectors]]\nid = "vps-probes"\npath = "collect.js"';
    }
    await install(role, {
      title,
      config,
      ...(role === "vps-1" ? { attributes: { "billing.reset_day": 7 } } : {}),
    });
  }
  await until(
    "real default gateway from each cloud host",
    accepted,
    (envelopes) =>
      fleet.every(({ role, region, host }) =>
        envelopes.some(
          (e) =>
            e.collectorId === "builtin:network" &&
            e.observerId === role &&
            e.output.topology?.lanInterfaces?.some(
              (port) =>
                port.address === `10.12.${region}.${host}` &&
                port.gatewayIp === `10.12.${region}.1`,
            ),
        ),
      ),
  );
  const { nodes, links } = await until(
    "four enrolled cloud hosts and their shared gateway",
    topology,
    ({ nodes: views }) =>
      fleet.every(({ title }) =>
        views.some(
          (view) => view.title === title && view.claimAuthority === "self",
        ),
      ) &&
      views.some((view) =>
        view.addresses.some((a) => a.address === "10.12.0.1"),
      ),
  );
  for (const gateway of ["10.12.1.1", "10.12.2.1"]) {
    assert.equal(
      nodes.some((node) => node.addresses.some((a) => a.address === gateway)),
      false,
      gateway,
    );
  }
  const gateways = nodes.filter((node) =>
    node.addresses.some((a) => a.address === "10.12.0.1" && a.scope === "lan"),
  );
  assert.equal(gateways.length, 1);
  assert.equal(gateways[0]?.claimAuthority, "neighbor");
  const routes = links.filter((link) => link.kind === "gateway");
  assert.equal(routes.length, 2);
  for (const title of ["VPS 1", "VPS 4"]) {
    const source = nodes.find((view) => view.title === title);
    assert.ok(
      routes.some(
        (route) =>
          route.sourceId === source?.nodeId &&
          route.targetId === gateways[0]!.nodeId,
      ),
      title,
    );
  }
  const node = nodes.find((view) => view.title === "VPS 8")!;
  const view = await until(
    "private protocols on the non-overlay host",
    async () =>
      JSON.parse(
        await packedCli(center.url, adminToken, [
          "node",
          node.nodeId,
          "--output=structured",
        ]),
      ).data.nodes[0] as {
        attributes: Record<string, string | number | boolean | null>;
        addresses: {
          address: string;
          addressRole: string;
          claimAuthority: string;
          scope: string;
        }[];
      },
    (view) => Object.hasOwn(view.attributes, "probe.dns"),
  );
  assert.equal(view.attributes["probe.dns"], "10.77.0.4");
  assert.equal(view.attributes["probe.tcp_connected"], true);
  assert.equal(view.attributes["probe.http_status"], 200);
  assert.equal(view.attributes["probe.http_body"], "VPS private endpoint");
  assert.equal(
    Date.parse(String(view.attributes["probe.tls_expiry"])),
    targets.expiresAt,
    "The TLS probe must validate the signed leaf and report its actual expiry",
  );
  for (const [address, role] of [
    ["203.0.113.8", "owned"],
    ["198.51.100.1", "egress"],
  ]) {
    assert.ok(
      view.addresses.some(
        (a) =>
          a.address === address &&
          a.scope === "global" &&
          a.addressRole === role &&
          a.claimAuthority === "self",
      ),
      address,
    );
  }
  await checkpoint("fleet");
  return {
    capture: async () => {
      // A provider plan change is configured on the edge, just as it would be for a real VPS.
      await docker(
        "exec",
        run.container("vps-1"),
        "sed",
        "-i",
        '/^"billing.reset_day" = 7$/s/7$/8/',
        "/etc/enoki/edge.toml",
      );
      await docker(
        "exec",
        run.container("vps-1"),
        "systemctl",
        "restart",
        "enoki-edge",
      );
      await until(
        "new billing reset day from restarted agent",
        accepted,
        (entries) =>
          entries.some(
            (e) =>
              e.observerId === "vps-1" &&
              e.output.attributes?.["billing.reset_day"] === 8,
          ),
      );
      return archive("sampled");
    },
    center,
    adminToken,
    acceptedBatches,
    roles: fleet.map(({ role }) => role),
  };
}

import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { observationEnvelopeSchema } from "@enoki/core";

const edge = fileURLToPath(import.meta.resolve("@enoki/enoki-edge/binary"));
const longestHostname = [
  "A".repeat(63),
  "b".repeat(63),
  "c".repeat(63),
  "d".repeat(61),
].join(".");
// Each literal has the same meaning in globalAddresses and in edge.toml.
const globalEndpoints: [boolean, string][] = [
  ...[
    "198.51.100.1",
    "192.0.2.5",
    "203.0.113.9",
    "2001:0db8::1",
    "9.9.9.9",
    "2606:4700::1111",
    "100.64.0.1",
    "100.127.255.255",
    "fd7a:115c:a1e0::5",
    "router.example.",
    longestHostname,
    longestHostname + ".",
    "192.0.0.9",
    "2001:3::1",
    "64:ff9b::808:808",
  ].map((address): [boolean, string] => [true, address]),
  ...[
    "\u212A.example",
    longestHostname + "e",
    "0.0.0.0",
    "0.3.4.5",
    "127.0.0.12",
    "169.254.1.2",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
    "10.1.2.3",
    "172.31.255.255",
    "192.168.0.1",
    "198.19.255.255",
    "192.0.0.8",
    "192.88.99.1",
    "::",
    "::1",
    "ff02::1",
    "febf::1",
    "fd00::2",
    "::ffff:127.0.0.1",
    "64:ff9b:1::1",
    "100::1",
    "2001:2::1",
    "2001:10::1",
    "2002::1",
    "3fff::1",
    "5f00::1",
  ].map((address): [boolean, string] => [false, address]),
];
const envelope = {
  observerId: "router",
  envelopeId: "poll",
  collectorId: "sample",
  collectorVersion: "1",
  observedAt: 1,
  leaseMs: 1000,
};

void it("applies the same observation contract to a local collector dry-run and center ingest", () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "enoki-contract-"));
  const config = join(directory.path, "edge.toml");
  const settings = [
    'observer_id = "router"',
    'center_url = "http://127.0.0.1:1"',
    'edge_token = "credentialcredentialcredentialcredentialcre"',
    "[[collectors]]",
    'id = "sample"',
    'path = "sample.js"',
  ].join("\n");
  writeFileSync(config, settings);
  const cases: [boolean, unknown][] = [
    [
      true,
      {
        topology: {
          hostAddresses: [{ address: "198.18.0.1", interface: "point0" }],
          lanInterfaces: [
            {
              interface: "br0",
              address: "fd00::1",
              cidr: "fd00::1/64",
              bridge: true,
            },
          ],
        },
      },
    ],
  ];
  for (const [accepted, address] of globalEndpoints) {
    cases.push([
      accepted,
      { topology: { globalAddresses: [{ address, role: "owned" }] } },
    ]);
    writeFileSync(
      config,
      `announce_addresses = ${JSON.stringify([address])}\n${settings}`,
    );
    const configured = spawnSync(
      edge,
      ["collector", "list", "--config", config],
      { encoding: "utf8" },
    );
    assert.equal(configured.status === 0, accepted, address);
    if (!accepted) assert.match(configured.stderr, /announce_addresses\[0\]/u);
  }
  writeFileSync(config, settings);
  const link = { interface: "lan0", address: "10.0.0.1", cidr: "10.0.0.0/24" };
  const dualStack = { ...link, address: "fd00::1", cidr: "fd00::/64" };
  const membership = { namespace: "Cloud.Example", id: "vpc:subnet/1" };
  const markedLink = { ...link, networkMembership: membership };
  const peer = { anchors: ["peer:a"] };
  cases.push(
    [true, { topology: { lanInterfaces: [markedLink, dualStack] } }],
    [
      true,
      {
        topology: {
          lanInterfaces: [
            markedLink,
            { ...dualStack, networkMembership: membership },
          ],
        },
      },
    ],
    [
      false,
      {
        topology: {
          lanInterfaces: [
            markedLink,
            {
              ...dualStack,
              networkMembership: { ...membership, id: "vpc:subnet/2" },
            },
          ],
        },
      },
    ],
    [
      false,
      { topology: { neighbors: [{ ...peer, lanAddresses: [markedLink] }] } },
    ],
    [
      true,
      {
        topology: {
          neighbors: [
            {
              ...peer,
              name: "Device",
              contact: { active: false, lastSeenAt: 1 },
            },
          ],
        },
      },
    ],
    [
      false,
      {
        topology: {
          neighbors: [{ ...peer, attributes: { "sys.name": "spoof" } }],
        },
      },
    ],
    [
      false,
      {
        topology: {
          neighbors: [
            {
              ...peer,
              contact: { active: true, lastSeenAt: Number.MAX_SAFE_INTEGER },
            },
          ],
        },
      },
    ],
  );
  for (const [accepted, networkMembership] of [
    [true, { namespace: "A", id: "x".repeat(128) }],
    [false, { ...membership, id: "x".repeat(129) }],
    [false, { ...membership, namespace: "-cloud" }],
    [false, { ...membership, id: "subnet/界" }],
    [false, { ...membership, id: "subnet\n" }],
    [false, { ...membership, vendor: "cloud" }],
    [false, { namespace: "cloud" }],
    [false, ["cloud", "subnet"]],
    [false, null],
  ] as const) {
    cases.push([
      accepted,
      { topology: { lanInterfaces: [{ ...link, networkMembership }] } },
    ]);
  }
  const mac = "02:00:00:00:00:01";
  for (const [accepted, name] of [
    [true, "网口.1"],
    [true, "界".repeat(5)],
    [false, "界".repeat(5) + "a"],
    [false, "bridge-device-name"],
    [false, "."],
    [false, ".."],
    [false, "lan\uFEFF0"],
  ] as const) {
    cases.push([
      accepted,
      {
        topology: {
          hostAddresses: [{ address: "198.18.0.1", interface: name }],
        },
      },
    ]);
  }
  cases.push(
    [false, { topology: { anchors: ["peer:\uFEFFx"] } }],
    [true, { topology: { anchors: ["peer:网络"] } }],
    [
      false,
      { topology: { lanInterfaces: [{ ...link, cidr: "10.0.0.1/024" }] } },
    ],
  );
  for (const topology of [
    { hostAddresses: [{ address: "::1" }] },
    { neighbors: [{ ...peer, globalAddresses: ["fd00::1"] }] },
    {
      lanInterfaces: [
        { ...link, address: "169.254.2.3", cidr: "169.254.0.0/16" },
      ],
    },
    { lanInterfaces: [{ ...link, gatewayIp: "224.0.0.1" }] },
    {
      lanInterfaces: [
        { ...link, cidr: "0.0.0.0/0", neighbors: [["0.0.0.0", mac]] },
      ],
    },
    {
      neighbors: [
        {
          ...peer,
          lanAddresses: [{ ...link, address: "fe80::5", cidr: "fe80::/64" }],
        },
      ],
    },
    { lanInterfaces: [{ ...link, mac: "00:00:00:00:00:00" }] },
    {
      lanInterfaces: [
        { ...link, neighbors: [["10.0.0.2", "01:00:5e:01:02:03"]] },
      ],
    },
    {
      neighbors: [
        { ...peer, lanAddresses: [{ ...link, mac: "ff:ff:ff:ff:ff:ff" }] },
      ],
    },
    { hostedGuestMacs: [{ interface: "br0", mac: "33:33:00:00:00:01" }] },
  ])
    cases.push([false, { topology }]);
  for (const topology of [
    { lanInterfaces: [{ ...link, cidr: "10.0.1.0/24" }] },
    { lanInterfaces: [{ ...link, neighbors: [["10.1.0.2", mac]] }] },
    { lanInterfaces: [{ ...link, gatewayIp: "fd00::1" }] },
    {
      neighbors: [{ ...peer, lanAddresses: [{ ...link, cidr: "fd00::/64" }] }],
    },
    {
      globalAddresses: [
        { address: "Router.Example.", role: "egress" },
        { address: "router.example", role: "owned" },
      ],
    },
    {
      globalAddresses: [{ address: "2001:0db8:0::1", role: "owned" }],
      hostAddresses: [{ address: "2001:db8::1" }],
    },
  ])
    cases.push([false, { topology }]);
  const metric = { key: "net.bytes", kind: "counter", value: 1, unit: "bytes" };
  cases.push(
    [false, { metrics: [metric, { ...metric, kind: "gauge" }] }],
    [false, { metrics: [{ ...metric, value: -0.5 }] }],
    [
      true,
      {
        metrics: [
          { ...metric, value: 0 },
          { ...metric, key: "net.temp", kind: "gauge", value: -1 },
        ],
      },
    ],
    [
      true,
      {
        topology: {
          globalAddresses: [{ address: "2001:db8::1", role: "egress" }],
          hostAddresses: [{ address: "2001:0db8::1" }],
          lanInterfaces: [
            {
              ...link,
              mac,
              neighbors: [["10.0.0.23", mac]],
              gatewayIp: "10.9.8.7",
            },
          ],
        },
      },
    ],
  );
  for (const [accepted, output] of cases) {
    writeFileSync(
      join(directory.path, "sample.js"),
      `export async function collect() { return ${JSON.stringify(output)}; }`,
    );
    const local = spawnSync(
      edge,
      ["collector", "dry-run", "sample", "--config", config],
      { encoding: "utf8" },
    );
    assert.ifError(local.error);
    const center = observationEnvelopeSchema.safeParse({ ...envelope, output });
    assert.equal(
      local.status === 0,
      accepted,
      JSON.stringify({ output, stderr: local.stderr }),
    );
    assert.equal(
      center.success,
      accepted,
      JSON.stringify({ output, error: center.error }),
    );
    if (center.success)
      assert.deepEqual(JSON.parse(local.stdout), center.data.output);
  }
});

void it("shares the strict observation contract for the built-in mesh discovery collector", async (t) => {
  const directory = mkdtempDisposableSync(
    join(tmpdir(), "enoki-mesh-contract-"),
  );
  const socket = join(directory.path, "tailscaled.sock");
  const config = join(directory.path, "edge.toml");
  const lastSeenAt = Date.UTC(2025, 0, 1);
  const server = createServer((request, response) => {
    assert.equal(request.url, "/localapi/v0/status");
    response.end(
      JSON.stringify({
        BackendState: "Running",
        Self: {
          ID: "host",
          DNSName: "host.mesh.example.",
          TailscaleIPs: ["100.64.0.1"],
          Online: true,
        },
        Peer: {
          laptop: {
            ID: "laptop",
            DNSName: "Laptop.mesh.example.",
            TailscaleIPs: ["100.64.0.2"],
            Online: false,
            LastSeen: new Date(lastSeenAt).toISOString(),
          },
          router: {
            ID: "router",
            DNSName: "Router.mesh.example.",
            TailscaleIPs: ["100.64.0.3"],
            Online: true,
          },
        },
      }),
    );
  });
  t.after(async () => {
    if (server.listening) {
      const stopped = once(server, "close");
      server.close();
      server.closeAllConnections();
      await stopped;
    }
    directory.remove();
  });
  const listening = once(server, "listening");
  server.listen(socket);
  await listening;
  writeFileSync(
    config,
    [
      'observer_id = "host"',
      'center_url = "http://127.0.0.1:1"',
      'edge_token = "credentialcredentialcredentialcredentialcre"',
      `tailscale_socket = ${JSON.stringify(socket)}`,
    ].join("\n"),
  );
  const { stdout } = await promisify(execFile)(edge, [
    "collector",
    "dry-run",
    "builtin:tailscale",
    "--config",
    config,
  ]);
  const result = observationEnvelopeSchema.parse({
    ...envelope,
    collectorId: "builtin:tailscale",
    observedAt: Date.now(),
    output: JSON.parse(stdout),
  });
  assert.equal(
    result.output.attributes?.["overlay.dns_name"],
    "host.mesh.example",
  );
  assert.equal(
    result.output.attributes?.["overlay.tailnet.transport"],
    undefined,
  );
  assert.deepEqual(result.output.topology?.neighbors, [
    {
      anchors: ["tailnet:laptop"],
      name: "laptop",
      contact: { active: false, lastSeenAt },
      globalAddresses: ["100.64.0.2"],
      lanAddresses: [],
    },
    {
      anchors: ["tailnet:router"],
      name: "router",
      contact: { active: true },
      globalAddresses: ["100.64.0.3"],
      lanAddresses: [],
    },
  ]);
});

import { fileURLToPath } from "node:url";

import { docker, until } from "./command.ts";
import { connect } from "./network.ts";
import type { LabRun } from "./run.ts";
import type { createScenario } from "./scenario.ts";

type HybridLab = Awaited<ReturnType<typeof createScenario>>;
const fixture = (file: string) =>
  fileURLToPath(new URL("../../lab/hybrid-home/" + file, import.meta.url));

export async function startHybridServices(run: LabRun, lab: HybridLab) {
  const image = lab.images.systemd;
  const ip = (...args: string[]) => run.ns("switch", "ip", ...args);
  await run.start(
    "blackbox",
    image,
    ["--network=none", "--entrypoint=python3"],
    ["-m", "http.server", "8080", "--directory", "/tmp"],
  );
  await connect(
    run,
    "blackbox",
    "home",
    "lan0",
    "192.168.10.2/24",
    "02:00:00:10:00:02",
  );
  // Bind the backup DNS server before the VIP moves, just like its primary.
  for (const role of ["dns", "router"])
    await run.start(
      role + "-resolver",
      image,
      [
        `--network=container:${run.container(role)}`,
        "--entrypoint=coredns",
        "--mount",
        `type=bind,src=${fixture("Corefile")},dst=/Corefile,readonly`,
      ],
      ["-conf", "/Corefile"],
    );
  await run.start(
    "witness",
    image,
    [
      "--network=none",
      "--entrypoint=python3",
      "--mount",
      `type=bind,src=${fixture("witness.py")},dst=/witness.py,readonly`,
    ],
    ["/witness.py"],
  );
  await connect(run, "witness", "services", "lab0", "10.77.0.4/24");
  await ip("addr", "add", "2001:db8:77::1/64", "dev", "services");
  await run.ns(
    "witness",
    "ip",
    "addr",
    "add",
    "2001:db8:77::4/64",
    "dev",
    "lab0",
  );
  await run.ns("witness", "ip", "route", "add", "default", "via", "10.77.0.1");
  await run.ns(
    "witness",
    "ip",
    "-6",
    "route",
    "add",
    "default",
    "via",
    "2001:db8:77::1",
  );
  for (const [role, host] of [
    ["proxy-1", "10"],
    ["proxy-2", "11"],
  ] as const) {
    await ip("addr", "add", `198.51.100.${host}/32`, "dev", "lo");
    await run.ns(
      "switch",
      "iptables",
      "-t",
      "nat",
      "-A",
      "POSTROUTING",
      "-s",
      `10.12.0.${host}`,
      "-d",
      "10.77.0.4",
      "-j",
      "SNAT",
      "--to-source",
      `198.51.100.${host}`,
    );
    const name = run.container(role);
    await docker("cp", fixture("proxy.py"), name + ":/opt/proxy.py");
    // A persistent unit follows proxy-2 across its billing counter reset.
    await docker(
      "exec",
      name,
      "sh",
      "-ec",
      `printf '%s\n' '[Unit]' 'Description=Offline cloud proxy' '[Service]' 'ExecStart=/usr/bin/python3 /opt/proxy.py' '[Install]' 'WantedBy=multi-user.target' > /etc/systemd/system/lab-proxy.service
systemctl enable --now lab-proxy`,
    );
  }
  await ip("addr", "add", "203.0.113.8/32", "dev", "lo");
  await run.ns(
    "switch",
    "iptables",
    "-t",
    "nat",
    "-A",
    "PREROUTING",
    "-d",
    "203.0.113.8",
    "-p",
    "tcp",
    "--dport",
    "3128",
    "-j",
    "DNAT",
    "--to-destination",
    "10.12.0.11",
  );
  const relay = run.container("relay-cn");
  await docker(
    "exec",
    relay,
    "sh",
    "-ec",
    `
    cd /tmp
    openssl req -new -newkey rsa:2048 -nodes -subj /CN=relay.enoki.test -keyout probe.key -out probe.csr
    printf '%s\n' 'basicConstraints=critical,CA:FALSE' 'subjectAltName=DNS:relay.enoki.test' 'extendedKeyUsage=serverAuth' > probe.ext
    openssl x509 -req -in probe.csr -CA control.crt -CAkey control.key -CAcreateserial -days 1 -extfile probe.ext -out probe.crt
    cp control.crt /etc/pki/ca-trust/source/anchors/enoki-control.crt
    update-ca-trust`,
  );
  await docker(
    "exec",
    "-d",
    relay,
    "openssl",
    "s_server",
    "-quiet",
    "-www",
    "-accept",
    "8443",
    "-cert",
    "/tmp/probe.crt",
    "-key",
    "/tmp/probe.key",
  );
  // Enrollment takes its first sample immediately. Wait for both WAN paths, including IPv6 DAD.
  for (const proxy of ["203.0.113.10", "203.0.113.8"]) {
    await until(
      `dual-stack witness via ${proxy}`,
      () =>
        run.ns(
          "router",
          "curl",
          "--silent",
          "--show-error",
          "--fail",
          "--max-time",
          "3",
          "--noproxy",
          "",
          "--proxy",
          `http://${proxy}:3128`,
          "http://10.77.0.4:8080/egress",
          "http://[2001:db8:77::4]:8080/egress",
        ),
      Boolean,
    );
  }
}

const collectors = {
  router: { id: "home-probes", intervalMs: 8000 },
  "proxy-2": { id: "cloud-egress", intervalMs: 12000 },
  "relay-cn": { id: "relay-tls", intervalMs: 15000 },
} as const;

/** Enroll one hybrid host only after its business endpoints are reachable. */
export async function enrollHybridNode(
  lab: HybridLab,
  role:
    | "router"
    | "nas"
    | "dns"
    | "laptop"
    | "relay-cn"
    | "proxy-1"
    | "proxy-2",
) {
  const config: string[] = [];
  if (role === "proxy-2") config.push('announce_addresses = ["203.0.113.8"]');
  const attributes: Record<string, string | number> = {};
  // External cloud hosts rent by term. A future expiry keeps the default
  // billing-expiry lens applicable while the archive shifter moves it with the
  // observation base time during replay.
  if (role === "relay-cn" || role === "proxy-1" || role === "proxy-2")
    attributes["billing.expires_at"] = new Date(
      Date.now() + 180 * 86_400_000,
    ).toISOString();
  if (role === "proxy-2") {
    attributes["billing.reset_day"] = 7;
    attributes["billing.quota_bytes"] = 1_099_511_627_776;
  }
  if (role === "laptop") attributes["sys.lifecycle"] = "ephemeral";
  await lab.install(role, {
    title: role,
    config: config.join("\n"),
    collectors:
      role in collectors ? [collectors[role as keyof typeof collectors]] : [],
    attributes,
  });
}

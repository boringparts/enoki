import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { command, docker, secret, until } from "./command.ts";
import type { LabRun } from "./run.ts";

/** Host the isolated control plane and embedded DERP on one routed lab node. */
export async function startTailnet(
  run: LabRun,
  controlRole: string,
  address: string,
  members: readonly string[],
) {
  const control = run.container(controlRole);
  const config = await readFile(
    new URL("../../lab/headscale.yaml", import.meta.url),
    "utf8",
  );
  await command(
    "docker",
    ["exec", "-i", control, "sh", "-ec", "cat >/tmp/headscale.yaml"],
    config.replace("{{relayIPv4}}", address),
  );
  await docker(
    "exec",
    control,
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=control.enoki.test",
    "-addext",
    "subjectAltName=DNS:control.enoki.test",
    "-keyout",
    "/tmp/control.key",
    "-out",
    "/tmp/control.crt",
  );
  await docker(
    "exec",
    "-d",
    control,
    "sh",
    "-ec",
    "exec headscale -c /tmp/headscale.yaml serve >/tmp/headscale.log 2>&1",
  );
  const hs = (...args: string[]) =>
    docker("exec", control, "headscale", "-c", "/tmp/headscale.yaml", ...args);
  await until(
    "headscale control socket",
    () => hs("users", "list", "-o", "json"),
    Boolean,
  );
  const user = JSON.parse(await hs("users", "create", "enoki", "-o", "json"));
  const key = secret(
    JSON.parse(
      await hs(
        "preauthkeys",
        "create",
        "--user",
        String(user.id),
        "--reusable",
        "-o",
        "json",
      ),
    ).key,
  );
  const cert = await docker("exec", control, "cat", "/tmp/control.crt");
  for (const role of members) {
    const node = run.container(role);
    await command(
      "docker",
      [
        "exec",
        "-i",
        node,
        "sh",
        "-ec",
        `cat >/tmp/control-ca.crt; mkdir -p /var/run/tailscale; echo '${address} control.enoki.test' >> /etc/hosts`,
      ],
      cert,
    );
    await docker(
      "exec",
      "-d",
      "-e",
      "SSL_CERT_FILE=/tmp/control-ca.crt",
      "-e",
      "TS_NO_LOGS_NO_SUPPORT=true",
      node,
      "sh",
      "-ec",
      "exec tailscaled --state=/tmp/tailscale.state --port=41641 --no-logs-no-support >/tmp/tailscaled.log 2>&1",
    );
    await until(
      `${role} LocalAPI`,
      () =>
        docker(
          "exec",
          node,
          "test",
          "-S",
          "/var/run/tailscale/tailscaled.sock",
        ).then(() => true),
      Boolean,
    );
    await docker(
      "exec",
      node,
      "tailscale",
      "up",
      "--login-server=https://control.enoki.test",
      `--auth-key=${key}`,
      `--hostname=${role}`,
      "--accept-dns=false",
      "--netfilter-mode=off",
      "--timeout=25s",
    );
  }
}

export async function overlay(run: LabRun) {
  await startTailnet(run, "switch", "192.168.10.2", ["nas", "terminal"]);
  const nas = run.container("nas");
  const terminal = run.container("terminal");
  const peer = JSON.parse(
    await docker("exec", terminal, "tailscale", "status", "--json"),
  ).Self;
  const ip = peer.TailscaleIPs[0] as string;
  const derp = JSON.parse(
    await docker("exec", nas, "tailscale", "debug", "derp-map"),
  );
  assert.deepEqual(Object.keys(derp.Regions), ["999"]);
  assert.equal(derp.Regions["999"].Nodes[0].HostName, "control.enoki.test");
  await until(
    "direct WireGuard path",
    async () => {
      await docker(
        "exec",
        nas,
        "tailscale",
        "ping",
        "--c=3",
        "--timeout=1s",
        ip,
      );
      const status = JSON.parse(
        await docker("exec", nas, "tailscale", "status", "--json"),
      );
      return (
        (Object.values(status.Peer) as { ID: string; CurAddr: string }[]).find(
          (p) => p.ID === peer.ID,
        )?.CurAddr ?? ""
      );
    },
    (addr) => addr.startsWith("192.168.10.50:"),
  );
  return { ip, anchor: `tailnet:${peer.ID}` };
}

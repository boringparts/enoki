import { fileURLToPath } from "node:url";

import { docker, until } from "./command.ts";
import type { LabRun } from "./run.ts";

export async function bridge(run: LabRun, name: string) {
  await run.ns("switch", "ip", "link", "add", name, "type", "bridge");
  await run.ns("switch", "ip", "link", "set", name, "alias", run.name, "up");
}

/** Create both ends inside this run's switch before moving the peer into the node. */
export async function connect(
  run: LabRun,
  role: string,
  bridgeName: string,
  iface: string,
  cidr: string,
  mac?: string,
) {
  const port = `${role}-${iface}`.slice(0, 15);
  const pid = await docker(
    "inspect",
    "-f",
    "{{.State.Pid}}",
    run.container(role),
  );
  await run.ns(
    "switch",
    "ip",
    "link",
    "add",
    port,
    "type",
    "veth",
    "peer",
    "name",
    "moving",
  );
  await run.ns(
    "switch",
    "ip",
    "link",
    "set",
    port,
    "master",
    bridgeName,
    "alias",
    run.name,
    "up",
  );
  await run.ns(
    "switch",
    "ip",
    "link",
    "set",
    "moving",
    "alias",
    run.name,
    "netns",
    pid,
  );
  await run.ns(role, "ip", "link", "set", "moving", "name", iface);
  await run.ns(
    role,
    "ip",
    "link",
    "set",
    iface,
    ...(mac ? ["address", mac] : []),
    "up",
  );
  await run.ns(role, "ip", "addr", "add", cidr, "dev", iface);
}

export async function guestLink(run: LabRun, helperImage: string, mac: string) {
  await run.ns(
    "nas",
    "ip",
    "link",
    "add",
    "link",
    "lan0",
    "name",
    "macvtap0",
    "address",
    mac,
    "type",
    "macvtap",
    "mode",
    "bridge",
  );
  await run.ns("nas", "ip", "link", "set", "macvtap0", "alias", run.name, "up");
  const pid = await docker(
    "inspect",
    "-f",
    "{{.State.Pid}}",
    run.container("guest"),
  );
  const source = fileURLToPath(
    new URL("../../lab/guest-link.py", import.meta.url),
  );
  // The helper shares the NAS network namespace and holds the guest TAP descriptor.
  // Its container owns the forwarding process and both descriptors across interruptions.
  await run.start(
    "guest-link",
    helperImage,
    [
      "--privileged",
      `--network=container:${run.container("nas")}`,
      "--entrypoint=python3",
      "--mount",
      `type=bind,src=/proc/${pid}/ns/net,dst=/guest-net,readonly`,
      "--mount",
      `type=bind,src=${source},dst=/guest-link.py,readonly`,
    ],
    ["/guest-link.py"],
  );
  await until(
    "guest TAP",
    () => run.ns("guest", "ip", "link", "show", "lan0"),
    Boolean,
  );
  await run.ns(
    "guest",
    "ip",
    "link",
    "set",
    "lan0",
    "alias",
    run.name,
    "address",
    mac,
    "up",
  );
  await run.ns("guest", "ip", "addr", "add", "192.168.10.31/24", "dev", "lan0");
}

import type { DisconnectionReport, LanInterface } from "@enoki/core";

import { lan, network } from "./network-fixtures.ts";
import {
  createScenarioClient,
  type ScenarioContext,
  type ScenarioObservation,
} from "./scenario-client.ts";
import { standardHome } from "./standard-home.ts";

const privateCidr = "192.168.2.0/24";
const primaryIp = "192.168.2.1";
const bypassIp = "192.168.2.2";
const virtualIp = "192.168.2.254";
const primaryMac = "02:00:00:02:00:01";
const bypassMac = "02:00:00:02:00:02";
const witnesses: NonNullable<LanInterface["neighbors"]> = [
  [primaryIp, primaryMac],
  [bypassIp, bypassMac],
];

function routerTopology(active: "primary" | "bypass", vip: boolean) {
  const primary = active === "primary";
  const mac = primary ? primaryMac : bypassMac;
  const options = {
    interface: "br-lan",
    mac,
    neighbors: witnesses,
    ...(primary ? {} : { gatewayIp: primaryIp }),
  };
  return {
    lanInterfaces: [
      lan(primary ? primaryIp : bypassIp, privateCidr, options),
      ...(vip ? [lan(virtualIp, privateCidr, options)] : []),
    ],
  };
}

const bypassGateway = {
  initial: [
    network("primary-router", routerTopology("primary", true), {
      name: "Primary router",
    }),
    network("bypass-router", routerTopology("bypass", false), {
      name: "Bypass router",
    }),
    network(
      "primary-client",
      {
        lanInterfaces: [
          lan("192.168.2.10", privateCidr, {
            neighbors: [[primaryIp, primaryMac]],
            gatewayIp: primaryIp,
          }),
        ],
      },
      { name: "Primary client" },
    ),
    network(
      "bypass-client",
      {
        lanInterfaces: [
          lan("192.168.2.20", privateCidr, {
            neighbors: [[bypassIp, bypassMac]],
            gatewayIp: bypassIp,
          }),
        ],
      },
      { name: "Bypass client" },
    ),
    network(
      "remote-client",
      {
        lanInterfaces: [
          lan("192.168.2.10", privateCidr, {
            gatewayIp: primaryIp,
            neighbors: [[primaryIp, "02:12:34:56:78:90"]],
          }),
        ],
      },
      { name: "Remote client" },
    ),
  ],
  phases: [
    {
      afterMs: 10_000,
      envelopes: [
        network("primary-router", routerTopology("primary", false), {
          name: "Primary router",
          envelopeId: "release-vip",
        }),
        network("bypass-router", routerTopology("bypass", true), {
          name: "Bypass router",
          envelopeId: "accept-vip",
        }),
      ],
    },
    {
      afterMs: 20_000,
      envelopes: [
        network("primary-router", routerTopology("primary", true), {
          name: "Primary router",
          envelopeId: "duplicate-vip",
        }),
      ],
    },
    {
      afterMs: 30_000,
      envelopes: [
        network("primary-router", routerTopology("primary", false), {
          name: "Primary router",
          envelopeId: "repair-vip",
        }),
      ],
    },
  ],
};

const virtualCidr = "10.8.10.0/24";
const virtualRouterMac = "02:00:00:08:00:01";
const virtualNasMac = "02:00:00:08:00:03";
const virtualRouterIp = "10.8.10.1";
const virtualWitnesses: NonNullable<LanInterface["neighbors"]> = [
  [virtualRouterIp, virtualRouterMac],
];
const allInOne = {
  initial: [
    network(
      "virtualization-host",
      {
        lanInterfaces: [
          lan("10.8.10.2", virtualCidr, {
            interface: "br-lan",
            neighbors: virtualWitnesses,
            gatewayIp: virtualRouterIp,
          }),
          lan("172.18.0.1", "172.18.0.0/16", { interface: "br-0123456789ab" }),
          lan("fe80::1", "fe80::/64", { interface: "eth0" }),
          lan("169.254.1.1", "169.254.0.0/16", { interface: "eth0" }),
        ],
        hostedGuestMacs: [
          { mac: virtualRouterMac, interface: "tap-router" },
          { mac: virtualNasMac, interface: "tap-nas" },
        ],
      },
      { name: "Virtualization host", role: "Hypervisor" },
    ),
    network(
      "virtual-router",
      {
        lanInterfaces: [
          lan(virtualRouterIp, virtualCidr, {
            interface: "br-lan",
            mac: virtualRouterMac,
          }),
        ],
      },
      { name: "Virtual router", role: "Gateway" },
    ),
    network(
      "virtual-nas",
      {
        lanInterfaces: [
          lan("10.8.10.3", virtualCidr, {
            mac: virtualNasMac,
            neighbors: virtualWitnesses,
            gatewayIp: virtualRouterIp,
          }),
        ],
      },
      { name: "Virtual NAS", role: "Storage" },
    ),
  ],
  phases: [],
};

const cloudGateway = "10.12.0.1";
const fleetCidrs = ["10.12.0.0/24", "10.12.1.0/24", "10.12.2.0/24"];
const vpsFleet = {
  initial: Array.from({ length: 20 }, (_, index) => {
    const id = `vps-${index + 1}`;
    const region = index % 3;
    const cidr = fleetCidrs[region] ?? "10.12.0.0/24";
    const shared = index === 0 || index === 3;
    return network(
      id,
      {
        ...(index % 2 === 0 ? { anchors: [`tailnet:${id}`] } : {}),
        globalAddresses: [
          { address: `203.0.113.${index + 1}`, role: "owned" },
          ...(index % 2 === 0
            ? [{ address: `100.64.10.${index + 1}`, role: "owned" as const }]
            : []),
          { address: "198.51.100.1", role: "egress" },
        ],
        ...(index === 0
          ? {
              neighbors: [
                {
                  anchors: ["tailnet:vps-5"],
                  globalAddresses: ["100.64.10.5"],
                },
              ],
            }
          : {}),
        lanInterfaces: [
          lan(
            `10.12.${region}.${index + 10}`,
            cidr,
            shared
              ? {
                  gatewayIp: cloudGateway,
                  neighbors: [[cloudGateway, "02:00:12:00:00:01"]],
                }
              : index === 6
                ? { gatewayIp: cloudGateway }
                : {},
          ),
        ],
      },
      {
        name: `VPS ${index + 1}`,
        role: "Cloud host",
        ...(index === 0 ? { leaseMs: 60_000 } : {}),
      },
    );
  }),
  phases: [{ afterMs: 60_001, envelopes: [] }],
};

type Scenario = {
  readonly initial: readonly ScenarioObservation[];
  readonly phases: readonly {
    readonly afterMs: number;
    readonly envelopes: readonly ScenarioObservation[];
  }[];
};

const scenarios = {
  "standard-home": standardHome,
  "bypass-gateway": bypassGateway,
  "all-in-one": allInOne,
  "vps-fleet": vpsFleet,
} satisfies Record<string, Scenario>;

export type NetworkScenario = keyof typeof scenarios;
export const networkScenarioNames = Object.keys(scenarios) as NetworkScenario[];

export type NetworkScenarioContext = ScenarioContext & {
  readonly clock: ScenarioContext["clock"] & {
    advance(milliseconds: number): number;
  };
};

/** Loads a baseline via HTTP. Each subsequent advance applies the next scripted phase at its observation time. */
export async function loadNetworkScenario(
  context: NetworkScenarioContext,
  name: NetworkScenario,
) {
  const scenario: Scenario = scenarios[name];
  const client = createScenarioClient(context);
  const baselineAt = context.clock.now();
  const tokens = new Map<string, string>();
  async function ingest(
    envelope: ScenarioObservation,
    disconnectionRecord?: DisconnectionReport,
  ): Promise<void> {
    let edgeToken = tokens.get(envelope.observerId);
    if (edgeToken === undefined) {
      ({ edgeToken } = await client.issueEdgeToken(envelope.observerId));
      tokens.set(envelope.observerId, edgeToken);
    }
    await client.ingest(edgeToken, envelope, disconnectionRecord);
  }
  async function load(
    envelopes: readonly ScenarioObservation[],
    observedAt: number,
  ): Promise<void> {
    for (const envelope of envelopes) {
      await ingest({ ...envelope, observedAt });
    }
  }
  await load(scenario.initial, baselineAt);
  let phase = 0;
  return {
    baselineAt,
    /** Appends an observation without replacing a scripted observer's credential. */
    ingest,
    async advance(): Promise<number | undefined> {
      const next = scenario.phases[phase];
      if (next === undefined) return undefined;
      const at = baselineAt + next.afterMs;
      context.clock.advance(Math.max(0, at - context.clock.now()));
      await load(next.envelopes, at);
      phase += 1;
      return at;
    },
  };
}

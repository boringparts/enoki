import type { LanInterface } from "@enoki/core";

import { lan, network } from "./network-fixtures.ts";
import type { ScenarioObservation } from "./scenario-client.ts";

const cidr = "192.168.10.0/24";
const routerIp = "192.168.10.1";
const routerMac = "02:00:00:10:00:01";
const nasIp = "192.168.10.20";
const nasMac = "02:00:00:10:00:20";
const guestMac = "02:00:00:10:00:31";
const peerIp = "192.168.10.50";
const peerMac = "02:00:00:10:00:50";
const witnesses: NonNullable<LanInterface["neighbors"]> = [
  [routerIp, routerMac],
  [nasIp, nasMac],
  [peerIp, peerMac],
];

/** Public seed declarations for the edge binary's reorder, retry, and identity journeys. */
export const standardHomeSamples = {
  reordered: {
    oldOffsetMs: 0,
    currentOffsetMs: 200,
    old: network(
      "replay-router",
      {
        anchors: ["fixture:replay-router"],
        globalAddresses: [{ address: "192.0.2.1", role: "owned" }],
      },
      { name: "Old router", envelopeId: "older", leaseMs: 1_000 },
    ),
    current: network(
      "replay-router",
      {
        anchors: ["fixture:replay-router"],
        globalAddresses: [{ address: "192.0.2.2", role: "owned" }],
      },
      { name: "Current router", envelopeId: "newer", leaseMs: 300 },
    ),
  },
  anchorUpgrade: {
    discoveredTitle: "living-room",
    enrolledTitle: "Living room",
    anchor: "tailnet:living-room",
    discovery: network(
      "home-router",
      {
        lanInterfaces: [
          lan(routerIp, cidr, {
            interface: "br-lan",
            mac: routerMac,
            neighbors: witnesses,
          }),
        ],
        neighbors: [
          {
            anchors: ["tailnet:living-room"],
            globalAddresses: ["100.64.0.50"],
            lanAddresses: [
              { interface: "br-lan", cidr, address: peerIp, mac: peerMac },
            ],
            attributes: {
              "overlay.dns_name": "living-room.enoki.example",
              "sys.name": "Untrusted name",
              "sys.role": "Untrusted role",
            },
          },
          {
            anchors: ["tailnet:remote-peer"],
            globalAddresses: ["100.64.0.60"],
            lanAddresses: [
              { interface: "br-lan", cidr, address: "192.168.10.60" },
            ],
            attributes: { "overlay.dns_name": "remote-peer.enoki.example" },
          },
        ],
      },
      { name: "Home router", role: "Gateway" },
    ),
    beforeAnchor: {
      observerId: "living-room-agent",
      envelopeId: "system-before-network",
      collectorId: "fixture:system",
      collectorVersion: "fixture-v1",
      output: { attributes: { "sys.hostname": "Living room" } },
    },
    self: network(
      "living-room-agent",
      {
        anchors: ["tailnet:living-room"],
        globalAddresses: [{ address: "100.64.0.50", role: "owned" }],
        lanInterfaces: [
          lan(peerIp, cidr, {
            mac: peerMac,
            gatewayIp: routerIp,
            neighbors: witnesses,
          }),
        ],
      },
      { name: "Living room", role: "Workstation" },
    ),
    sameNameAndAddress: network(
      "other-device",
      {
        anchors: ["fixture:other-device"],
        globalAddresses: [{ address: "100.64.0.50", role: "owned" }],
      },
      { name: "Living room", role: "Independent node" },
    ),
  },
};

function phoneProbe(
  envelopeId: string,
  reachable: boolean,
): ScenarioObservation {
  return {
    observerId: "home-router",
    envelopeId,
    collectorId: "fixture:phone-probe",
    collectorVersion: "fixture-v1",
    output: { attributes: { "probe.phone_reachable": reachable } },
  };
}

export const standardHome = {
  initial: [
    standardHomeSamples.anchorUpgrade.discovery,
    network(
      "home-nas",
      {
        lanInterfaces: [
          lan(nasIp, cidr, {
            mac: nasMac,
            gatewayIp: routerIp,
            neighbors: witnesses,
          }),
          lan(nasIp, cidr, {
            interface: "vhost0",
            mac: nasMac,
            gatewayIp: routerIp,
            neighbors: witnesses,
          }),
        ],
        hostedGuestMacs: [{ mac: guestMac, interface: "macvtap0" }],
      },
      { name: "Home NAS", role: "Storage" },
    ),
    network(
      "home-guest",
      {
        lanInterfaces: [
          lan("192.168.10.31", cidr, {
            mac: guestMac,
            gatewayIp: routerIp,
            neighbors: witnesses,
          }),
        ],
      },
      { name: "Home guest" },
    ),
    network(
      "roaming-phone",
      {
        lanInterfaces: [
          lan("192.168.50.10", "192.168.50.0/24", {
            gatewayIp: "192.168.50.1",
          }),
        ],
      },
      { name: "Roaming phone", lifecycle: "ephemeral", leaseMs: 30_000 },
    ),
    {
      observerId: "roaming-phone",
      envelopeId: "battery-baseline",
      collectorId: "fixture:battery",
      collectorVersion: "fixture-v1",
      output: {
        metrics: [
          { key: "battery.charge_pct", kind: "gauge", unit: "pct", value: 75 },
        ],
      },
    } satisfies ScenarioObservation,
    phoneProbe("probe-initial", true),
  ],
  phases: [
    { afterMs: 10_000, envelopes: [standardHomeSamples.anchorUpgrade.self] },
    { afterMs: 30_001, envelopes: [] },
    { afterMs: 31_000, envelopes: [phoneProbe("probe-failed", false)] },
  ],
};

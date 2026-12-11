import { z } from "zod";

export const observedAtSchema = z
  .number()
  .int()
  .min(-8_640_000_000_000_000)
  .max(8_640_000_000_000_000);

import { observerIdSchema } from "./edge-credentials.ts";

const ipv4 = z.ipv4();
const ipv6 = z.ipv6().refine((value) => !value.includes("%"));
export const ipAddressSchema = z
  .union([ipv4, ipv6])
  .transform((value) =>
    value.includes(":") ? formatIpv6(addressWords(value)) : value,
  );

const hostname = z
  .string()
  .regex(
    /^(?=.*[A-Za-z])(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.?$/u,
  )
  .transform((value) => value.toLowerCase().replace(/\.$/u, ""))
  .pipe(z.string().max(253));

export const networkAddressSchema = z.union([ipAddressSchema, hostname]);

const mac = z
  .string()
  .regex(/^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/iu)
  .transform((value) => value.toLowerCase())
  .refine(
    (value) =>
      value !== "00:00:00:00:00:00" &&
      (Number.parseInt(value.slice(0, 2), 16) & 1) === 0,
    "Expected a nonzero unicast MAC",
  );

function addressWords(value: string): number[] {
  if (!value.includes(":")) return value.split(".").map(Number);
  const lastColon = value.lastIndexOf(":");
  const suffix = value.slice(lastColon + 1);
  if (suffix.includes(".")) {
    const bytes = suffix.split(".").map(Number);
    const first = ((bytes[0] ?? 0) * 256 + (bytes[1] ?? 0)).toString(16);
    const second = ((bytes[2] ?? 0) * 256 + (bytes[3] ?? 0)).toString(16);
    value = `${value.slice(0, lastColon)}:${first}:${second}`;
  }
  const [head = "", tail] = value.split("::");
  const left = head === "" ? [] : head.split(":");
  if (tail === undefined) return left.map((word) => Number.parseInt(word, 16));
  const right = tail === "" ? [] : tail.split(":");
  return [
    ...left,
    ...Array<string>(8 - left.length - right.length).fill("0"),
    ...right,
  ].map((word) => Number.parseInt(word, 16));
}

function formatIpv6(words: readonly number[]): string {
  let start = 0;
  let length = 1;
  for (let index = 0; index < words.length; index += 1) {
    if (words[index] !== 0) continue;
    let end = index + 1;
    while (words[end] === 0) end += 1;
    if (end - index > length) {
      start = index;
      length = end - index;
    }
    index = end - 1;
  }
  const hex = words.map((word) => word.toString(16));
  return length === 1
    ? hex.join(":")
    : `${hex.slice(0, start).join(":")}::${hex.slice(start + length).join(":")}`;
}

const cidr = z.string().transform((value, context) => {
  const parts = value.split("/");
  const address = ipAddressSchema.safeParse(parts[0]);
  const prefix = Number(parts[1]);
  const v6 = address.success && address.data.includes(":");
  const wordBits = v6 ? 16 : 8;
  if (
    parts.length !== 2 ||
    !address.success ||
    !/^(?:0|[1-9]\d{0,2})$/u.test(parts[1] ?? "") ||
    prefix > (v6 ? 128 : 32)
  ) {
    context.addIssue({ code: "custom", message: "Invalid CIDR" });
    return z.NEVER;
  }
  const words = addressWords(address.data).map((word, index) => {
    const bits = Math.max(0, Math.min(wordBits, prefix - index * wordBits));
    return word & (((1 << bits) - 1) << (wordBits - bits));
  });
  const network = v6 ? formatIpv6(words) : words.join(".");
  return `${network}/${prefix}`;
});

export function isLinkLocal(address: string): boolean {
  return address.startsWith("169.254.") || /^fe[89ab][0-9a-f]:/u.test(address);
}

/** Tests an IP against a normalized observed subnet. Hostnames never match a subnet. */
export function isAddressInCidr(address: string, network: string): boolean {
  const [base = "", prefix] = network.split("/");
  if (address.includes(":") !== base.includes(":")) return false;
  if (!ipAddressSchema.safeParse(address).success) return false;
  const wordBits = address.includes(":") ? 16 : 8;
  const words = addressWords(address);
  return addressWords(base).every((word, index) => {
    const bits = Math.min(wordBits, Number(prefix) - index * wordBits);
    return (
      bits <= 0 ||
      (words[index] ?? 0) >> (wordBits - bits) === word >> (wordBits - bits)
    );
  });
}

// Classify normalized topology IPs. Explicit overlay claims and the original
// RFC documentation networks are admitted alongside globally reachable unicast.
function classifyIp(
  address: string,
): "global" | "overlay" | "local" | "unusable" {
  const words = addressWords(address);
  const [a = 0, b = 0, c = 0, d = 0] = words;
  if (words.length === 4) {
    if (
      a === 127 ||
      address === "0.0.0.0" ||
      isLinkLocal(address) ||
      (a >= 224 && a < 240) ||
      address === "255.255.255.255"
    )
      return "unusable";
    if (a === 100 && (b & 0xc0) === 64) return "overlay";
    if (
      a === 10 ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168) ||
      a === 0 ||
      a >= 240 ||
      (a === 198 && (b & 0xfe) === 18) ||
      (a === 192 && b === 0 && c === 0 && d !== 9 && d !== 10) ||
      (a === 192 && b === 88 && c === 99)
    )
      return "local";
    return "global";
  }
  if (
    address === "::" ||
    address === "::1" ||
    isLinkLocal(address) ||
    a >> 8 === 0xff
  )
    return "unusable";
  if (
    address.startsWith("::ffff:") &&
    words.slice(0, 5).every((word) => word === 0) &&
    words[5] === 0xffff
  ) {
    const [high = 0, low = 0] = words.slice(6);
    return classifyIp(
      [high >> 8, high & 255, low >> 8, low & 255].join("."),
    ) === "unusable"
      ? "unusable"
      : "local";
  }
  if (a === 0xfd7a && b === 0x115c && c === 0xa1e0) return "overlay";
  if (
    a === 0x64 &&
    b === 0xff9b &&
    words.slice(2, 6).every((word) => word === 0)
  )
    return "global";
  if (a === 0x2001 && b < 0x200) {
    return ["2001:1::1", "2001:1::2", "2001:1::3"].includes(address) ||
      b === 3 ||
      (b === 4 && c === 0x112) ||
      (b >= 0x20 && b <= 0x3f)
      ? "global"
      : "local";
  }
  return a >> 13 === 1 && a !== 0x2002 && !(a === 0x3fff && b < 0x1000)
    ? "global"
    : "local";
}

const topologyIp = ipAddressSchema.refine(
  (value) => classifyIp(value) !== "unusable",
  "Expected a usable topology IP",
);
const globalEndpoint = z.union([
  ipAddressSchema.refine((value) => {
    const kind = classifyIp(value);
    return kind === "global" || kind === "overlay";
  }, "Expected a global address or hostname"),
  hostname,
]);

const key = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_-]+)+$/u);
const interfaceName = z
  .string()
  .regex(/^[^\s/:\p{Cc}]+$/u)
  .refine((name) => {
    if (name === "." || name === ".." || !name.isWellFormed()) return false;
    // Linux reserves the sixteenth byte of IFNAMSIZ for the terminator.
    return encodeURIComponent(name).replace(/%[0-9A-F]{2}/gu, ".").length < 16;
  }, "Invalid interface name");
const anchor = z
  .string()
  .regex(/^[a-z][a-z0-9._-]*:[^\s\p{Cc}]+$/u)
  .max(256)
  .refine((value) => value.isWellFormed(), "Invalid identity anchor");
const opaqueId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\s\p{Cc}]+$/u);

export const attributeValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);
export type AttributeValue = z.infer<typeof attributeValueSchema>;
const attributes = z.record(key, attributeValueSchema);
const lanAddress = z
  .strictObject({
    interface: interfaceName,
    address: topologyIp,
    cidr,
    mac: mac.optional(),
  })
  .refine(({ address, cidr }) => isAddressInCidr(address, cidr), {
    path: ["address"],
    message: "Address must belong to the declared CIDR",
  });

const membershipPart = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u);
const networkMembership = z.strictObject({
  namespace: membershipPart,
  id: membershipPart,
});

export const topologyOutputSchema = z
  .strictObject({
    anchors: z.array(anchor).optional(),
    globalAddresses: z
      .array(
        z.strictObject({
          address: globalEndpoint,
          role: z.enum(["owned", "egress"]),
          interface: interfaceName.optional(),
        }),
      )
      .optional(),
    hostAddresses: z
      .array(
        z.strictObject({
          address: topologyIp,
          interface: interfaceName.optional(),
        }),
      )
      .optional(),
    lanInterfaces: z
      .array(
        lanAddress
          .safeExtend({
            bridge: z.boolean().optional(),
            networkMembership: networkMembership.optional(),
            gatewayIp: topologyIp.optional(),
            neighbors: z.array(z.tuple([topologyIp, mac])).optional(),
          })
          .superRefine((lan, context) => {
            if (
              lan.gatewayIp !== undefined &&
              lan.address.includes(":") !== lan.gatewayIp.includes(":")
            ) {
              context.addIssue({
                code: "custom",
                path: ["gatewayIp"],
                message: "Gateway IP family must match interface address",
              });
            }
            for (const [i, [ip]] of (lan.neighbors ?? []).entries()) {
              if (!isAddressInCidr(ip, lan.cidr))
                context.addIssue({
                  code: "custom",
                  path: ["neighbors", i, 0],
                  message: "Address must belong to the declared CIDR",
                });
            }
          }),
      )
      .optional(),
    neighbors: z
      .array(
        z.strictObject({
          anchors: z.array(anchor).min(1),
          globalAddresses: z.array(globalEndpoint).optional(),
          lanAddresses: z.array(lanAddress).optional(),
          name: z
            .string()
            .max(253)
            .regex(/^[^\r\n\u2028\u2029]+$/u)
            .refine((name) => name.trim() !== "")
            .optional(),
          contact: z
            .strictObject({
              active: z.boolean(),
              lastSeenAt: observedAtSchema.nonnegative().optional(),
            })
            .optional(),
        }),
      )
      .optional(),
    hostedGuestMacs: z
      .array(
        z.strictObject({
          mac,
          interface: interfaceName,
        }),
      )
      .optional(),
  })
  .superRefine((topology, context) => {
    const memberships = new Map<string, string>();
    for (const [i, port] of (topology.lanInterfaces ?? []).entries()) {
      if (port.networkMembership === undefined) continue;
      const { namespace, id } = port.networkMembership;
      const membership = JSON.stringify([namespace, id]);
      const previous = memberships.get(port.interface);
      if (previous !== undefined && previous !== membership) {
        context.addIssue({
          code: "custom",
          path: ["lanInterfaces", i, "networkMembership"],
          message: "Conflicting network memberships on one interface",
        });
      }
      memberships.set(port.interface, membership);
    }
    const roles = new Map<string, "owned" | "egress">();
    for (const [i, { address, role }] of (
      topology.globalAddresses ?? []
    ).entries()) {
      const previous = roles.get(address);
      if (previous !== undefined && role !== previous)
        context.addIssue({
          code: "custom",
          path: ["globalAddresses", i, "role"],
          message: "Address cannot be both owned and egress",
        });
      roles.set(address, role);
    }
    for (const [i, { address }] of (topology.hostAddresses ?? []).entries()) {
      if (roles.get(address) === "owned")
        context.addIssue({
          code: "custom",
          path: ["hostAddresses", i, "address"],
          message: "Address is already owned globally",
        });
    }
  });

export const metricUnitSchema = z.enum([
  "bytes",
  "bps",
  "s",
  "ms",
  "pct",
  "count",
  "celsius",
  "watts",
  "volts",
]);
export type MetricUnit = z.infer<typeof metricUnitSchema>;
export const metricSampleSchema = z.strictObject({
  key,
  kind: z.enum(["gauge", "counter"]),
  value: z.number(),
  unit: metricUnitSchema,
});
export type MetricSample = z.infer<typeof metricSampleSchema>;
export const collectorOutputSchema = z.strictObject({
  topology: topologyOutputSchema.optional(),
  attributes: attributes.optional(),
  metrics: z
    .array(metricSampleSchema)
    .superRefine((metrics, context) => {
      const keys = new Set<string>();
      for (const [i, metric] of metrics.entries()) {
        if (keys.has(metric.key))
          context.addIssue({
            code: "custom",
            path: [i, "key"],
            message: "Duplicate metric key",
          });
        keys.add(metric.key);
        if (metric.kind === "counter" && metric.value < 0)
          context.addIssue({
            code: "custom",
            path: [i, "value"],
            message: "Counter must be nonnegative",
          });
      }
    })
    .optional(),
});
export type TopologyOutput = z.infer<typeof topologyOutputSchema>;
export type CollectorOutput = z.infer<typeof collectorOutputSchema>;
export type LanInterface = NonNullable<TopologyOutput["lanInterfaces"]>[number];

export const provenanceSchema = z.object({
  observerId: z.string(),
  collectorId: z.string(),
  collectorVersion: z.string(),
  observedAt: z.number(),
});
export type Provenance = z.infer<typeof provenanceSchema>;

export const observationEnvelopeSchema = z
  .strictObject({
    observerId: observerIdSchema,
    envelopeId: opaqueId,
    collectorId: opaqueId,
    collectorVersion: opaqueId,
    observedAt: observedAtSchema,
    /** Collector freshness window. Every envelope carries it, including pure attributes and metrics. */
    leaseMs: z.number().int().positive(),
    output: collectorOutputSchema,
  })
  .superRefine((value, context) => {
    for (const [index, neighbor] of (
      value.output.topology?.neighbors ?? []
    ).entries()) {
      const lastSeenAt = neighbor.contact?.lastSeenAt;
      if (lastSeenAt !== undefined && lastSeenAt > value.observedAt) {
        context.addIssue({
          code: "custom",
          path: [
            "output",
            "topology",
            "neighbors",
            index,
            "contact",
            "lastSeenAt",
          ],
          message: "Neighbor contact cannot be later than the observation",
        });
      }
    }
    if (!observedAtSchema.safeParse(value.observedAt + value.leaseMs).success) {
      context.addIssue({
        code: "custom",
        path: ["leaseMs"],
        message: "Envelope needs a finite lease",
      });
    }
  });
/** An immutable collector output. Times and lease durations are in milliseconds. */
export type ObservationEnvelope = z.infer<typeof observationEnvelopeSchema>;

export const disconnectionReportSchema = z
  .strictObject({
    startedAt: observedAtSchema,
    recoveredAt: observedAtSchema,
    frozenSnapshot: z.record(z.string(), z.json()),
  })
  .refine(({ startedAt, recoveredAt }) => startedAt <= recoveredAt, {
    path: ["recoveredAt"],
    message: "Recovery cannot precede disconnection",
  });
export type DisconnectionReport = z.infer<typeof disconnectionReportSchema>;

export const disconnectionRecordSchema = disconnectionReportSchema.safeExtend({
  kind: z.literal("disconnectionRecord"),
  observedAt: z.number(),
  observerId: z.string(),
  nodeId: z.string().optional(),
});
export type DisconnectionRecord = z.infer<typeof disconnectionRecordSchema>;

/** Lightweight statistics that let collections describe a frozen snapshot without loading it. */
export const disconnectionSnapshotSummarySchema = z.object({
  /** UTF-8 byte length of the stored snapshot JSON. */
  bytes: z.number().int().nonnegative(),
  /** Number of recent diagnostic entries preserved in the snapshot. */
  entries: z.number().int().nonnegative(),
});
export type DisconnectionSnapshotSummary = z.infer<
  typeof disconnectionSnapshotSummarySchema
>;

/**
 * Disconnection metadata returned by collection and node surfaces. The frozen
 * snapshot itself is available only from the single-event timeline endpoint.
 */
export const disconnectionRecordSummarySchema = z.object({
  kind: z.literal("disconnectionRecord"),
  observedAt: z.number(),
  observerId: z.string(),
  nodeId: z.string().optional(),
  startedAt: observedAtSchema,
  recoveredAt: observedAtSchema,
  eventRef: z.string(),
  snapshotSummary: disconnectionSnapshotSummarySchema,
});
export type DisconnectionRecordSummary = z.infer<
  typeof disconnectionRecordSummarySchema
>;

/** A reconnect upload preserves individual envelope IDs and observation times. */
export const observationBatchSchema = z
  .strictObject({
    envelopes: z.array(observationEnvelopeSchema),
    disconnectionRecord: disconnectionReportSchema.optional(),
  })
  .refine(
    ({ envelopes, disconnectionRecord }) =>
      envelopes.length > 0 || disconnectionRecord !== undefined,
  );

export function hasTopology(output: TopologyOutput): boolean {
  return Object.values(output).some((entries) => (entries?.length ?? 0) > 0);
}

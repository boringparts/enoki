import { z } from "zod";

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
  .max(254)
  .regex(
    /^(?=.*[a-z])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.?$/iu,
  )
  .transform((value) => value.toLowerCase().replace(/\.$/u, ""));

export const networkAddressSchema = z.union([ipAddressSchema, hostname]);

const mac = z
  .string()
  .regex(/^(?:[a-f0-9]{2}:){5}[a-f0-9]{2}$/iu)
  .transform((value) => value.toLowerCase());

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
    !/^\d{1,3}$/u.test(parts[1] ?? "") ||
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

const key = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_-]+)+$/u);
const interfaceName = z
  .string()
  .regex(/^[^\s/:\p{Cc}]+$/u)
  .max(64);
const anchor = z
  .string()
  .regex(/^[a-z][a-z0-9._-]*:[^\s\p{Cc}]+$/u)
  .max(256);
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
const lanAddress = z.strictObject({
  interface: interfaceName,
  address: ipAddressSchema,
  cidr,
  mac: mac.optional(),
});

export const topologyOutputSchema = z.strictObject({
  anchors: z.array(anchor).optional(),
  globalAddresses: z
    .array(
      z.strictObject({
        address: networkAddressSchema,
        role: z.enum(["owned", "egress"]),
        interface: interfaceName.optional(),
      }),
    )
    .optional(),
  lanInterfaces: z
    .array(
      lanAddress.extend({
        gatewayIp: ipAddressSchema.optional(),
        neighbors: z.array(z.tuple([ipAddressSchema, mac])).optional(),
      }),
    )
    .optional(),
  neighbors: z
    .array(
      z.strictObject({
        anchors: z.array(anchor).min(1),
        globalAddresses: z
          .array(z.union([ipAddressSchema, hostname]))
          .optional(),
        lanAddresses: z.array(lanAddress).optional(),
        attributes: attributes.optional(),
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
  metrics: z.array(metricSampleSchema).optional(),
});
export type TopologyOutput = z.infer<typeof topologyOutputSchema>;
export type CollectorOutput = z.infer<typeof collectorOutputSchema>;
export type LanInterface = NonNullable<TopologyOutput["lanInterfaces"]>[number];

export const observedAtSchema = z
  .number()
  .int()
  .min(-8_640_000_000_000_000)
  .max(8_640_000_000_000_000);

export const observationEnvelopeSchema = z
  .strictObject({
    observerId: observerIdSchema,
    envelopeId: opaqueId,
    collectorId: opaqueId,
    collectorVersion: opaqueId,
    observedAt: observedAtSchema,
    leaseMs: z.number().int().positive().optional(),
    output: collectorOutputSchema,
  })
  .superRefine((value, context) => {
    if (
      value.output.topology !== undefined &&
      (value.leaseMs === undefined ||
        !observedAtSchema.safeParse(value.observedAt + value.leaseMs).success)
    ) {
      context.addIssue({
        code: "custom",
        path: ["leaseMs"],
        message: "Topology needs a finite lease",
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

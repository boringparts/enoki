import type { AttributeValue } from "./observation-envelope.ts";

/** A collector's topology is effective until its lease expires or a successor supersedes it. */
export function planTopologyLease(
  observedAt: number,
  leaseMs: number,
  previousValidTo?: number,
  nextObservedAt?: number,
): { validTo: number; closePreviousAt?: number } {
  return {
    validTo: Math.min(observedAt + leaseMs, nextObservedAt ?? Infinity),
    ...(previousValidTo !== undefined && previousValidTo > observedAt
      ? { closePreviousAt: observedAt }
      : {}),
  };
}

/** Topology leases are half-open in observation time. */
export function topologyLeaseContains(
  { observedAt, validTo }: { observedAt: number; validTo: number },
  at: number,
): boolean {
  return observedAt <= at && at < validTo;
}

export type AttributeConfirmation = {
  value: AttributeValue;
  observedAt: number;
};
export type StampedAttribute = {
  value: AttributeValue;
  previousValue?: AttributeValue;
  firstMs: number;
  lastConfirmedMs: number;
};

function advanceAttribute(
  current: StampedAttribute | undefined,
  { value, observedAt }: AttributeConfirmation,
) {
  if (current?.value === value)
    return {
      kind: "confirm",
      revision: { ...current, lastConfirmedMs: observedAt },
    } as const;
  return {
    kind: "revise",
    revision: {
      value,
      ...(current === undefined ? {} : { previousValue: current.value }),
      firstMs: observedAt,
      lastConfirmedMs: observedAt,
    },
  } as const;
}

/** An in-order confirmation advances the stamps; late or same-time observations require replay. */
export function planAttributeConfirmation(
  current: StampedAttribute | undefined,
  confirmation: AttributeConfirmation,
) {
  if (
    current !== undefined &&
    confirmation.observedAt <= current.lastConfirmedMs
  )
    return { kind: "replay" } as const;
  return advanceAttribute(current, confirmation);
}

/** Rebuilds revisions from observation order, keeping the last declaration at each timestamp. */
export function replayAttributeConfirmations(
  confirmations: readonly AttributeConfirmation[],
): StampedAttribute[] {
  const revisions: StampedAttribute[] = [];
  for (const [index, confirmation] of confirmations.entries()) {
    if (confirmations[index + 1]?.observedAt === confirmation.observedAt)
      continue;
    const result = advanceAttribute(revisions.at(-1), confirmation);
    if (result.kind === "confirm")
      revisions[revisions.length - 1] = result.revision;
    else revisions.push(result.revision);
  }
  return revisions;
}

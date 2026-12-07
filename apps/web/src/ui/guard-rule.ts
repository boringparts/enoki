import {
  BUILTIN_ALERTS_BY_ID,
  type AlertDefinitionResponse,
  type ProbeDefinitionResponse,
} from "@enoki/core";

import {
  readAlertDefinition,
  readProbeDefinition,
  SurfaceRequestError,
} from "../state/api.ts";

export type GuardRuleTarget =
  | {
      kind: "alert";
      alertId: string;
      alertKey: string;
      alertKind: "builtin" | "custom";
      description?: string | undefined;
    }
  | {
      kind: "probe";
      probeId: string;
    }
  | {
      kind: "unknown";
      ruleId: string;
    };

export type LoadedGuardRule =
  | { kind: "probe"; definition: ProbeDefinitionResponse }
  | { kind: "alert"; definition: AlertDefinitionResponse };

function extractRuleId(rawId: string, prefix: "alerts/" | "probes/"): string {
  const trimmed = rawId.slice(prefix.length);
  return trimmed.endsWith(".ts") ? trimmed.slice(0, -".ts".length) : trimmed;
}

/** Classifies a case resolution rule identifier into an explicit alert, probe, or ambiguous bare ID. */
export function resolveGuardRuleTarget(rawId: string): GuardRuleTarget {
  if (rawId.startsWith("builtin:")) {
    return {
      kind: "alert",
      alertId: rawId,
      alertKey: rawId,
      alertKind: "builtin",
      description: BUILTIN_ALERTS_BY_ID.get(rawId)?.description,
    };
  }
  if (rawId.startsWith("alerts/")) {
    const alertId = extractRuleId(rawId, "alerts/");
    return {
      kind: "alert",
      alertId,
      alertKey: `alerts/${alertId}.ts`,
      alertKind: "custom",
    };
  }
  if (rawId.startsWith("probes/")) {
    return {
      kind: "probe",
      probeId: extractRuleId(rawId, "probes/"),
    };
  }
  return { kind: "unknown", ruleId: rawId };
}

/**
 * Resolves a bare case rule identifier by querying probe definitions first and
 * falling back to alert definitions only when the probe endpoint responds 404.
 */
export async function readUnknownGuardRule(
  ruleId: string,
  at: number | undefined,
  signal: AbortSignal,
): Promise<LoadedGuardRule> {
  try {
    const definition = await readProbeDefinition(ruleId, at, signal);
    return { kind: "probe", definition };
  } catch (error) {
    if (error instanceof SurfaceRequestError && error.status === 404) {
      const definition = await readAlertDefinition(ruleId, at, signal);
      return { kind: "alert", definition };
    }
    throw error;
  }
}

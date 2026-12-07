import type { RuleDependencies } from "@enoki/core";
import type { RuleActivation } from "@enoki/db";
import {
  createAlertRunner,
  createCheckRunner,
  createLensRunner,
  createNotificationPolicyRunner,
  createProbeRunner,
  detectRuleDependencies,
} from "@enoki/engine";

const cacheLimit = 512;

function cached<T>(cache: Map<string, T>, key: string, create: () => T): T {
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const value = create();
  cache.set(key, value);
  if (cache.size > cacheLimit) cache.delete(cache.keys().next().value!);
  return value;
}

const checkRunners = new Map<string, ReturnType<typeof createCheckRunner>>();
const alertRunners = new Map<string, ReturnType<typeof createAlertRunner>>();
const probeRunners = new Map<string, ReturnType<typeof createProbeRunner>>();
const lensRunners = new Map<string, ReturnType<typeof createLensRunner>>();
const policyRunners = new Map<
  string,
  ReturnType<typeof createNotificationPolicyRunner>
>();
const dependencyCache = new Map<string, RuleDependencies>();

type RuleSource = Pick<RuleActivation, "hash" | "javascript">;

/**
 * Reuses runner artifacts across requests. The key is the SHA-256 of the rule
 * source, so an unchanged rule keeps one compiled script and frozen context
 * regardless of which read path evaluates it.
 */
export function checkRunnerFor(rule: RuleSource) {
  return cached(checkRunners, rule.hash, () =>
    createCheckRunner(rule.javascript),
  );
}

export function alertRunnerFor(rule: RuleSource) {
  return cached(alertRunners, rule.hash, () =>
    createAlertRunner(rule.javascript),
  );
}

export function probeRunnerFor(rule: RuleSource) {
  return cached(probeRunners, rule.hash, () =>
    createProbeRunner(rule.javascript),
  );
}

export function lensRunnerFor(rule: RuleSource) {
  return cached(lensRunners, rule.hash, () =>
    createLensRunner(rule.javascript),
  );
}

export function notificationPolicyRunnerFor(rule: RuleSource) {
  return cached(policyRunners, rule.hash, () =>
    createNotificationPolicyRunner(rule.javascript),
  );
}

/** Returns compiled dependency flags, falling back to the source for older rows. */
export function lensDependencies(rule: {
  readonly hash: string;
  readonly source: string;
  readonly binding: { readonly dependencies?: RuleDependencies };
}): RuleDependencies {
  if (rule.binding.dependencies !== undefined) return rule.binding.dependencies;
  return cached(dependencyCache, rule.hash, () =>
    detectRuleDependencies(rule.source),
  );
}

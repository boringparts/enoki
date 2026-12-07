import {
  notificationPolicyDecisionSchema,
  semanticUnitKinds,
  type AlertKind,
  type AlertScope,
  type AlertSeverity,
  type AlertState,
  type AlertTransitionCause,
  type AttributeValue,
  type NodeIndicator,
  type NotificationPolicyDecision,
  type ProgrammaticReading,
  type SemanticUnitKind,
} from "@enoki/core";

import type { AlertProbeSnapshot } from "./alert-runner.ts";
import type { LensAlertSnapshot } from "./lens-runner.ts";
import {
  createRuleScript,
  ruleStepBudget,
  type RuleExecution,
} from "./rule-vm.ts";

export type NotificationPolicyNode = {
  readonly id: string;
  readonly title: string;
  readonly onlineState: "up" | "asleep" | "offline" | "unmanaged";
  readonly nodeIndicator: NodeIndicator;
  readonly attributes: Readonly<Record<string, AttributeValue>>;
  readonly alerts: readonly LensAlertSnapshot[];
};

export type NotificationPolicyEventInput = {
  readonly eventId: string;
  readonly observedAt: number;
  readonly action: "open" | "escalate" | "deescalate" | "recover";
  readonly alertKey: string;
  readonly alertId: string;
  readonly alertKind: AlertKind;
  readonly scope: AlertScope;
  readonly title: string;
  readonly severity: AlertSeverity;
  readonly fromState: AlertState;
  readonly toState: AlertState;
  readonly cause: AlertTransitionCause;
  readonly subjectNodeId?: string;
  readonly subjectTitle?: string;
  readonly reading?: ProgrammaticReading;
  readonly activeSince?: number;
};

export type NotificationPolicyInvocation = {
  readonly at: number;
  readonly event: NotificationPolicyEventInput;
  readonly self?: NotificationPolicyNode;
  readonly nodes: Readonly<Record<string, NotificationPolicyNode>>;
  readonly allNodes: readonly NotificationPolicyNode[];
  readonly alerts?: readonly LensAlertSnapshot[];
  readonly probes?: readonly AlertProbeSnapshot[];
  readonly registeredSinks: readonly string[];
};

export type NotificationPolicyOptions = {
  /** Deterministic sandbox step ceiling. Defaults to `ruleStepBudget(allNodes.length)`. */
  readonly stepBudget?: number;
  /** Optional outer wall-clock safety limit override in milliseconds. */
  readonly wallClockLimitMs?: number;
};

type InternalInvocation = {
  readonly at: number;
  readonly context?: Omit<NotificationPolicyInvocation, "at">;
  readonly unitKinds?: readonly SemanticUnitKind[];
};

function policyProgram(
  program: (exports: Record<string, unknown>) => void,
  { at, context, unitKinds = [] }: InternalInvocation,
): unknown {
  const exports = Object.create(null) as Record<string, unknown>;
  program(exports);
  const definition = exports.default;
  if (
    typeof definition !== "object" ||
    definition === null ||
    Object.getPrototypeOf(definition) !== Object.prototype
  ) {
    throw new Error(
      "notifications.ts must default-export a policy definition object.",
    );
  }
  for (const key of Reflect.ownKeys(definition)) {
    if (
      key !== "route" ||
      !("value" in (Object.getOwnPropertyDescriptor(definition, key) ?? {}))
    ) {
      throw new Error(
        `Unexpected or non-static notification policy field: ${String(key)}.`,
      );
    }
  }
  const route = Object.getOwnPropertyDescriptor(definition, "route")?.value;
  if (
    typeof route !== "function" ||
    Object.prototype.toString.call(route) !== "[object Function]"
  ) {
    throw new Error(
      "notifications.ts must define a synchronous route(ctx) method.",
    );
  }
  if (context === undefined) return true;

  function isPlainObject(value: unknown): value is Record<string, unknown> {
    return (
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      (Object.getPrototypeOf(value) === Object.prototype ||
        Object.getPrototypeOf(value) === null)
    );
  }
  function assertOwnKeys(
    target: Record<string, unknown>,
    allowed: readonly string[],
    label: string,
  ): void {
    for (const key of Reflect.ownKeys(target)) {
      if (typeof key !== "string") {
        throw new Error(`Unexpected symbol key in ${label}.`);
      }
      const desc = Object.getOwnPropertyDescriptor(target, key);
      if (desc === undefined || !("value" in desc)) {
        throw new Error(`Non-static property "${key}" in ${label}.`);
      }
      if (!allowed.includes(key)) {
        throw new Error(`Unexpected ${label} field: ${key}.`);
      }
    }
  }
  function validateUnit(unit: unknown, label: string): void {
    if (!isPlainObject(unit)) {
      throw new Error(`Invalid UnitFormat in ${label}.`);
    }
    const kind = Object.getOwnPropertyDescriptor(unit, "kind")?.value;
    if (unitKinds.some((preset) => preset === kind)) {
      assertOwnKeys(unit, ["kind"], `${label} unit`);
      return;
    }
    if (kind !== "custom") {
      throw new Error(`Invalid UnitFormat kind in ${label}.`);
    }
    if ("suffix" in unit) {
      assertOwnKeys(unit, ["kind", "suffix"], `${label} unit`);
      if (typeof unit.suffix !== "string" || unit.suffix.trim().length === 0) {
        throw new Error(
          `UnitFormat suffix in ${label} must be a non-blank string.`,
        );
      }
      return;
    }
    if ("base" in unit || "units" in unit) {
      assertOwnKeys(unit, ["kind", "base", "units"], `${label} unit`);
      if (
        typeof unit.base !== "number" ||
        !Number.isFinite(unit.base) ||
        unit.base <= 1
      ) {
        throw new Error(
          `UnitFormat base in ${label} must be a finite number greater than 1.`,
        );
      }
      if (
        !Array.isArray(unit.units) ||
        unit.units.length === 0 ||
        [...unit.units].some((entry) => typeof entry !== "string")
      ) {
        throw new Error(
          `UnitFormat units in ${label} must be a non-empty string array.`,
        );
      }
      return;
    }
    if ("steps" in unit) {
      assertOwnKeys(unit, ["kind", "steps"], `${label} unit`);
      if (!Array.isArray(unit.steps) || unit.steps.length === 0) {
        throw new Error(
          `UnitFormat steps in ${label} must be a non-empty array.`,
        );
      }
      let previous = 0;
      for (const step of unit.steps) {
        if (
          !Array.isArray(step) ||
          step.length !== 2 ||
          typeof step[0] !== "number" ||
          !Number.isFinite(step[0]) ||
          step[0] <= 0 ||
          step[0] <= previous ||
          typeof step[1] !== "string"
        ) {
          throw new Error(
            `UnitFormat steps in ${label} must contain strictly increasing positive thresholds.`,
          );
        }
        previous = step[0];
      }
      return;
    }
    throw new Error(`Invalid UnitFormat object in ${label}.`);
  }
  function cloneFrozenReading(
    reading: ProgrammaticReading | undefined,
  ): ProgrammaticReading | undefined {
    if (reading === undefined) return undefined;
    if ("unit" in reading && reading.unit !== undefined) {
      const unit = reading.unit;
      if (unit.kind === "custom") {
        if ("base" in unit) {
          return Object.freeze({
            value: reading.value,
            unit: Object.freeze({
              kind: "custom",
              base: unit.base,
              units: Object.freeze([...unit.units]),
            }),
          }) as ProgrammaticReading;
        }
        if ("steps" in unit) {
          return Object.freeze({
            value: reading.value,
            unit: Object.freeze({
              kind: "custom",
              steps: Object.freeze(
                unit.steps.map((step) => Object.freeze([...step])),
              ),
            }),
          }) as ProgrammaticReading;
        }
        return Object.freeze({
          value: reading.value,
          unit: Object.freeze({ ...unit }),
        }) as ProgrammaticReading;
      }
      return Object.freeze({
        value: reading.value,
        unit: Object.freeze({ kind: unit.kind }),
      }) as ProgrammaticReading;
    }
    return Object.freeze({ value: reading.value }) as ProgrammaticReading;
  }
  function freezeAlert(alert: LensAlertSnapshot) {
    const reading = cloneFrozenReading(alert.reading);
    return Object.freeze({
      alertKey: alert.alertKey,
      alertId: alert.alertId,
      kind: alert.kind,
      scope: alert.scope,
      title: alert.title,
      severity: alert.severity,
      ...(alert.subjectNodeId === undefined
        ? {}
        : { subjectNodeId: alert.subjectNodeId }),
      ...(reading === undefined ? {} : { reading }),
      activeSince: alert.activeSince,
    });
  }
  function freezeProbe(snapshot: AlertProbeSnapshot) {
    const reading = cloneFrozenReading(snapshot.reading);
    return Object.freeze({
      id: snapshot.id,
      name: snapshot.name,
      sourceId: snapshot.sourceId,
      ...(snapshot.targetId === undefined
        ? {}
        : { targetId: snapshot.targetId }),
      ownerNodeId: snapshot.ownerNodeId,
      status: snapshot.status,
      state: snapshot.state,
      ...(reading === undefined ? {} : { reading }),
      consecutiveFailures: snapshot.consecutiveFailures,
      availability: snapshot.availability,
    });
  }
  function freezeNode(node: NotificationPolicyNode) {
    const nodeAlerts = Object.freeze(node.alerts.map(freezeAlert));
    const attrs = Object.freeze({ ...node.attributes });
    return Object.freeze({
      id: node.id,
      title: node.title,
      onlineState: node.onlineState,
      nodeIndicator: node.nodeIndicator,
      alerts: () => nodeAlerts,
      attr(key: string) {
        if (typeof key !== "string") {
          throw new Error("An attribute key must be a string.");
        }
        return Object.hasOwn(attrs, key) ? attrs[key] : undefined;
      },
    });
  }

  const frozenEventReading = cloneFrozenReading(context.event.reading);
  const frozenEvent = Object.freeze({
    eventId: context.event.eventId,
    observedAt: context.event.observedAt,
    action: context.event.action,
    alertKey: context.event.alertKey,
    alertId: context.event.alertId,
    alertKind: context.event.alertKind,
    scope: context.event.scope,
    title: context.event.title,
    severity: context.event.severity,
    fromState: context.event.fromState,
    toState: context.event.toState,
    cause: context.event.cause,
    ...(context.event.subjectNodeId === undefined
      ? {}
      : { subjectNodeId: context.event.subjectNodeId }),
    ...(context.event.subjectTitle === undefined
      ? {}
      : { subjectTitle: context.event.subjectTitle }),
    ...(frozenEventReading === undefined
      ? {}
      : { reading: frozenEventReading }),
    ...(context.event.activeSince === undefined
      ? {}
      : { activeSince: context.event.activeSince }),
  });

  const nodeReadersById = new Map<string, ReturnType<typeof freezeNode>>();
  const allNodeReaders: ReturnType<typeof freezeNode>[] = [];
  for (const node of context.allNodes) {
    const reader = freezeNode(node);
    nodeReadersById.set(node.id, reader);
    allNodeReaders.push(reader);
  }
  const frozenNodeList = Object.freeze(allNodeReaders);
  const frozenAlerts = Object.freeze((context.alerts ?? []).map(freezeAlert));
  const frozenProbes = Object.freeze((context.probes ?? []).map(freezeProbe));
  const probeById = new Map(frozenProbes.map((p) => [p.id, p]));
  const selfReader =
    context.self === undefined
      ? undefined
      : (nodeReadersById.get(context.self.id) ?? freezeNode(context.self));

  const units = Object.freeze({
    ...Object.fromEntries(
      unitKinds.map((kind) => [kind, Object.freeze({ kind })]),
    ),
    custom(spec: unknown) {
      if (!isPlainObject(spec)) {
        throw new Error("A custom unit requires a specification object.");
      }
      assertOwnKeys(spec, ["suffix", "base", "units", "steps"], "custom unit");
      const unit: Record<string, unknown> = { ...spec, kind: "custom" };
      validateUnit(unit, "custom unit");
      if (typeof unit.suffix === "string") unit.suffix = unit.suffix.trim();
      if (Array.isArray(unit.units)) {
        unit.units = Object.freeze([...unit.units]);
      }
      if (Array.isArray(unit.steps)) {
        unit.steps = Object.freeze(
          unit.steps.map((step: unknown[]) => Object.freeze([...step])),
        );
      }
      return Object.freeze(unit);
    },
  });

  const suppressedTokens = new WeakSet<object>();
  let suppressedReason: string | undefined;

  const ctx = Object.freeze({
    at: new Date(at).toISOString(),
    event: frozenEvent,
    ...(selfReader === undefined ? {} : { self: selfReader }),
    units,
    node(ref: string) {
      if (typeof ref !== "string" || !Object.hasOwn(context.nodes, ref)) {
        throw new Error(`Unknown or ambiguous node reference: ${String(ref)}.`);
      }
      const resolved = context.nodes[ref]!;
      return nodeReadersById.get(resolved.id) ?? freezeNode(resolved);
    },
    nodes: () => frozenNodeList,
    alerts: () => frozenAlerts,
    probe(id: string) {
      if (typeof id !== "string") {
        throw new Error("A probe id must be a string.");
      }
      return probeById.get(id);
    },
    probes: () => frozenProbes,
    suppress(reason: string) {
      if (
        typeof reason !== "string" ||
        /[\r\n]/u.test(reason) ||
        reason.trim().length === 0
      ) {
        throw new Error(
          "Suppression reason must be a non-blank single-line string.",
        );
      }
      suppressedReason = reason.trim();
      const token = Object.freeze({});
      suppressedTokens.add(token);
      return token;
    },
  });

  const rawResult = Reflect.apply(route, undefined, [ctx]);
  if (suppressedReason !== undefined) {
    if (
      rawResult !== undefined &&
      (typeof rawResult !== "object" ||
        rawResult === null ||
        !suppressedTokens.has(rawResult))
    ) {
      throw new Error(
        "Notification policy cannot both suppress an event and return a routing decision.",
      );
    }
    return Object.freeze({ kind: "suppress", reason: suppressedReason });
  }
  if (rawResult === undefined) {
    return Object.freeze({ kind: "route", sinks: Object.freeze([]) });
  }
  if (!isPlainObject(rawResult)) {
    throw new Error(
      "Notification policy route(ctx) must return { sinks, repeatMinutes? }, ctx.suppress(reason), or void.",
    );
  }
  assertOwnKeys(rawResult, ["sinks", "repeatMinutes"], "policy decision");
  const sinksRaw = Object.getOwnPropertyDescriptor(rawResult, "sinks")?.value;
  if (!Array.isArray(sinksRaw)) {
    throw new Error("Notification policy decision requires a sinks array.");
  }
  const registered = new Set(context.registeredSinks);
  const deduplicated: string[] = [];
  const seenSinks = new Set<string>();
  for (const sink of sinksRaw) {
    if (typeof sink !== "string") {
      throw new Error("Notification sink name must be a string.");
    }
    if (!registered.has(sink)) {
      throw new Error(`Unknown notification sink: ${sink}.`);
    }
    if (!seenSinks.has(sink)) {
      seenSinks.add(sink);
      deduplicated.push(sink);
    }
  }
  const repeatMinutes = Object.getOwnPropertyDescriptor(
    rawResult,
    "repeatMinutes",
  )?.value;
  if (
    repeatMinutes !== undefined &&
    (typeof repeatMinutes !== "number" ||
      !Number.isFinite(repeatMinutes) ||
      repeatMinutes <= 0)
  ) {
    throw new Error(
      "Notification policy repeatMinutes must be a positive finite number.",
    );
  }
  return Object.freeze({
    kind: "route",
    sinks: Object.freeze(deduplicated),
    ...(repeatMinutes === undefined ? {} : { repeatMinutes }),
  });
}

/**
 * Creates a deterministic sandbox runner for `notifications.ts` that reuses the
 * shared pre-frozen V8 context and linear step budget with zero nested sandboxes.
 */
export function createNotificationPolicyRunner(javascript: string) {
  const run = createRuleScript(javascript, policyProgram);
  return {
    validate(at: number): RuleExecution<true> {
      const execution = run({ at });
      if (!execution.ok) return execution;
      return {
        ok: true,
        value: true,
        measurement: execution.measurement,
      };
    },
    evaluate(
      { at, ...context }: NotificationPolicyInvocation,
      options: NotificationPolicyOptions = {},
    ): RuleExecution<NotificationPolicyDecision> {
      const invocation: InternalInvocation = {
        at,
        context,
        unitKinds: semanticUnitKinds,
      };
      const execution = run({
        ...invocation,
        stepBudget:
          options.stepBudget ?? ruleStepBudget(context.allNodes.length),
        ...(options.wallClockLimitMs === undefined
          ? {}
          : { wallClockLimitMs: options.wallClockLimitMs }),
      });
      if (!execution.ok) return execution;
      const parsed = notificationPolicyDecisionSchema.safeParse(
        execution.value,
      );
      if (!parsed.success) {
        return {
          ok: false,
          error: new Error(
            `Invalid notification policy decision: ${parsed.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; ")}`,
          ),
          errorCode: "rule_failed",
          measurement: execution.measurement,
        };
      }
      return {
        ok: true,
        value: parsed.data,
        measurement: execution.measurement,
      };
    },
  };
}

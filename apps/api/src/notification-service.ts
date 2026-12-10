import {
  deriveNodeIndicator,
  extractMailboxAddress,
  formatUnitValue,
  notificationPolicyPath,
  type ActiveAlert,
  type AlertKind,
  type AlertScope,
  type AlertSeverity,
  type AlertState,
  type AlertTransitionCause,
  type AlertTransitionEvent,
  type NodeIndicator,
  type NotificationAction,
  type NotificationPolicyDecision,
  type NotificationSinkConfig,
  type NotificationSinkName,
  type NotificationWebhookPayload,
  type ProgrammaticReading,
} from "@enoki/core";
import type {
  CenterDatabase,
  NotificationOutboxEntry,
  NotificationPolicyActivation,
} from "@enoki/db";
import type {
  AlertProbeSnapshot,
  LensAlertSnapshot,
  NotificationPolicyEventInput,
  NotificationPolicyInvocation,
  NotificationPolicyNode,
} from "@enoki/engine";

import type { AlertService } from "./alert-service.ts";
import { toEngineProbeSnapshots } from "./alert-service.ts";
import type { LensPreloadedLayers } from "./lens-data.ts";
import type { Clock, Observability } from "./observability.ts";
import type { ProbeService } from "./probe-service.ts";
import { observationFrame, type ObservationFrame } from "./rule-data.ts";
import { notificationPolicyRunnerFor } from "./rule-runners.ts";
import { sendSmtpMail, type SmtpMail } from "./smtp-client.ts";
import { sendWebhook, type WebhookDelivery } from "./webhook-client.ts";

const outboxScope = { category: "outbox", key: "outbox" } as const;
const baseBackoffMs = 1_000;
const maxBackoffMs = 300_000;

type EmailPayload = {
  readonly subject: string;
  readonly body: string;
};

type RepeatEventSnapshot = {
  readonly alertKey: string;
  readonly alertId: string;
  readonly alertKind: AlertKind;
  readonly scope: AlertScope;
  readonly title: string;
  readonly cause: AlertTransitionCause;
  readonly subjectNodeId?: string;
  readonly subjectTitle?: string;
  readonly reading?: ProgrammaticReading;
};

export type NotificationServiceOptions = {
  readonly database: CenterDatabase;
  readonly telemetry: Observability;
  readonly alerts?: AlertService | undefined;
  readonly probes?: ProbeService | undefined;
  readonly clock: Clock;
  readonly deliverSmtp?: ((mail: SmtpMail) => Promise<void>) | undefined;
  readonly deliverWebhook?:
    | ((delivery: WebhookDelivery) => Promise<void>)
    | undefined;
};

function exponentialBackoffMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(20, attempts - 1));
  return Math.min(maxBackoffMs, baseBackoffMs * 2 ** exponent);
}

function isActiveAlertState(
  state: AlertState,
): state is "warning" | "critical" {
  return state === "warning" || state === "critical";
}

function isRecoveryState(state: AlertState): state is "ok" | "not_applicable" {
  return state === "ok" || state === "not_applicable";
}

function classifyAndTrackTransition(
  database: CenterDatabase,
  event: AlertTransitionEvent,
  now: number,
):
  | {
      readonly action: Exclude<NotificationAction, "repeat">;
      readonly severity: AlertSeverity;
    }
  | undefined {
  // Missing/stale input gaps are temporary non-recovery states; preserve incident & repeat tracking.
  if (event.toState === "unknown") {
    return undefined;
  }

  const subjectKey = event.subjectNodeId ?? "";
  if (isActiveAlertState(event.toState)) {
    if (event.activeSince !== undefined) {
      const existing = database.readNotificationIncident(
        event.alertKey,
        subjectKey,
        event.activeSince,
      );
      if (existing !== undefined && existing.closedAt === undefined) {
        if (existing.lastActiveSeverity === event.toState) {
          return undefined;
        }
        const action: Exclude<NotificationAction, "repeat"> =
          existing.lastActiveSeverity === "warning" &&
          event.toState === "critical"
            ? "escalate"
            : "deescalate";
        database.updateNotificationIncidentSeverity({
          alertKey: event.alertKey,
          subjectNodeId: subjectKey,
          activeSince: event.activeSince,
          severity: event.toState,
          updatedAt: now,
        });
        return { action, severity: event.toState };
      }
    }

    database.openNotificationIncident({
      alertKey: event.alertKey,
      subjectNodeId: subjectKey,
      activeSince: event.activeSince ?? event.observedAt,
      severity: event.toState,
      updatedAt: now,
    });
    return { action: "open", severity: event.toState };
  }

  if (!isRecoveryState(event.toState)) {
    return undefined;
  }
  if (
    event.fromState !== "warning" &&
    event.fromState !== "critical" &&
    !(event.fromState === "unknown" && event.activeSince !== undefined)
  ) {
    return undefined;
  }

  if (event.activeSince !== undefined) {
    const existing = database.readNotificationIncident(
      event.alertKey,
      subjectKey,
      event.activeSince,
    );
    if (existing !== undefined) {
      if (existing.closedAt !== undefined) {
        return undefined;
      }
      const closed = database.closeNotificationIncident({
        alertKey: event.alertKey,
        subjectNodeId: subjectKey,
        activeSince: event.activeSince,
        closedAt: now,
      });
      return {
        action: "recover",
        severity: closed?.peakSeverity ?? existing.peakSeverity,
      };
    }
  }

  return {
    action: "recover",
    severity: isActiveAlertState(event.fromState) ? event.fromState : "warning",
  };
}

function formatReadingText(
  reading: ProgrammaticReading | undefined,
  at: number,
): string | undefined {
  if (reading === undefined) return undefined;
  if (typeof reading.value === "number") {
    return formatUnitValue(
      reading.value,
      "unit" in reading ? reading.unit : undefined,
      { at },
    );
  }
  return String(reading.value);
}

function formatIncidentEmail(input: {
  readonly action: NotificationAction;
  readonly severity: AlertSeverity;
  readonly alertId: string;
  readonly title: string;
  readonly scope: AlertScope;
  readonly fromState: AlertState;
  readonly toState: AlertState;
  readonly cause: AlertTransitionCause;
  readonly subjectNodeId?: string | undefined;
  readonly subjectTitle?: string | undefined;
  readonly reading?: ProgrammaticReading | undefined;
  readonly observedAt: number;
  readonly activeSince?: number | undefined;
}): EmailPayload {
  const actionTag =
    input.action === "recover"
      ? "RECOVERED"
      : input.action === "escalate"
        ? `ESCALATED ${input.severity.toUpperCase()}`
        : input.action === "deescalate"
          ? `DE-ESCALATED ${input.severity.toUpperCase()}`
          : input.action === "repeat"
            ? `REMINDER ${input.severity.toUpperCase()}`
            : input.severity.toUpperCase();
  const targetLabel = input.subjectTitle ?? input.subjectNodeId ?? undefined;
  const subject =
    targetLabel === undefined
      ? `[Enoki][${actionTag}] ${input.title}`
      : `[Enoki][${actionTag}] ${targetLabel} - ${input.title}`;

  const formattedReading = formatReadingText(input.reading, input.observedAt);
  const lines = [
    `Action: ${input.action}`,
    `Severity: ${input.severity}`,
    `Alert: ${input.title} (${input.alertId})`,
    `Scope: ${input.scope}`,
    ...(targetLabel === undefined
      ? []
      : [
          `Node: ${targetLabel}${input.subjectNodeId !== undefined && input.subjectNodeId !== targetLabel ? ` (${input.subjectNodeId})` : ""}`,
        ]),
    `Transition: ${input.fromState} -> ${input.toState}`,
    `Cause: ${input.cause}`,
    ...(formattedReading === undefined ? [] : [`Reading: ${formattedReading}`]),
    `Observed At: ${new Date(input.observedAt).toISOString()}`,
    ...(input.activeSince === undefined
      ? []
      : [
          `Active Since: ${new Date(input.activeSince).toISOString()}`,
          `Duration: ${formatUnitValue(Math.max(0, input.observedAt - input.activeSince), { kind: "duration" })}`,
        ]),
  ];
  return { subject, body: lines.join("\n") };
}

function defaultPolicyDecision(
  severity: AlertSeverity,
  sinkNames: readonly NotificationSinkName[],
): NotificationPolicyDecision {
  return severity === "critical"
    ? { kind: "route", sinks: [...sinkNames] }
    : { kind: "route", sinks: [] };
}

function toLensAlertSnapshot(alert: ActiveAlert): LensAlertSnapshot {
  return {
    alertKey: alert.alertKey,
    alertId: alert.alertId,
    kind: alert.kind,
    scope: alert.scope,
    title: alert.title,
    severity: alert.severity,
    ...(alert.subjectNodeId === undefined
      ? {}
      : { subjectNodeId: alert.subjectNodeId }),
    ...(alert.reading === undefined ? {} : { reading: alert.reading }),
    activeSince: alert.activeSince,
  };
}

function mailboxDomainHint(config: NotificationSinkConfig): string | undefined {
  if (config.kind !== "smtp") return undefined;
  const address = extractMailboxAddress(config.from);
  if (address === undefined) return undefined;
  const atIndex = address.indexOf("@");
  return atIndex >= 0 ? address.slice(atIndex + 1) : undefined;
}

function safeDeliveryErrorMessage(error: unknown): string {
  const message =
    error instanceof Error ? error.message : "Notification delivery failed.";
  return message.replace(/[\r\n\0]+/gu, " ").slice(0, 500);
}

/**
 * Builds the pre-computed read-only topology, active-alert, and optional probe
 * snapshot passed into the `notifications.ts` sandbox without nested sandboxes.
 */
export function buildNotificationPolicySnapshot({
  database,
  frame,
  alerts,
  probes,
  at,
  now,
  includeProbes,
  includeAlertsAndIndicators,
  preloaded,
}: {
  readonly database: CenterDatabase;
  readonly frame: ObservationFrame;
  readonly alerts?: AlertService | undefined;
  readonly probes?: ProbeService | undefined;
  readonly at: number;
  readonly now: number;
  readonly includeProbes: boolean;
  readonly includeAlertsAndIndicators: boolean;
  readonly preloaded?:
    | LensPreloadedLayers
    | (() => LensPreloadedLayers)
    | undefined;
}): {
  readonly allNodes: readonly NotificationPolicyNode[];
  readonly nodes: Readonly<Record<string, NotificationPolicyNode>>;
  readonly alerts: readonly LensAlertSnapshot[];
  readonly probes: readonly AlertProbeSnapshot[];
} {
  let probeSnapshots: readonly AlertProbeSnapshot[] = [];
  let activeAlerts: readonly LensAlertSnapshot[] = [];
  let alertsByNode = new Map<string, readonly LensAlertSnapshot[]>();
  let indicatorsByNode = new Map<string, NodeIndicator>();

  if (
    preloaded !== undefined &&
    (includeProbes || includeAlertsAndIndicators)
  ) {
    const inputs = typeof preloaded === "function" ? preloaded() : preloaded;
    probeSnapshots = inputs.probes ?? [];
    activeAlerts = inputs.alerts ?? [];
    alertsByNode = new Map(inputs.alertsByNode);
    indicatorsByNode = new Map(inputs.indicatorsByNode);
  } else if (
    alerts !== undefined &&
    (includeProbes || includeAlertsAndIndicators)
  ) {
    const inputs = alerts.readLensInputs(at, now);
    probeSnapshots = inputs.probes;
    activeAlerts = inputs.alerts;
    alertsByNode = new Map(inputs.alertsByNode);
    indicatorsByNode = new Map(inputs.indicatorsByNode);
  } else {
    if (includeProbes && probes !== undefined) {
      probeSnapshots = toEngineProbeSnapshots(probes.readProbesAt(at, now));
    }
    const storedAlerts = database.readActiveAlerts();
    activeAlerts = storedAlerts.map(toLensAlertSnapshot);
    const grouped = new Map<string, LensAlertSnapshot[]>();
    const rawByNode = new Map<string, ActiveAlert[]>();
    for (const alert of storedAlerts) {
      if (alert.subjectNodeId === undefined) continue;
      const lensList = grouped.get(alert.subjectNodeId) ?? [];
      lensList.push(toLensAlertSnapshot(alert));
      grouped.set(alert.subjectNodeId, lensList);
      const rawList = rawByNode.get(alert.subjectNodeId) ?? [];
      rawList.push(alert);
      rawByNode.set(alert.subjectNodeId, rawList);
    }
    alertsByNode = grouped;
    const upProbeOwners = new Set(
      probeSnapshots.filter((p) => p.state === "up").map((p) => p.ownerNodeId),
    );
    for (const node of frame.topology.nodes) {
      indicatorsByNode.set(
        node.nodeId,
        deriveNodeIndicator({
          onlineState: node.onlineState,
          activeAlerts: rawByNode.get(node.nodeId) ?? [],
          hasUpProbe: upProbeOwners.has(node.nodeId),
        }),
      );
    }
  }

  const allNodes: NotificationPolicyNode[] = [];
  const byId = new Map<string, NotificationPolicyNode>();
  for (const node of frame.topology.nodes) {
    const policyNode: NotificationPolicyNode = {
      id: node.nodeId,
      title: node.title,
      onlineState: node.onlineState,
      nodeIndicator: indicatorsByNode.get(node.nodeId) ?? node.nodeIndicator,
      attributes: node.attributes,
      alerts: alertsByNode.get(node.nodeId) ?? [],
    };
    allNodes.push(policyNode);
    byId.set(node.nodeId, policyNode);
  }

  const nodes: Record<string, NotificationPolicyNode> = {};
  for (const [id, node] of byId) {
    nodes[id] = node;
  }
  for (const [ref, nodeId] of Object.entries(frame.refs)) {
    const node = byId.get(nodeId);
    if (node !== undefined) nodes[ref] = node;
  }

  return {
    allNodes,
    nodes,
    alerts: activeAlerts,
    probes: probeSnapshots,
  };
}

/** Sends a one-off test notification directly through a registered sink without queuing outbox retries. */
export async function sendNotificationSinkTest(
  database: CenterDatabase,
  sinkName: string,
  telemetry: Observability,
  deliverSmtp: (mail: SmtpMail) => Promise<void> = sendSmtpMail,
  deliverWebhook: (delivery: WebhookDelivery) => Promise<void> = sendWebhook,
): Promise<{
  readonly ok: true;
  readonly sink: NonNullable<
    ReturnType<CenterDatabase["readNotificationSinkSummary"]>
  >;
  readonly sentAt: number;
}> {
  const stored = database.readNotificationSinkForDelivery(sinkName);
  const summary = database.readNotificationSinkSummary(sinkName);
  if (stored === undefined || summary === undefined) {
    throw new Error(`Notification sink not found: ${sinkName}`);
  }
  const sentAt = telemetry.clock.now();
  const startedAt = performance.now();
  const scope = {
    category: "delivery" as const,
    key: `delivery:${stored.name}`,
  };
  try {
    if (stored.config.kind === "smtp") {
      const domainHint = mailboxDomainHint(stored.config);
      await deliverSmtp({
        config: stored.config,
        messageId: `<enoki.test.${sentAt}@${domainHint ?? "enoki.local"}>`,
        subject: `[Enoki] Test notification for sink "${stored.name}"`,
        body: [
          `Sink: ${stored.name}`,
          `Kind: smtp`,
          `Target: ${stored.config.host}:${stored.config.port}`,
          `Sent At: ${new Date(sentAt).toISOString()}`,
        ].join("\n"),
        date: new Date(sentAt),
      });
    } else {
      await deliverWebhook({
        config: stored.config,
        idempotencyKey: `sink-test:${stored.name}:${sentAt}`,
        body: JSON.stringify({
          kind: "sinkTest",
          sinkName: stored.name,
          sentAt,
        }),
      });
    }
    telemetry.telemetry.record({
      ...scope,
      durationMs: performance.now() - startedAt,
      error: false,
    });
    telemetry.telemetry.increment(scope, "delivered", 1);
    return { ok: true, sink: summary, sentAt };
  } catch (error) {
    telemetry.telemetry.record({
      ...scope,
      durationMs: performance.now() - startedAt,
      error: true,
    });
    telemetry.telemetry.increment(scope, "failed", 1);
    throw new Error(safeDeliveryErrorMessage(error), { cause: error });
  }
}

/**
 * Consumes confirmed live alert transitions, evaluates optional `notifications.ts`
 * with fail-safe default fallback, manages incident email threads and `repeatMinutes`
 * reminders, and drains the persistent exponential-backoff outbox.
 */
export function createNotificationService({
  database,
  telemetry,
  alerts,
  probes,
  clock,
  deliverSmtp = sendSmtpMail,
  deliverWebhook = sendWebhook,
}: NotificationServiceOptions) {
  let running: Promise<void> | undefined;
  let shouldFlush = false;
  let handlingPolicyFailure = false;
  let hasPolicyFailure = false;

  function updateOutboxWatermark(): void {
    const stats = database.readNotificationOutboxStats();
    telemetry.telemetry.watermark(outboxScope, {
      depth: stats.pendingCount,
      oldestAt: stats.oldestCreatedAt ?? 0,
    });
  }

  function recordPolicyFailure(error: string | null, now: number): void {
    if (alerts === undefined) return;
    handlingPolicyFailure = true;
    try {
      alerts.recordExternalRuleFailure(
        notificationPolicyPath,
        undefined,
        error,
        now,
      );
    } finally {
      handlingPolicyFailure = false;
    }
  }

  function enqueueForDecision(input: {
    readonly transitionId: string;
    readonly idempotencyPrefix: string;
    readonly action: NotificationAction;
    readonly severity: AlertSeverity;
    readonly fromState: AlertState;
    readonly toState: AlertState;
    readonly cause: AlertTransitionCause;
    readonly observedAt: number;
    readonly alertKey: string;
    readonly alertId: string;
    readonly alertKind: AlertKind;
    readonly scope: AlertScope;
    readonly title: string;
    readonly subjectNodeId?: string | undefined;
    readonly subjectTitle?: string | undefined;
    readonly reading?: ProgrammaticReading | undefined;
    readonly activeSince?: number | undefined;
    readonly sinks: readonly NotificationSinkName[];
    readonly now: number;
  }): void {
    const activeSince = input.activeSince ?? input.observedAt;
    for (const sinkName of input.sinks) {
      const stored = database.readNotificationSinkForDelivery(sinkName);
      if (stored === undefined) continue;
      const isSmtp = stored.config.kind === "smtp";
      const headers = database.allocateNotificationMessageHeaders({
        alertKey: input.alertKey,
        subjectNodeId: input.subjectNodeId,
        activeSince,
        sinkName,
        domainHint: mailboxDomainHint(stored.config),
        now: input.now,
        advanceSmtpThread: isSmtp,
      });
      const payloadJson = isSmtp
        ? JSON.stringify(
            formatIncidentEmail({
              action: input.action,
              severity: input.severity,
              alertId: input.alertId,
              title: input.title,
              scope: input.scope,
              fromState: input.fromState,
              toState: input.toState,
              cause: input.cause,
              subjectNodeId: input.subjectNodeId,
              subjectTitle: input.subjectTitle,
              reading: input.reading,
              observedAt: input.observedAt,
              activeSince,
            }),
          )
        : JSON.stringify({
            kind: "alertNotification",
            action: input.action,
            transitionId: input.transitionId,
            observedAt: input.observedAt,
            alertKey: input.alertKey,
            alertId: input.alertId,
            alertKind: input.alertKind,
            scope: input.scope,
            title: input.title,
            severity: input.severity,
            fromState: input.fromState,
            toState: input.toState,
            cause: input.cause,
            ...(input.subjectNodeId === undefined
              ? {}
              : { subjectNodeId: input.subjectNodeId }),
            ...(input.subjectTitle === undefined
              ? {}
              : { subjectTitle: input.subjectTitle }),
            ...(input.reading === undefined ? {} : { reading: input.reading }),
            ...(formatReadingText(input.reading, input.observedAt) === undefined
              ? {}
              : {
                  formattedReading: formatReadingText(
                    input.reading,
                    input.observedAt,
                  ),
                }),
            activeSince,
            durationMs: Math.max(0, input.observedAt - activeSince),
            threadId: headers.threadRootId,
          } satisfies NotificationWebhookPayload);

      const enqueued = database.enqueueNotificationOutbox({
        sinkName,
        transitionId: input.transitionId,
        alertKey: input.alertKey,
        subjectNodeId: input.subjectNodeId,
        action: input.action,
        payloadJson,
        messageId: headers.messageId,
        threadRootId: headers.threadRootId,
        inReplyTo: headers.inReplyTo,
        threadReferences: headers.references,
        idempotencyKey: `${input.idempotencyPrefix}:${sinkName}`,
        nextAttemptAt: input.now,
        createdAt: input.now,
      });
      if (enqueued.inserted) {
        telemetry.telemetry.increment(outboxScope, "enqueued", 1);
      }
    }
  }

  function evaluatePolicy(
    policy: NotificationPolicyActivation,
    eventInput: NotificationPolicyEventInput,
    snapshot: ReturnType<typeof buildNotificationPolicySnapshot>,
    sinkNames: readonly NotificationSinkName[],
  ):
    | { readonly ok: true; readonly decision: NotificationPolicyDecision }
    | { readonly ok: false; readonly errorMessage: string } {
    const runner = notificationPolicyRunnerFor(policy);
    const selfNode =
      eventInput.subjectNodeId === undefined
        ? undefined
        : snapshot.nodes[eventInput.subjectNodeId];
    const invocation: NotificationPolicyInvocation = {
      at: eventInput.observedAt,
      event: eventInput,
      ...(selfNode === undefined ? {} : { self: selfNode }),
      nodes: snapshot.nodes,
      allNodes: snapshot.allNodes,
      alerts: snapshot.alerts,
      probes: snapshot.probes,
      registeredSinks: sinkNames,
    };
    const execution = runner.evaluate(invocation);
    telemetry.policyEvaluationFinished({
      ruleId: notificationPolicyPath,
      ...(eventInput.subjectNodeId === undefined
        ? {}
        : { nodeId: eventInput.subjectNodeId }),
      durationMs: execution.measurement.durationMs,
      steps: execution.measurement.steps,
      dbReads: 0,
      errorCode: execution.ok ? null : "policy_evaluation_failed",
    });
    if (!execution.ok) {
      return {
        ok: false,
        errorMessage: safeDeliveryErrorMessage(execution.error),
      };
    }
    return { ok: true, decision: execution.value };
  }

  function handleTransitions(events: readonly AlertTransitionEvent[]): void {
    if (events.length === 0) return;
    const now = clock.now();
    const policy = database.readNotificationPolicy();
    const sinkNames = database.listNotificationSinkNames();
    const frame = observationFrame(database, now);
    const snapshot =
      policy !== undefined && !handlingPolicyFailure
        ? buildNotificationPolicySnapshot({
            database,
            frame,
            alerts,
            probes,
            at: now,
            now,
            includeProbes: policy.dependencies.probes,
            includeAlertsAndIndicators:
              policy.dependencies.alerts ||
              policy.dependencies.nodeIndicator ||
              policy.dependencies.probes,
          })
        : undefined;

    let policyFailedMessage: string | undefined;
    let policySucceeded = false;

    database.transact(() => {
      for (const event of events) {
        const classified = classifyAndTrackTransition(database, event, now);
        if (classified === undefined) continue;
        const { action, severity } = classified;
        const subjectTitle =
          event.subjectNodeId === undefined
            ? undefined
            : (frame.nodes.get(event.subjectNodeId)?.title ??
              event.subjectNodeId);

        let decision: NotificationPolicyDecision;
        if (
          policy !== undefined &&
          snapshot !== undefined &&
          !handlingPolicyFailure
        ) {
          const eventInput: NotificationPolicyEventInput = {
            eventId: event.eventId,
            observedAt: event.observedAt,
            action,
            alertKey: event.alertKey,
            alertId: event.alertId,
            alertKind: event.alertKind,
            scope: event.scope,
            title: event.title,
            severity,
            fromState: event.fromState,
            toState: event.toState,
            cause: event.cause,
            ...(event.subjectNodeId === undefined
              ? {}
              : { subjectNodeId: event.subjectNodeId }),
            ...(subjectTitle === undefined ? {} : { subjectTitle }),
            ...(event.reading === undefined ? {} : { reading: event.reading }),
            ...(event.activeSince === undefined
              ? {}
              : { activeSince: event.activeSince }),
          };
          const outcome = evaluatePolicy(
            policy,
            eventInput,
            snapshot,
            sinkNames,
          );
          if (outcome.ok) {
            decision = outcome.decision;
            policySucceeded = true;
          } else {
            policyFailedMessage ??= outcome.errorMessage;
            decision = defaultPolicyDecision(severity, sinkNames);
          }
        } else {
          decision = defaultPolicyDecision(severity, sinkNames);
        }

        const subjectKey = event.subjectNodeId ?? "";
        if (decision.kind === "suppress") {
          database.updateAlertTransitionSuppressedReason(
            event.eventId,
            decision.reason,
          );
          database.clearNotificationRepeat(event.alertKey, subjectKey);
          telemetry.telemetry.increment(outboxScope, "suppressed", 1);
          continue;
        }

        if (action === "recover") {
          database.clearNotificationRepeat(event.alertKey, subjectKey);
        } else if (
          decision.sinks.length > 0 &&
          decision.repeatMinutes !== undefined
        ) {
          const activeSince = event.activeSince ?? event.observedAt;
          const repeatMs = Math.max(
            1,
            Math.round(decision.repeatMinutes * 60_000),
          );
          const repeatEvent: RepeatEventSnapshot = {
            alertKey: event.alertKey,
            alertId: event.alertId,
            alertKind: event.alertKind,
            scope: event.scope,
            title: event.title,
            cause: event.cause,
            ...(event.subjectNodeId === undefined
              ? {}
              : { subjectNodeId: event.subjectNodeId }),
            ...(subjectTitle === undefined ? {} : { subjectTitle }),
            ...(event.reading === undefined ? {} : { reading: event.reading }),
          };
          database.upsertNotificationRepeat({
            alertKey: event.alertKey,
            subjectNodeId: subjectKey,
            activeSince,
            sinks: decision.sinks,
            repeatMinutes: decision.repeatMinutes,
            nextRepeatAt: now + repeatMs,
            lastEventJson: JSON.stringify(repeatEvent),
            updatedAt: now,
          });
        } else {
          database.clearNotificationRepeat(event.alertKey, subjectKey);
        }

        if (decision.sinks.length > 0) {
          enqueueForDecision({
            transitionId: event.eventId,
            idempotencyPrefix: event.eventId,
            action,
            severity,
            fromState: event.fromState,
            toState: event.toState,
            cause: event.cause,
            observedAt: event.observedAt,
            alertKey: event.alertKey,
            alertId: event.alertId,
            alertKind: event.alertKind,
            scope: event.scope,
            title: event.title,
            subjectNodeId: event.subjectNodeId,
            subjectTitle,
            reading: event.reading,
            activeSince: event.activeSince,
            sinks: decision.sinks,
            now,
          });
        }
      }
      updateOutboxWatermark();
    });

    if (policyFailedMessage !== undefined) {
      hasPolicyFailure = true;
      recordPolicyFailure(policyFailedMessage, now);
    } else if (policySucceeded && hasPolicyFailure) {
      hasPolicyFailure = false;
      recordPolicyFailure(null, now);
    }
  }

  async function deliverSingle(entry: NotificationOutboxEntry): Promise<void> {
    const stored = database.readNotificationSinkForDelivery(entry.sinkName);
    if (stored === undefined) {
      database.markNotificationOutboxDelivered(entry.id, clock.now());
      updateOutboxWatermark();
      return;
    }
    const deliveryScope = {
      category: "delivery" as const,
      key: `delivery:${entry.sinkName}`,
    };
    const startedAt = performance.now();
    try {
      if (stored.config.kind === "smtp") {
        const email = JSON.parse(entry.payloadJson) as EmailPayload;
        const domainHint = mailboxDomainHint(stored.config);
        await deliverSmtp({
          config: stored.config,
          messageId:
            entry.messageId ??
            `<enoki.outbox.${entry.id}@${domainHint ?? "enoki.local"}>`,
          ...(entry.inReplyTo === undefined
            ? {}
            : { inReplyTo: entry.inReplyTo }),
          ...(entry.threadReferences.length === 0
            ? {}
            : { references: entry.threadReferences }),
          subject: email.subject,
          body: email.body,
          date: new Date(entry.createdAt),
        });
      } else {
        await deliverWebhook({
          config: stored.config,
          idempotencyKey: entry.idempotencyKey,
          body: entry.payloadJson,
        });
      }
      const durationMs = performance.now() - startedAt;
      database.markNotificationOutboxDelivered(entry.id, clock.now());
      telemetry.telemetry.record({
        ...deliveryScope,
        durationMs,
        error: false,
      });
      telemetry.telemetry.increment(deliveryScope, "delivered", 1);
      telemetry.telemetry.record({
        ...outboxScope,
        durationMs,
        error: false,
      });
    } catch (error) {
      const durationMs = performance.now() - startedAt;
      const attempts = entry.attempts + 1;
      const nextAttemptAt = clock.now() + exponentialBackoffMs(attempts);
      database.markNotificationOutboxFailed(
        entry.id,
        safeDeliveryErrorMessage(error),
        nextAttemptAt,
      );
      telemetry.telemetry.record({
        ...deliveryScope,
        durationMs,
        error: true,
      });
      telemetry.telemetry.increment(deliveryScope, "failed", 1);
      telemetry.telemetry.record({
        ...outboxScope,
        durationMs,
        error: true,
      });
      telemetry.internalError("notification_delivery_failed", startedAt);
    } finally {
      updateOutboxWatermark();
    }
  }

  async function drainOutbox(): Promise<void> {
    const attemptedIds = new Set<number>();
    let due: NotificationOutboxEntry[];
    do {
      shouldFlush = false;
      due = database.readDueNotificationOutbox(clock.now(), 50);
      const pending = due.filter((entry) => !attemptedIds.has(entry.id));
      if (pending.length === 0 && !shouldFlush) break;
      for (const entry of pending) {
        attemptedIds.add(entry.id);
        await deliverSingle(entry);
      }
    } while (shouldFlush || due.length === 50);
  }

  function flush(): void {
    if (running !== undefined) {
      shouldFlush = true;
      return;
    }
    running = drainOutbox()
      .catch(() => {
        telemetry.internalError(
          "notification_delivery_failed",
          performance.now(),
        );
      })
      .finally(() => {
        running = undefined;
      });
  }

  function sweep(now: number): void {
    const dueRepeats = database.readDueNotificationRepeats(now);
    if (dueRepeats.length > 0) {
      database.transact(() => {
        for (const repeat of dueRepeats) {
          if (
            repeat.subjectNodeId !== "" &&
            database.readRetirement(repeat.subjectNodeId, now) !== undefined
          ) {
            database.clearNotificationRepeat(
              repeat.alertKey,
              repeat.subjectNodeId,
            );
            continue;
          }
          const runtime = database.readAlertRuntime(
            repeat.alertKey,
            repeat.subjectNodeId,
          );
          const confirmedState = runtime?.confirmed?.verdict.state;
          if (
            runtime?.confirmed === undefined ||
            runtime.activeSince !== repeat.activeSince ||
            repeat.sinks.length === 0
          ) {
            database.clearNotificationRepeat(
              repeat.alertKey,
              repeat.subjectNodeId,
            );
            continue;
          }
          if (confirmedState === "unknown" || runtime.inputsStale === true) {
            // Preserve active incident repeat schedule while inputs are temporarily unknown.
            continue;
          }
          if (!isActiveAlertState(confirmedState!)) {
            database.clearNotificationRepeat(
              repeat.alertKey,
              repeat.subjectNodeId,
            );
            continue;
          }
          const parsedEvent = JSON.parse(
            repeat.lastEventJson,
          ) as RepeatEventSnapshot;
          const reading =
            "reading" in runtime.confirmed.verdict
              ? runtime.confirmed.verdict.reading
              : parsedEvent.reading;
          const repeatMs = Math.max(
            1,
            Math.round(repeat.repeatMinutes * 60_000),
          );
          database.advanceNotificationRepeat(
            repeat.alertKey,
            repeat.subjectNodeId,
            now + repeatMs,
            now,
          );
          const transitionId = `repeat-${repeat.activeSince}-${repeat.repeatSeq}`;
          enqueueForDecision({
            transitionId,
            idempotencyPrefix: `repeat:${repeat.alertKey}:${repeat.subjectNodeId}:${repeat.activeSince}:${repeat.repeatSeq}`,
            action: "repeat",
            severity: confirmedState,
            fromState: confirmedState,
            toState: confirmedState,
            cause: parsedEvent.cause,
            observedAt: now,
            alertKey: repeat.alertKey,
            alertId: parsedEvent.alertId,
            alertKind: parsedEvent.alertKind,
            scope: parsedEvent.scope,
            title: parsedEvent.title,
            subjectNodeId:
              repeat.subjectNodeId === "" ? undefined : repeat.subjectNodeId,
            subjectTitle: parsedEvent.subjectTitle,
            reading,
            activeSince: repeat.activeSince,
            sinks: repeat.sinks,
            now,
          });
        }
        updateOutboxWatermark();
      });
    }
    flush();
  }

  function onPolicyUpdated(now: number): void {
    hasPolicyFailure = false;
    recordPolicyFailure(null, now);
  }

  return {
    handleTransitions,
    sweep,
    flush,
    onPolicyUpdated,
    sendTest: (sinkName: string) =>
      sendNotificationSinkTest(
        database,
        sinkName,
        telemetry,
        deliverSmtp,
        deliverWebhook,
      ),
    async close(): Promise<void> {
      await running;
    },
  };
}

export type NotificationService = ReturnType<typeof createNotificationService>;

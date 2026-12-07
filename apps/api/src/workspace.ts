import { createHash } from "node:crypto";

import {
  noRuleDependencies,
  notificationPolicyPath,
  observedAtSchema,
  type AlertPreview,
  type AlertVerdict,
  type CheckVerdict,
  type LensPreview,
  type NotificationPolicyPreview,
  type ProbeVerdict,
  type TopologySurface,
  type WorkspacePush,
  type WorkspacePushResult,
  type WorkspaceState,
} from "@enoki/core";
import type {
  AlertBinding,
  CenterDatabase,
  CheckBinding,
  CheckRevision,
  LensActivation,
  NotificationPolicyActivation,
  ProbeBinding,
  ProbeRevision,
  RuleActivation,
  RuleRevision,
} from "@enoki/db";
import {
  compileRuleWorkspace,
  createRuleSdk,
  unobservedKeyDiagnostic,
  unobservedLensKeyDiagnostic,
  type AlertProbeSnapshot,
  type AlertRead,
  type CheckRead,
  type LensRead,
  type RuleDiagnostic,
  type RuleMeasurement,
} from "@enoki/engine";

import { createAlertService } from "./alert-service.ts";
import {
  createHostLensLayerLoader,
  createLensProjection,
} from "./lens-data.ts";
import { buildNotificationPolicySnapshot } from "./notification-service.ts";
import type { Observability } from "./observability.ts";
import { createProbeService } from "./probe-service.ts";
import {
  checkTarget,
  createQueryContext,
  evaluateAlert,
  evaluateCheck,
  evaluateProbe,
  observationFrame,
  observedCatalog,
  resolveAlertBinding,
  resolveCheckBinding,
  resolveProbeBinding,
} from "./rule-data.ts";
import {
  alertRunnerFor,
  checkRunnerFor,
  lensRunnerFor,
  notificationPolicyRunnerFor,
  probeRunnerFor,
} from "./rule-runners.ts";

const tsconfig =
  JSON.stringify(
    {
      compilerOptions: {
        target: "ES2024",
        module: "Node16",
        moduleResolution: "Node16",
        lib: ["ES2024"],
        types: [],
        strict: true,
        noEmit: true,
      },
      include: [
        "checks/*.ts",
        "alerts/*.ts",
        "probes/*.ts",
        "lenses/*.ts",
        "notifications.ts",
        ".enoki/sdk.d.ts",
      ],
    },
    null,
    2,
  ) + "\n";

function hash(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

export function pullWorkspace(database: CenterDatabase, at: number) {
  const policy = database.readNotificationPolicy();
  const rules = [
    ...database.readRules(),
    ...database.readLenses(),
    ...(policy === undefined ? [] : [policy]),
  ].sort((a, b) => a.path.localeCompare(b.path));
  const sdk = createRuleSdk(
    observedCatalog(database, observationFrame(database, at), rules),
  );
  return {
    sdk,
    tsconfig,
    files: Object.fromEntries(rules.map(({ path, source }) => [path, source])),
    state: {
      version: 1,
      hashes: Object.fromEntries(rules.map(({ path, hash }) => [path, hash])),
    },
  };
}

type WorkspaceFailure = {
  status: 400 | 409 | 422;
  code: string;
  diagnostics: RuleDiagnostic[];
  changedWarnings?: boolean;
};
type WorkspaceResult = { result: WorkspacePushResult } | WorkspaceFailure;

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Could not preview the rule.";
}

function diagnosticOrder(left: RuleDiagnostic, right: RuleDiagnostic): number {
  return (
    (left.path ?? "").localeCompare(right.path ?? "") ||
    left.message.localeCompare(right.message)
  );
}

type NodeLensRead = {
  path: string;
  key: string;
  nodeIds: Set<string>;
  kinds: Set<CheckRead["kind"]>;
};

function workspaceOrder(path: string): number {
  if (path === notificationPolicyPath) return -1;
  if (path.startsWith("checks/")) return 0;
  if (path.startsWith("probes/")) return 1;
  if (path.startsWith("alerts/")) return 2;
  return 3;
}

function compareWorkspacePaths(left: string, right: string): number {
  return (
    workspaceOrder(left) - workspaceOrder(right) || left.localeCompare(right)
  );
}

/** Serializes optimistic merge, full-workspace validation, warning gating, and activation. */
export function pushWorkspace(
  database: CenterDatabase,
  request: WorkspacePush,
  now: number,
  telemetry: Observability,
  activated?: (path: string, revision: RuleRevision | undefined) => void,
  topologyAt?: (at: number) => TopologySurface,
  onActivated?: (changed: ReadonlySet<string>) => void,
): WorkspaceResult {
  const at = request.at === undefined ? now : Date.parse(request.at);
  if (!observedAtSchema.safeParse(at).success)
    return { status: 400, code: "invalid_observation_time", diagnostics: [] };

  const runPush = (): WorkspaceResult => {
    const policy = database.readNotificationPolicy();
    const rules = [
      ...database.readRules(),
      ...database.readLenses(),
      ...(policy === undefined ? [] : [policy]),
    ];
    const current = new Map(rules.map((entry) => [entry.path, entry]));
    const sources = new Map(rules.map(({ path, source }) => [path, source]));
    const changed = new Set<string>();
    const localState: WorkspaceState = { version: 1, hashes: {} };
    const conflicts: RuleDiagnostic[] = [];
    for (const path of new Set([
      ...Object.keys(request.state.hashes),
      ...Object.keys(request.files),
    ])) {
      const base = request.state.hashes[path];
      const remote = current.get(path)?.hash;
      const source = request.files[path];
      const local = source === undefined ? undefined : hash(source);
      if (local !== undefined) localState.hashes[path] = local;
      if (local === base || local === remote) continue;
      if (base !== remote) {
        conflicts.push({
          path,
          message:
            "This file changed on the center. Pull and reapply your changes.",
        });
        continue;
      }
      changed.add(path);
      if (source === undefined) sources.delete(path);
      else sources.set(path, source);
    }
    if (conflicts.length > 0)
      return {
        status: 409,
        code: "workspace_conflict",
        diagnostics: conflicts,
      };

    const live = observationFrame(database, now);
    const observed = at === now ? live : observationFrame(database, at);
    const extraProbeIds = [...sources.keys()]
      .filter((path) => path.startsWith("probes/") && path.endsWith(".ts"))
      .map((path) => path.slice("probes/".length, -".ts".length));
    const compilation = compileRuleWorkspace(
      createRuleSdk(observedCatalog(database, live, rules, extraProbeIds)),
      sources,
    );
    if (!compilation.ok)
      return {
        status: 422,
        code: "typecheck_failed",
        diagnostics: [...compilation.diagnostics],
      };
    const compiledJs = compilation.javascript;
    const compiledDeps = compilation.dependencies;

    const candidates = new Map<string, RuleActivation>();
    const lenses = new Map<string, LensActivation>();
    const policies = new Map<
      string,
      Omit<NotificationPolicyActivation, "path" | "updatedAt">
    >();
    const previews = new Map<string, WorkspacePushResult["changes"][number]>();
    const failures: RuleDiagnostic[] = [];
    const warnings: RuleDiagnostic[] = [];
    const warningIds = new Set<string>();
    const failureIds = new Set<string>();
    const nodeLensReads = new Map<string, NodeLensRead>();
    const observedKindKeys = new Map<string, Set<string>>();
    let projection: ReturnType<typeof createLensProjection> | undefined;
    let projectionFrame: ReturnType<typeof observationFrame> | undefined;

    function addWarning(diagnostic: RuleDiagnostic | undefined): void {
      if (diagnostic === undefined) return;
      const id = JSON.stringify([diagnostic.path ?? null, diagnostic.message]);
      if (warningIds.has(id)) return;
      warningIds.add(id);
      warnings.push(diagnostic);
    }
    function reject(path: string, error: unknown): void {
      const message = failureMessage(error);
      const id = JSON.stringify([path, message]);
      if (failureIds.has(id)) return;
      failureIds.add(id);
      failures.push({ path, message });
    }
    function lensProjection() {
      if (projection === undefined) {
        const topology = topologyAt?.(at) ?? observed.topology;
        projectionFrame = {
          ...observed,
          topology,
          nodes: new Map(topology.nodes.map((node) => [node.nodeId, node])),
        };
        const lensQuery = createQueryContext(
          database,
          at,
          now,
          projectionFrame,
          telemetry.snapshots,
        );
        const lensProbeService = createProbeService(
          database,
          telemetry.probeEvaluationFinished,
          telemetry.snapshots,
        );
        const lensAlertService = createAlertService({
          database,
          probes: lensProbeService,
          reportEvaluation: telemetry.alertEvaluationFinished,
          snapshots: telemetry.snapshots,
        });
        projection = createLensProjection(
          database,
          projectionFrame,
          now,
          lensQuery,
          createHostLensLayerLoader({
            at,
            now,
            query: lensQuery,
            probes: lensProbeService,
            alerts: lensAlertService,
          }),
          telemetry.lensEvaluationFinished,
        );
      }
      return projection;
    }
    function observedKeys(kind: CheckRead["kind"]): Set<string> {
      const key = kind === "attr" || kind === "fresh" ? "attr" : "metric";
      const cached = observedKindKeys.get(key);
      if (cached !== undefined) return cached;
      const nodes = (projectionFrame ?? observed).nodes;
      const keys = new Set<string>();
      for (const nodeId of nodes.keys())
        for (const observedKey of key === "attr"
          ? database.listAttributeKeys(nodeId)
          : database.listMetricKeys(nodeId))
          keys.add(observedKey);
      observedKindKeys.set(key, keys);
      return keys;
    }
    function unseen(
      path: string,
      { nodeId, kind, key }: CheckRead,
    ): RuleDiagnostic | undefined {
      if (kind === "health") return undefined;
      const attributes =
        kind === "attr" || kind === "fresh"
          ? database.listAttributeKeys(nodeId)
          : [];
      const metrics = kind !== "attr" ? database.listMetricKeys(nodeId) : [];
      return unobservedKeyDiagnostic(path, nodeId, key, [
        ...new Set([...attributes, ...metrics]),
      ]);
    }
    function collectLensRead(
      scope: "node" | "global",
      path: string,
      read: LensRead,
    ): void {
      if (
        read.kind !== "attr" &&
        read.kind !== "metric" &&
        read.kind !== "counter"
      )
        return;
      if (scope === "global") {
        addWarning(unseen(path, read));
        return;
      }
      // A self read applies to every projected node, so a key observed on any
      // node is intentional. Other reads stay specific to the node they touch.
      if (read.relative) {
        if (observedKeys(read.kind).has(read.key)) return;
      } else if (
        (read.kind === "attr"
          ? database.listAttributeKeys(read.nodeId)
          : database.listMetricKeys(read.nodeId)
        ).includes(read.key)
      )
        return;
      const id = JSON.stringify([path, read.key]);
      const entry = nodeLensReads.get(id) ?? {
        path,
        key: read.key,
        nodeIds: new Set<string>(),
        kinds: new Set<CheckRead["kind"]>(),
      };
      entry.nodeIds.add(read.nodeId);
      entry.kinds.add(read.kind);
      nodeLensReads.set(id, entry);
    }
    function retiredWarnings(
      path: string,
      binding: RuleActivation["binding"],
    ): void {
      // The push applies live configuration, so retirement is checked against
      // the live frame even when previews observe an earlier --at time.
      if (binding.kind === "alert") {
        if (binding.subjectNodeId === undefined) return;
        const nodeId = database.resolveNodeId(binding.subjectNodeId);
        const retirement = database.readRetirement(nodeId, now);
        if (retirement !== undefined) {
          addWarning({
            path,
            message: `Alert references retired node ${JSON.stringify(retirement.title)} (${nodeId}).`,
          });
        }
        return;
      }
      const label = binding.kind === "probe" ? "Probe" : "Check";
      const nodeIds = new Set<string>();
      for (const id of [binding.sourceId, binding.targetId])
        if (id !== undefined) nodeIds.add(database.resolveNodeId(id));
      for (const nodeId of nodeIds) {
        const retirement = database.readRetirement(nodeId, now);
        if (retirement !== undefined)
          addWarning({
            path,
            message: `${label} references retired node ${JSON.stringify(retirement.title)} (${nodeId}).`,
          });
      }
    }

    let candidateProbes: readonly AlertProbeSnapshot[] | undefined;
    function previewProbes(): readonly AlertProbeSnapshot[] {
      if (candidateProbes !== undefined) return candidateProbes;
      const snaps: AlertProbeSnapshot[] = [];
      for (const [probePath, probeSource] of sources) {
        if (!probePath.startsWith("probes/")) continue;
        const prev = current.get(probePath);
        const prevRev =
          prev !== undefined &&
          "activatedAt" in prev &&
          prev.binding.kind === "probe"
            ? (prev as ProbeRevision)
            : undefined;
        try {
          const js = compiledJs.get(probePath)!;
          const deps = compiledDeps.get(probePath);
          const runner = probeRunnerFor({
            hash: hash(probeSource),
            javascript: js,
          });
          const header = runner.header(now);
          const activation: RuleActivation<ProbeBinding> = {
            path: probePath,
            source: probeSource,
            hash: hash(probeSource),
            javascript: js,
            binding: resolveProbeBinding(header, live, prevRev, deps),
          };
          const { verdict } = evaluateProbe(
            database,
            observed,
            activation,
            now,
            () => {},
            { getRunner: () => runner },
          );
          const sourceId = database.resolveNodeId(activation.binding.sourceId);
          const { nodeId: targetId } = checkTarget(
            activation,
            observed,
            database,
          );
          const ownerNodeId = targetId ?? sourceId;
          const avail = database.readProbeAvailability(probePath, at, now);
          const dbConsec =
            verdict.state === "down"
              ? database.readConsecutiveProbeFailures(probePath, at)
              : 0;
          snaps.push({
            id: probePath.slice("probes/".length, -".ts".length),
            name: header.name,
            sourceId,
            ...(targetId === undefined ? {} : { targetId }),
            ownerNodeId,
            status: "evaluated",
            state: verdict.state,
            ...("reading" in verdict && verdict.reading !== undefined
              ? { reading: verdict.reading }
              : {}),
            consecutiveFailures:
              verdict.state === "down" ? Math.max(1, dbConsec) : 0,
            availability: avail.availability,
          });
        } catch {
          // Ignore invalid candidate probe snapshot here; the probe loop handles diagnostics.
        }
      }
      candidateProbes = snaps;
      return candidateProbes;
    }

    function previewAlertRule(
      rulePath: string,
      activation: RuleActivation<AlertBinding>,
      onRead?: (scope: "node" | "global", read: CheckRead) => void,
      getRunner?: () => ReturnType<typeof alertRunnerFor>,
    ): { preview: AlertPreview; measurement: RuleMeasurement } {
      const { header } = activation.binding;
      const reportFn = changed.has(rulePath)
        ? telemetry.alertEvaluationFinished
        : () => {};
      const injectedProbes = previewProbes();
      if (header.scope === "global") {
        const subjectNodeId =
          activation.binding.subjectNodeId === undefined
            ? undefined
            : database.resolveNodeId(activation.binding.subjectNodeId);
        const { result, measurement } = evaluateAlert(
          database,
          observed,
          activation,
          subjectNodeId,
          injectedProbes,
          now,
          reportFn,
          {
            ...(onRead === undefined
              ? {}
              : { onRead: (r: AlertRead) => onRead("global", r) }),
            ...(getRunner === undefined ? {} : { getRunner }),
          },
        );
        if (result.status === "failed") {
          throw new Error(result.error);
        }
        return {
          preview: {
            scope: "global",
            ...(header.description === undefined
              ? {}
              : { description: header.description }),
            ...(subjectNodeId === undefined ? {} : { subjectNodeId }),
            verdict: result.verdict,
          },
          measurement,
        };
      }
      let totalSteps = 0;
      let totalMs = 0;
      let maxBudget = 0;
      const nodeResults: {
        nodeId: string;
        title: string;
        verdict: AlertVerdict;
      }[] = [];
      for (const node of observed.topology.nodes) {
        const { result, measurement } = evaluateAlert(
          database,
          observed,
          activation,
          node.nodeId,
          injectedProbes,
          now,
          reportFn,
          {
            ...(onRead === undefined
              ? {}
              : {
                  onRead: (r: AlertRead) =>
                    onRead("node", {
                      ...r,
                      nodeId: r.nodeId === node.nodeId ? node.nodeId : r.nodeId,
                    }),
                }),
            ...(getRunner === undefined ? {} : { getRunner }),
          },
        );
        totalSteps += measurement.steps;
        totalMs += measurement.durationMs;
        maxBudget = Math.max(maxBudget, measurement.stepBudget);
        if (result.status === "failed") {
          throw new Error(result.error);
        }
        nodeResults.push({
          nodeId: node.nodeId,
          title: node.title,
          verdict: result.verdict,
        });
      }
      return {
        preview: {
          scope: "node",
          ...(header.description === undefined
            ? {}
            : { description: header.description }),
          nodes: nodeResults,
        },
        measurement: {
          steps: totalSteps,
          durationMs: totalMs,
          stepBudget: maxBudget,
        },
      };
    }

    const zeroMeasurement: RuleMeasurement = {
      steps: 0,
      durationMs: 0,
      stepBudget: 0,
    };

    function previewPolicyDecision(
      candidate: Pick<
        NotificationPolicyActivation,
        "hash" | "javascript" | "dependencies"
      >,
      runner = notificationPolicyRunnerFor(candidate),
    ): {
      readonly preview: NotificationPolicyPreview;
      readonly measurement: RuleMeasurement;
    } {
      const validation = runner.validate(now);
      if (!validation.ok) throw validation.error;
      const topology = topologyAt?.(at) ?? observed.topology;
      const snapshotFrame = {
        ...observed,
        topology,
        nodes: new Map(topology.nodes.map((node) => [node.nodeId, node])),
      };
      const policyAlertService = createAlertService({
        database,
        probes: createProbeService(
          database,
          telemetry.probeEvaluationFinished,
          telemetry.snapshots,
        ),
        reportEvaluation: telemetry.alertEvaluationFinished,
        snapshots: telemetry.snapshots,
      });
      const snapshot = buildNotificationPolicySnapshot({
        database,
        frame: snapshotFrame,
        alerts: policyAlertService,
        at,
        now,
        includeProbes: candidate.dependencies.probes,
        includeAlertsAndIndicators:
          candidate.dependencies.alerts ||
          candidate.dependencies.nodeIndicator ||
          candidate.dependencies.probes,
      });
      const firstNode = snapshot.allNodes[0];
      const execution = runner.evaluate({
        at,
        event: {
          eventId: "alert-transition-0",
          observedAt: at,
          action: "open",
          alertKey: "alerts/__preview__.ts",
          alertId: "__preview__",
          alertKind: "custom",
          scope: firstNode === undefined ? "global" : "node",
          title: "Preview",
          severity: "warning",
          fromState: "ok",
          toState: "warning",
          cause: "realityChange",
          ...(firstNode === undefined
            ? {}
            : {
                subjectNodeId: firstNode.id,
                subjectTitle: firstNode.title,
              }),
          activeSince: at,
        },
        ...(firstNode === undefined ? {} : { self: firstNode }),
        nodes: snapshot.nodes,
        allNodes: snapshot.allNodes,
        alerts: snapshot.alerts,
        probes: snapshot.probes,
        registeredSinks: database.listNotificationSinkNames(),
      });
      if (!execution.ok) throw execution.error;
      return {
        preview: { decision: execution.value },
        measurement: execution.measurement,
      };
    }

    for (const path of [...sources.keys()].sort(compareWorkspacePaths)) {
      const source = sources.get(path)!;
      const previous = current.get(path);
      const changedPath = changed.has(path);
      if (path === notificationPolicyPath) {
        let before: NotificationPolicyPreview | null = null;
        try {
          const javascript = compilation.javascript.get(path)!;
          const dependencies =
            compilation.dependencies.get(path) ?? noRuleDependencies;
          const sourceHash = hash(source);
          const runner = notificationPolicyRunnerFor({
            hash: sourceHash,
            javascript,
          });
          policies.set(path, {
            source,
            hash: sourceHash,
            javascript,
            dependencies,
          });
          if (
            changedPath &&
            previous !== undefined &&
            !("binding" in previous)
          ) {
            try {
              before = previewPolicyDecision(previous).preview;
            } catch {
              // A broken active notification policy remains replaceable and removable.
            }
          }
          const after = previewPolicyDecision(
            { hash: sourceHash, javascript, dependencies },
            runner,
          );
          if (changedPath) {
            previews.set(path, {
              path: notificationPolicyPath,
              before,
              after: after.preview,
              measurement: after.measurement,
            });
          }
        } catch (error) {
          reject(path, error);
        }
        continue;
      }
      if (path.startsWith("lenses/")) {
        let before: LensPreview | null = null;
        try {
          const javascript = compilation.javascript.get(path)!;
          const dependencies = compilation.dependencies.get(path);
          const runner = lensRunnerFor({ hash: hash(source), javascript });
          const header = runner.header(now);
          const id = header.id ?? path.slice("lenses/".length, -".ts".length);
          const candidate: LensActivation = {
            path,
            source,
            hash: hash(source),
            javascript,
            binding: {
              kind: "lens",
              scope: header.scope,
              blockKind: header.kind,
              id,
              title: header.title,
              ...(header.description === undefined
                ? {}
                : { description: header.description }),
              ...(dependencies === undefined ? {} : { dependencies }),
              refs: {
                ...live.refs,
                ...(previous !== undefined &&
                "binding" in previous &&
                previous.binding.kind === "lens"
                  ? previous.binding.refs
                  : undefined),
              },
            },
          };
          lenses.set(path, candidate);
          if (
            changedPath &&
            previous !== undefined &&
            "binding" in previous &&
            previous.binding.kind === "lens"
          ) {
            try {
              const preview = lensProjection().preview(
                previous as LensActivation,
              );
              before = preview.preview;
            } catch {
              // A broken active lens remains replaceable and removable.
            }
          }
          const after = lensProjection().preview(
            candidate,
            (request) =>
              collectLensRead(candidate.binding.scope, path, request),
            runner,
          );
          if (changedPath)
            previews.set(path, {
              path,
              before,
              after: after.preview,
              measurement: after.measurement,
            });
        } catch (error) {
          reject(path, error);
        }
        continue;
      }
      if (path.startsWith("alerts/")) {
        try {
          const javascript = compilation.javascript.get(path)!;
          const dependencies = compilation.dependencies.get(path);
          const runner = alertRunnerFor({ hash: hash(source), javascript });
          const header = runner.header(now);
          const candidate: RuleActivation<AlertBinding> = {
            path,
            source,
            hash: hash(source),
            javascript,
            binding: resolveAlertBinding(header, live, dependencies),
          };
          candidates.set(path, candidate);
          retiredWarnings(path, candidate.binding);
          let before: AlertPreview | null = null;
          if (
            changedPath &&
            previous !== undefined &&
            "binding" in previous &&
            previous.binding.kind === "alert"
          ) {
            try {
              before = previewAlertRule(
                path,
                previous as RuleActivation<AlertBinding>,
              ).preview;
            } catch {
              before = null;
            }
          }
          const after = previewAlertRule(
            path,
            candidate,
            (scope, read) =>
              collectLensRead(scope, path, {
                nodeId: read.nodeId,
                kind: read.kind as LensRead["kind"],
                key: read.key,
                relative:
                  scope === "node" &&
                  observed.topology.nodes.some((n) => n.nodeId === read.nodeId),
              } as LensRead),
            () => runner,
          );
          if (changedPath) {
            previews.set(path, {
              path,
              before,
              after: after.preview,
              measurement: after.measurement,
            });
          }
        } catch (error) {
          reject(path, error);
        }
        continue;
      }
      if (path.startsWith("probes/")) {
        try {
          const javascript = compilation.javascript.get(path)!;
          const dependencies = compilation.dependencies.get(path);
          const runner = probeRunnerFor({ hash: hash(source), javascript });
          const header = runner.header(now);
          const previousRevision =
            previous !== undefined &&
            "binding" in previous &&
            "activatedAt" in previous &&
            previous.binding.kind === "probe"
              ? (previous as ProbeRevision)
              : undefined;
          const candidate: RuleActivation<ProbeBinding> = {
            path,
            source,
            hash: hash(source),
            javascript,
            binding: resolveProbeBinding(
              header,
              live,
              previousRevision,
              dependencies,
            ),
          };
          candidates.set(path, candidate);
          retiredWarnings(path, candidate.binding);
          let before: ProbeVerdict | null = null;
          if (
            changedPath &&
            previous !== undefined &&
            "binding" in previous &&
            previous.binding.kind === "probe"
          ) {
            try {
              before = evaluateProbe(
                database,
                observed,
                previous as RuleActivation<ProbeBinding>,
                now,
                (result) => {
                  if (changedPath) telemetry.probeEvaluationFinished(result);
                },
              ).verdict;
            } catch {
              before = { state: "unknown" };
            }
          }
          const after = evaluateProbe(
            database,
            observed,
            candidate,
            now,
            changedPath ? telemetry.probeEvaluationFinished : () => {},
            {
              onRead: (read) => addWarning(unseen(path, read)),
              getRunner: () => runner,
            },
          );
          if (changedPath)
            previews.set(path, {
              path,
              before,
              after: after.verdict,
              measurement: after.measurement,
            });
        } catch (error) {
          reject(path, error);
        }
        continue;
      }
      try {
        const javascript = compilation.javascript.get(path)!;
        const dependencies = compilation.dependencies.get(path);
        const runner = checkRunnerFor({ hash: hash(source), javascript });
        const header = runner.header(now);
        const previousRevision =
          previous !== undefined &&
          "binding" in previous &&
          "activatedAt" in previous &&
          previous.binding.kind === "check"
            ? (previous as CheckRevision)
            : undefined;
        const candidate: RuleActivation<CheckBinding> = {
          path,
          source,
          hash: hash(source),
          javascript,
          binding: resolveCheckBinding(
            header,
            live,
            previousRevision,
            dependencies,
          ),
        };
        candidates.set(path, candidate);
        retiredWarnings(path, candidate.binding);
        let before: CheckVerdict | null = null;
        if (
          changedPath &&
          previous !== undefined &&
          "binding" in previous &&
          previous.binding.kind === "check"
        ) {
          try {
            before = evaluateCheck(
              database,
              observed,
              previous as RuleActivation<CheckBinding>,
              now,
              (result) => {
                if (changedPath) telemetry.checkEvaluationFinished(result);
              },
            ).verdict;
          } catch {
            before = {
              state: "unknown",
              detail: "The previous revision could not be evaluated.",
            };
          }
        }
        const after = evaluateCheck(
          database,
          observed,
          candidate,
          now,
          changedPath ? telemetry.checkEvaluationFinished : () => {},
          {
            onRead: (read) => addWarning(unseen(path, read)),
            getRunner: () => runner,
          },
        );
        if (changedPath)
          previews.set(path, {
            path,
            before,
            after: after.verdict,
            measurement: after.measurement,
          });
      } catch (error) {
        reject(path, error);
      }
    }

    for (const path of [...changed].sort()) {
      if (sources.has(path)) continue;
      const previous = current.get(path);
      let before:
        | CheckVerdict
        | ProbeVerdict
        | AlertPreview
        | LensPreview
        | NotificationPolicyPreview
        | null = null;
      let measurement: RuleMeasurement = zeroMeasurement;
      try {
        if (previous !== undefined && !("binding" in previous)) {
          const preview = previewPolicyDecision(previous);
          before = preview.preview;
          measurement = preview.measurement;
        } else if (previous?.binding.kind === "check") {
          const evaluated = evaluateCheck(
            database,
            observed,
            previous as RuleActivation<CheckBinding>,
            now,
            telemetry.checkEvaluationFinished,
          );
          before = evaluated.verdict;
          measurement = evaluated.measurement;
        } else if (previous?.binding.kind === "probe") {
          const evaluated = evaluateProbe(
            database,
            observed,
            previous as RuleActivation<ProbeBinding>,
            now,
            telemetry.probeEvaluationFinished,
          );
          before = evaluated.verdict;
          measurement = evaluated.measurement;
        } else if (previous?.binding.kind === "alert") {
          const preview = previewAlertRule(
            path,
            previous as RuleActivation<AlertBinding>,
          );
          before = preview.preview;
          measurement = preview.measurement;
        } else if (previous?.binding.kind === "lens") {
          const preview = lensProjection().preview(previous as LensActivation);
          before = preview.preview;
          measurement = preview.measurement;
        }
      } catch {
        // A broken or unresolvable previous revision still disappears.
      }
      if (path === notificationPolicyPath)
        previews.set(path, {
          path: notificationPolicyPath,
          before: before as NotificationPolicyPreview | null,
          after: null,
          measurement,
        });
      else if (path.startsWith("lenses/"))
        previews.set(path, {
          path,
          before: before as LensPreview | null,
          after: null,
          measurement,
        });
      else if (path.startsWith("alerts/"))
        previews.set(path, {
          path,
          before: before as AlertPreview | null,
          after: null,
          measurement,
        });
      else if (path.startsWith("probes/"))
        previews.set(path, {
          path,
          before: before as ProbeVerdict | null,
          after: null,
          measurement,
        });
      else
        previews.set(path, {
          path,
          before: before as CheckVerdict | null,
          after: null,
          measurement,
        });
    }

    for (const { path, key, nodeIds, kinds } of nodeLensReads.values()) {
      const kind =
        kinds.size > 1
          ? "attribute or metric"
          : kinds.has("attr")
            ? "attribute"
            : "metric";
      const catalog =
        kinds.size > 1
          ? new Set([...observedKeys("attr"), ...observedKeys("metric")])
          : observedKeys([...kinds][0]!);
      addWarning(
        unobservedLensKeyDiagnostic(path, key, kind, nodeIds.size, catalog),
      );
    }

    if (failures.length > 0)
      return {
        status: 422,
        code: "preview_failed",
        diagnostics: failures.toSorted(diagnosticOrder),
      };

    const allWarnings = warnings.toSorted(diagnosticOrder);
    const changedWarnings = allWarnings.some(
      ({ path }) => path !== undefined && changed.has(path),
    );
    if (changedWarnings && request.ignoreWarnings !== true)
      return {
        status: 422,
        code: "workspace_warnings",
        diagnostics: allWarnings,
        changedWarnings,
      };

    const changes = [...changed].sort().flatMap((path) => {
      const preview = previews.get(path);
      return preview === undefined ? [] : [preview];
    });

    if (request.dryRun !== true) {
      // Activate policy, checks, and probes before alerts so same-push alert
      // activations evaluate and route against updated rules and policy.
      for (const path of [...changed].sort(compareWorkspacePaths)) {
        if (path === notificationPolicyPath) {
          database.setNotificationPolicy(policies.get(path), now);
          continue;
        }
        if (path.startsWith("lenses/")) {
          database.activateLens(path, lenses.get(path));
          continue;
        }
        const revision = database.activateRule(path, now, candidates.get(path));
        activated?.(path, revision);
      }
      onActivated?.(changed);
    }
    return {
      result: {
        state: localState,
        at,
        changes,
        warnings: allWarnings,
        changedWarnings,
      },
    };
  };

  if (request.dryRun === true) {
    return database.withReadSnapshot(runPush);
  }
  database.maintainMetrics(now);
  return database.transact(runPush);
}

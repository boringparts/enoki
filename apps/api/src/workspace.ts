import { createHash } from "node:crypto";

import {
  observedAtSchema,
  type CheckVerdict,
  type LensPreview,
  type TopologySurface,
  type WorkspacePush,
  type WorkspacePushResult,
  type WorkspaceState,
} from "@enoki/core";
import type {
  CenterDatabase,
  LensActivation,
  RuleActivation,
  RuleRevision,
} from "@enoki/db";
import {
  compileRuleWorkspace,
  createCheckRunner,
  createLensRunner,
  createRuleSdk,
  unobservedKeyDiagnostic,
  type CheckRead,
  type LensRead,
  type RuleDiagnostic,
} from "@enoki/engine";

import { createLensProjection } from "./lens-data.ts";
import type { Observability } from "./observability.ts";
import {
  evaluateCheck,
  observationFrame,
  observedCatalog,
  resolveCheckBinding,
} from "./rule-data.ts";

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
      include: ["checks/*.ts", "lenses/*.ts", ".enoki/sdk.d.ts"],
    },
    null,
    2,
  ) + "\n";

function hash(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

export function pullWorkspace(database: CenterDatabase, at: number) {
  const rules = [...database.readRules(), ...database.readLenses()].sort(
    (a, b) => a.path.localeCompare(b.path),
  );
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
};
type WorkspaceResult = { result: WorkspacePushResult } | WorkspaceFailure;

function unseenDiagnostic(
  database: CenterDatabase,
  path: string,
  { nodeId, kind, key }: CheckRead,
  relativeTo?: readonly string[],
): RuleDiagnostic | undefined {
  if (kind === "health") return undefined;
  const attributes =
    kind === "attr" || kind === "fresh"
      ? database.listAttributeKeys(nodeId)
      : [];
  const metrics = kind !== "attr" ? database.listMetricKeys(nodeId) : [];
  const catalog = [...new Set([...attributes, ...metrics])];
  if (
    relativeTo?.some((id) =>
      (kind === "attr"
        ? database.listAttributeKeys(id)
        : database.listMetricKeys(id)
      ).includes(key),
    )
  )
    return undefined;
  return unobservedKeyDiagnostic(path, nodeId, key, catalog);
}

/** Serializes optimistic merge, compilation, reference validation, and real-data preview with activation. */
export function pushWorkspace(
  database: CenterDatabase,
  request: WorkspacePush,
  now: number,
  reportEvaluation: Observability["checkEvaluationFinished"],
  activated?: (path: string, revision: RuleRevision | undefined) => void,
  topologyAt?: (at: number) => TopologySurface,
): WorkspaceResult {
  const at = request.at === undefined ? now : Date.parse(request.at);
  if (!observedAtSchema.safeParse(at).success)
    return { status: 400, code: "invalid_observation_time", diagnostics: [] };

  const runPush = (): WorkspaceResult => {
    const rules = [...database.readRules(), ...database.readLenses()];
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
    const compilation = compileRuleWorkspace(
      createRuleSdk(observedCatalog(database, live, rules)),
      sources,
    );
    if (!compilation.ok)
      return {
        status: 422,
        code: "typecheck_failed",
        diagnostics: [...compilation.diagnostics],
      };

    const candidates = new Map<string, RuleActivation>();
    const lenses = new Map<string, LensActivation>();
    const changes: WorkspacePushResult["changes"] = [];
    const unobserved: RuleDiagnostic[] = [];
    const rejected: RuleDiagnostic[] = [];
    function addUnobserved(
      path: string,
      read: CheckRead,
      relativeTo?: readonly string[],
    ): void {
      if (request.allowUnobserved === true) return;
      const diagnostic = unseenDiagnostic(database, path, read, relativeTo);
      if (
        diagnostic &&
        !unobserved.some(
          ({ path, message }) =>
            diagnostic.path === path && diagnostic.message === message,
        )
      )
        unobserved.push(diagnostic);
    }
    function reject(path: string, error: unknown): void {
      rejected.push({
        path,
        message:
          error instanceof Error
            ? error.message
            : "Could not preview the rule.",
      });
    }
    let projection: ReturnType<typeof createLensProjection> | undefined;
    for (const path of changed) {
      const previous = current.get(path);
      const source = sources.get(path);
      if (path.startsWith("lenses/")) {
        if (!projection) {
          const topology = topologyAt?.(at) ?? observed.topology;
          projection = createLensProjection(
            database,
            {
              ...observed,
              topology,
              nodes: new Map(topology.nodes.map((node) => [node.nodeId, node])),
            },
            now,
          );
        }
        let before: LensPreview | null = null;
        let after: LensPreview | null = null;
        if (previous?.binding.kind === "lens") {
          try {
            before = projection.preview(previous as LensActivation);
          } catch {
            // A broken active lens remains replaceable and removable.
          }
        }
        try {
          if (source !== undefined) {
            const javascript = compilation.javascript.get(path)!;
            const runner = createLensRunner(javascript);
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
                refs: { ...live.refs, ...previous?.binding.refs },
              },
            };
            const onRead = ({ nodeId, kind, key, relative }: LensRead) => {
              if (kind === "attr" || kind === "metric" || kind === "counter") {
                addUnobserved(
                  path,
                  { nodeId, kind, key },
                  relative ? [...observed.nodes.keys()] : undefined,
                );
              }
            };
            after = projection.preview(candidate, onRead, runner);
            lenses.set(path, candidate);
          }
          changes.push({ path, before, after });
        } catch (error) {
          reject(path, error);
        }
        continue;
      }
      let before: CheckVerdict | null = null;
      let after: CheckVerdict | null = null;
      if (previous?.binding.kind === "check") {
        try {
          before = evaluateCheck(
            database,
            observed,
            previous as RuleActivation,
            now,
            reportEvaluation,
          );
        } catch {
          // A broken active revision must remain replaceable and removable.
          before = {
            state: "unknown",
            detail: "The previous revision could not be evaluated.",
          };
        }
      }
      try {
        if (source !== undefined) {
          const javascript = compilation.javascript.get(path)!;
          const runner = createCheckRunner(javascript);
          const candidate = {
            path,
            source,
            hash: hash(source),
            javascript,
            binding: resolveCheckBinding(
              runner.header(now),
              live,
              previous && "activatedAt" in previous ? previous : undefined,
            ),
          };
          candidates.set(path, candidate);
          after = evaluateCheck(
            database,
            observed,
            candidate,
            now,
            reportEvaluation,
            {
              onRead: (read) => addUnobserved(path, read),
              getRunner: () => runner,
            },
          );
        }
        changes.push({ path, before, after });
      } catch (error) {
        reject(path, error);
      }
    }
    if (unobserved.length > 0)
      return { status: 422, code: "unobserved_keys", diagnostics: unobserved };
    if (rejected.length > 0)
      return { status: 422, code: "preview_failed", diagnostics: rejected };

    if (request.dryRun !== true) {
      for (const path of changed) {
        if (path.startsWith("lenses/")) {
          database.activateLens(path, lenses.get(path));
          continue;
        }
        const revision = database.activateRule(path, now, candidates.get(path));
        activated?.(path, revision);
      }
    }
    return { result: { state: localState, at, changes } };
  };

  if (request.dryRun === true) {
    return database.withReadSnapshot(runPush);
  }
  database.maintainMetrics(now);
  return database.transact(runPush);
}

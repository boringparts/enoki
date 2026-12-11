import type { DatabaseSync } from "node:sqlite";

import type { AlertHeader, ProbeHeader, RuleDependencies } from "@enoki/core";

export type LanScopeBinding = {
  ports: [nodeId: string, interfaceName: string, cidr: string][];
  membership?: string | null;
};

export type LanScopeConfirmation = {
  targetId: string;
  publishedAt: number;
  observedAt: number;
  membership: string;
  ports: LanScopeBinding["ports"];
  contradictedAt?: number;
};

type LanScopeConfirmationRow = Omit<
  LanScopeConfirmation,
  "ports" | "contradictedAt"
> & {
  ports: string;
  contradictedAt: number | null;
};

function lanConfirmation({
  ports,
  contradictedAt,
  ...row
}: LanScopeConfirmationRow): LanScopeConfirmation {
  return {
    ...row,
    ports: JSON.parse(ports) as LanScopeBinding["ports"],
    ...(contradictedAt === null ? {} : { contradictedAt }),
  };
}

export type ProbeBinding = {
  kind: "probe";
  header: ProbeHeader;
  sourceId: string;
  targetId?: string;
  /** Stable synthetic endpoint for an address that the observation graph has yet to discover. */
  targetAddress?: {
    address: string;
    scopeKey: string;
    scopeResolved?: true;
    scopeObservedAt?: number;
    lanScope?: LanScopeBinding;
  };
  refs: Record<string, string>;
  /** Static cross-layer reads recorded by the compiler for host-prepared snapshots. */
  dependencies?: RuleDependencies;
};

export type AlertBinding = {
  kind: "alert";
  header: AlertHeader;
  subjectNodeId?: string;
  /** Static cross-layer reads recorded by the compiler for host-prepared snapshots. */
  dependencies?: RuleDependencies;
};

export type RuleBinding = ProbeBinding | AlertBinding;

export type RuleActivation<Binding extends RuleBinding = RuleBinding> = {
  path: string;
  source: string;
  hash: string;
  javascript: string;
  binding: Binding;
};
export type RuleRevision<Binding extends RuleBinding = RuleBinding> =
  RuleActivation<Binding> & {
    revisionId: number;
    activatedAt: number;
    endedAt?: number;
  };
export type ProbeRevision = RuleRevision<ProbeBinding>;
export type AlertRevision = RuleRevision<AlertBinding>;

type RuleRow = {
  revisionId: number;
  path: string;
  source: string;
  hash: string;
  javascript: string;
  binding: string;
  activatedAt: number;
  endedAt: number | null;
};

const revisionColumns = `revision_id AS revisionId, path, source, hash, javascript,
  binding, activated_at AS activatedAt, ended_at AS endedAt`;

function revision({ endedAt, ...row }: RuleRow): RuleRevision {
  return {
    ...row,
    ...(endedAt === null ? {} : { endedAt }),
    binding: JSON.parse(row.binding) as RuleBinding,
  };
}

export function createRuleStore(sqlite: DatabaseSync) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS rule_revisions (
      revision_id INTEGER PRIMARY KEY,
      path TEXT NOT NULL,
      source TEXT NOT NULL,
      hash TEXT NOT NULL,
      javascript TEXT NOT NULL,
      binding TEXT NOT NULL,
      activated_at INTEGER NOT NULL,
      ended_at INTEGER
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS rule_current_path
      ON rule_revisions(path) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS rule_revision_path
      ON rule_revisions(path, revision_id DESC);
    CREATE TABLE IF NOT EXISTS lan_scope_confirmations (
      target_id TEXT NOT NULL,
      published_at INTEGER NOT NULL,
      observed_at INTEGER NOT NULL,
      membership TEXT NOT NULL,
      ports TEXT NOT NULL,
      contradicted_at INTEGER,
      PRIMARY KEY (target_id, published_at)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS lan_scope_confirmation_history
      ON lan_scope_confirmations (observed_at);
  `);
  const confirmationColumns = `target_id AS targetId, published_at AS publishedAt,
    observed_at AS observedAt, membership, ports, contradicted_at AS contradictedAt`;
  const readLanConfirmation = sqlite.prepare(`
    SELECT ${confirmationColumns}
    FROM lan_scope_confirmations WHERE target_id = ? AND published_at = ?
  `);
  const readLanConfirmationsSince = sqlite.prepare(`
    SELECT ${confirmationColumns}
    FROM lan_scope_confirmations WHERE observed_at >= ?
  `);
  const confirmLanScope = sqlite.prepare(`
    INSERT INTO lan_scope_confirmations (target_id, published_at, observed_at, membership, ports)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (target_id, published_at) DO UPDATE SET
      observed_at = excluded.observed_at, membership = excluded.membership,
      ports = excluded.ports, contradicted_at = NULL
    WHERE excluded.observed_at < lan_scope_confirmations.observed_at
      OR (excluded.observed_at = lan_scope_confirmations.observed_at
        AND lan_scope_confirmations.contradicted_at IS NOT NULL
        AND excluded.membership <> lan_scope_confirmations.membership)
  `);
  const recordLanConfirmationContradiction = sqlite.prepare(`
    UPDATE lan_scope_confirmations SET contradicted_at = ?
    WHERE target_id = ? AND published_at = ?
  `);
  const allCurrent = sqlite.prepare(`
    SELECT ${revisionColumns} FROM rule_revisions WHERE ended_at IS NULL ORDER BY path
  `);
  const allAt = sqlite.prepare(`
    SELECT ${revisionColumns} FROM rule_revisions
    WHERE activated_at <= ? AND (ended_at IS NULL OR ended_at > ?) ORDER BY path
  `);
  const allForPath = sqlite.prepare(`
    SELECT ${revisionColumns} FROM rule_revisions WHERE path = ? AND activated_at <= ?
    ORDER BY revision_id DESC
  `);
  const byId = sqlite.prepare(
    `SELECT ${revisionColumns} FROM rule_revisions WHERE revision_id = ?`,
  );
  const forPathAt = sqlite.prepare(`
    SELECT ${revisionColumns} FROM rule_revisions
    WHERE path = ? AND activated_at <= ? AND (ended_at IS NULL OR ended_at > ?)
    ORDER BY revision_id DESC LIMIT 1
  `);
  const pathLifespan = sqlite.prepare(`
    SELECT min(activated_at) AS firstActivatedAt,
      max(CASE WHEN ended_at <= ? THEN ended_at END) AS latestEndedAt
    FROM rule_revisions WHERE path = ?
  `);
  const byAddressTarget = sqlite.prepare(`
    SELECT binding, activated_at AS activatedAt FROM rule_revisions
    WHERE activated_at <= ?
      AND json_extract(binding, '$.kind') = 'probe'
      AND json_extract(binding, '$.targetId') = ?
      AND json_type(binding, '$.targetAddress') = 'object'
    ORDER BY activated_at DESC, revision_id DESC LIMIT 1
  `);
  const hasNodeReference = sqlite.prepare(`
    SELECT 1 FROM rule_revisions
    WHERE activated_at <= ? AND (ended_at IS NULL OR ended_at > ?)
      AND json_extract(binding, '$.kind') = 'probe'
      AND (json_extract(binding, '$.sourceId') = ? OR json_extract(binding, '$.targetId') = ?)
    LIMIT 1
  `);
  const rulesReferencingNode = sqlite.prepare(`
    SELECT ${revisionColumns} FROM rule_revisions
    WHERE activated_at <= ? AND (ended_at IS NULL OR ended_at > ?)
      AND json_extract(binding, '$.kind') = 'probe'
      AND (json_extract(binding, '$.sourceId') = ? OR json_extract(binding, '$.targetId') = ?)
    ORDER BY path
  `);
  const byTargetScopeKey = sqlite.prepare(`
    SELECT DISTINCT activated_at AS activatedAt FROM rule_revisions
    WHERE activated_at <= ?
      AND json_extract(binding, '$.kind') = 'probe'
      AND json_extract(binding, '$.targetAddress.scopeKey') = ?
    ORDER BY activated_at DESC LIMIT 4
  `);
  const end = sqlite.prepare(
    "UPDATE rule_revisions SET ended_at = ? WHERE path = ? AND ended_at IS NULL",
  );
  const insert = sqlite.prepare(`
    INSERT INTO rule_revisions (path, source, hash, javascript, binding, activated_at)
    VALUES (?, ?, ?, ?, ?, ?) RETURNING ${revisionColumns}
  `);

  function readRules(at: number | undefined, kind: "probe"): ProbeRevision[];
  function readRules(at: number | undefined, kind: "alert"): AlertRevision[];
  function readRules(at?: number): RuleRevision[];
  function readRules(at?: number, kind?: RuleBinding["kind"]): RuleRevision[] {
    const rows = at === undefined ? allCurrent.all() : allAt.all(at, at);
    const parsed = (rows as RuleRow[]).map(revision);
    return kind === undefined
      ? parsed
      : parsed.filter((item) => item.binding.kind === kind);
  }

  function readRuleHistory(
    path: string,
    at: number,
    kind: "probe",
  ): ProbeRevision[];
  function readRuleHistory(
    path: string,
    at: number,
    kind: "alert",
  ): AlertRevision[];
  function readRuleHistory(path: string, at: number): RuleRevision[];
  function readRuleHistory(
    path: string,
    at: number,
    kind?: RuleBinding["kind"],
  ): RuleRevision[] {
    const parsed = (allForPath.all(path, at) as RuleRow[]).map(revision);
    return kind === undefined
      ? parsed
      : parsed.filter((item) => item.binding.kind === kind);
  }

  function readRuleRevision(
    revisionId: number,
    kind: "probe",
  ): ProbeRevision | undefined;
  function readRuleRevision(
    revisionId: number,
    kind: "alert",
  ): AlertRevision | undefined;
  function readRuleRevision(revisionId: number): RuleRevision | undefined;
  function readRuleRevision(
    revisionId: number,
    kind?: RuleBinding["kind"],
  ): RuleRevision | undefined {
    const row = byId.get(revisionId) as RuleRow | undefined;
    if (row === undefined) return undefined;
    const parsed = revision(row);
    if (kind !== undefined && parsed.binding.kind !== kind) return undefined;
    return parsed;
  }

  function readRuleAt(
    path: string,
    at: number,
    kind: "probe",
  ): ProbeRevision | undefined;
  function readRuleAt(
    path: string,
    at: number,
    kind: "alert",
  ): AlertRevision | undefined;
  function readRuleAt(path: string, at: number): RuleRevision | undefined;
  function readRuleAt(
    path: string,
    at: number,
    kind?: RuleBinding["kind"],
  ): RuleRevision | undefined {
    const row = forPathAt.get(path, at, at) as RuleRow | undefined;
    if (row === undefined) return undefined;
    const parsed = revision(row);
    if (kind !== undefined && parsed.binding.kind !== kind) return undefined;
    return parsed;
  }

  return {
    readLanConfirmation(
      targetId: string,
      publishedAt: number,
    ): LanScopeConfirmation | undefined {
      const stored = readLanConfirmation.get(targetId, publishedAt) as
        | LanScopeConfirmationRow
        | undefined;
      return stored === undefined ? undefined : lanConfirmation(stored);
    },
    readLanConfirmationsSince(at: number): LanScopeConfirmation[] {
      return (
        readLanConfirmationsSince.all(at) as LanScopeConfirmationRow[]
      ).map(lanConfirmation);
    },
    confirmLanScope(
      targetId: string,
      publishedAt: number,
      observedAt: number,
      membership: string,
      ports: LanScopeBinding["ports"],
    ): void {
      confirmLanScope.run(
        targetId,
        publishedAt,
        observedAt,
        membership,
        JSON.stringify(ports),
      );
    },
    recordLanConfirmationContradiction(
      { targetId, publishedAt }: LanScopeConfirmation,
      contradictedAt: number | undefined,
    ): void {
      recordLanConfirmationContradiction.run(
        contradictedAt ?? null,
        targetId,
        publishedAt,
      );
    },
    readRules,
    readRuleHistory,
    readRuleRevision,
    readRuleAt,
    /** Distinguishes never-registered rule paths from rules inactive at `at`. */
    readRuleLifespan(
      path: string,
      at: number,
    ): { firstActivatedAt: number; latestEndedAt?: number } | undefined {
      const row = pathLifespan.get(at, path) as
        | { firstActivatedAt: number | null; latestEndedAt: number | null }
        | undefined;
      if (row === undefined || row.firstActivatedAt === null) return undefined;
      return {
        firstActivatedAt: row.firstActivatedAt,
        ...(row.latestEndedAt === null
          ? {}
          : { latestEndedAt: row.latestEndedAt }),
      };
    },
    readAddressTarget(nodeId: string, at: number) {
      const row = byAddressTarget.get(at, nodeId) as
        | Pick<RuleRow, "binding" | "activatedAt">
        | undefined;
      return row === undefined
        ? undefined
        : {
            ...row,
            binding: JSON.parse(row.binding) as ProbeBinding,
          };
    },
    /** Checks whether any probe active at `at` references `nodeId` as source or target. */
    hasRuleReferenceToNode(nodeId: string, at: number): boolean {
      return hasNodeReference.get(at, at, nodeId, nodeId) !== undefined;
    },
    readRulesReferencingNode(nodeId: string, at: number): ProbeRevision[] {
      return (
        rulesReferencingNode.all(at, at, nodeId, nodeId) as RuleRow[]
      ).map(revision) as ProbeRevision[];
    },
    readAddressTargetTimes(scopeKey: string, at: number): number[] {
      return (
        byTargetScopeKey.all(at, scopeKey) as { activatedAt: number }[]
      ).map(({ activatedAt }) => activatedAt);
    },
    /** Closes the previous revision even on deletion, keeping its historical source available. */
    activateRule(
      path: string,
      at: number,
      rule?: RuleActivation,
    ): RuleRevision | undefined {
      end.run(at, path);
      if (rule === undefined) return undefined;
      return revision(
        insert.get(
          path,
          rule.source,
          rule.hash,
          rule.javascript,
          JSON.stringify(rule.binding),
          at,
        ) as RuleRow,
      );
    },
  };
}

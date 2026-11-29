import type { DatabaseSync } from "node:sqlite";

import type { CheckHeader } from "@enoki/core";

export type CheckBinding = {
  kind: "check";
  header: CheckHeader;
  sourceId: string;
  targetId?: string;
  /** Stable synthetic endpoint for an address that the observation graph has yet to discover. */
  targetAddress?: { address: string; scopeKey: string; scopeResolved?: true };
  refs: Record<string, string>;
};

export type RuleActivation = {
  path: string;
  source: string;
  hash: string;
  javascript: string;
  binding: CheckBinding;
};
export type RuleRevision = RuleActivation & {
  revisionId: number;
  activatedAt: number;
};
type RuleRow = Omit<RuleRevision, "binding"> & { binding: string };

const revisionColumns = `revision_id AS revisionId, path, source, hash, javascript,
  binding, activated_at AS activatedAt`;

function revision(row: RuleRow): RuleRevision {
  return { ...row, binding: JSON.parse(row.binding) as CheckBinding };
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
  const byAddressTarget = sqlite.prepare(`
    SELECT binding, activated_at AS activatedAt FROM rule_revisions
    WHERE activated_at <= ? AND json_extract(binding, '$.targetId') = ?
      AND json_type(binding, '$.targetAddress') = 'object'
    ORDER BY activated_at DESC, revision_id DESC LIMIT 1
  `);
  const end = sqlite.prepare(
    "UPDATE rule_revisions SET ended_at = ? WHERE path = ? AND ended_at IS NULL",
  );
  const insert = sqlite.prepare(`
    INSERT INTO rule_revisions (path, source, hash, javascript, binding, activated_at)
    VALUES (?, ?, ?, ?, ?, ?) RETURNING ${revisionColumns}
  `);
  return {
    readRules(at?: number): RuleRevision[] {
      const rows = at === undefined ? allCurrent.all() : allAt.all(at, at);
      return (rows as RuleRow[]).map(revision);
    },
    readRuleHistory(path: string, at: number): RuleRevision[] {
      return (allForPath.all(path, at) as RuleRow[]).map(revision);
    },
    readRuleRevision(revisionId: number): RuleRevision | undefined {
      const row = byId.get(revisionId) as RuleRow | undefined;
      return row === undefined ? undefined : revision(row);
    },
    readAddressTarget(nodeId: string, at: number) {
      const row = byAddressTarget.get(at, nodeId) as
        | Pick<RuleRow, "binding" | "activatedAt">
        | undefined;
      return row === undefined
        ? undefined
        : { ...row, binding: JSON.parse(row.binding) as CheckBinding };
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

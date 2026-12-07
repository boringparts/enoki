import type { DatabaseSync } from "node:sqlite";

import {
  collectorErrors,
  decodeCaseEntryId,
  deriveNodeIndicator,
  encodeCaseEntryCursor,
  encodeCaseEntryId,
  encodeDisconnectionRecordRef,
  encodeTimelineEventRef,
  withAlertIndicators,
  type CaseEntriesResponse,
  type CaseEntry,
  type CaseEntryDetail,
  type CaseEntryInput,
  type CaseRecord,
  type CaseIndex,
  type CaseResolution,
  type CreateCase,
  type DisconnectionRecord,
  type DisconnectionRecordSummary,
  type Guardrail,
  type NodeSurface,
  type Retirement,
  type TimelineCursor,
  type TimelineEventEntry,
} from "@enoki/core";

import { collectTimelineSlice } from "./timeline-cursor.ts";

type RetirementRecord = Retirement & { title: string; snapshotAt: number };
type RetirementRow = Omit<RetirementRecord, "rebindTo"> & {
  rebindTo: string | null;
};

function normalizeRetiredSnapshot(raw: Record<string, unknown>): NodeSurface {
  const {
    nodeCheckState: _legacyCheckState,
    highestAlertSeverity: _prevSeverity,
    ...rest
  } = raw;
  const onlineState =
    rest["onlineState"] === "up" ||
    rest["onlineState"] === "asleep" ||
    rest["onlineState"] === "offline" ||
    rest["onlineState"] === "unmanaged"
      ? rest["onlineState"]
      : "unmanaged";
  return {
    ...(rest as Omit<NodeSurface, "activeAlerts" | "nodeIndicator">),
    onlineState,
    activeAlerts: [],
    nodeIndicator: deriveNodeIndicator({ onlineState, activeAlerts: [] }),
  };
}

function retirement({ rebindTo, ...row }: RetirementRow): RetirementRecord {
  return rebindTo === null ? row : { ...row, rebindTo };
}

type CaseRow = {
  caseId: string;
  title: string;
  verdict: string;
  nodeIds: string;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  resolution: string | null;
};

type CaseEntryRow = {
  id: number;
  kind: CaseEntryInput["kind"];
  text: string;
  at: number;
};

function toCaseEntry({ id, kind, text, at }: CaseEntryRow): CaseEntry {
  return {
    entryId: encodeCaseEntryId(id),
    kind,
    text,
    at,
  };
}

function caseIndex({
  caseId,
  title,
  verdict,
  nodeIds,
  createdAt,
  updatedAt,
  archivedAt,
}: CaseRow): CaseIndex {
  return {
    caseId,
    title,
    verdict,
    verdictScope: "current",
    nodeIds: JSON.parse(nodeIds) as string[],
    createdAt,
    updatedAt,
    ...(archivedAt === null ? {} : { archivedAt }),
  };
}

export function createKnowledgeStore(sqlite: DatabaseSync) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS guardrails (
      node_id TEXT NOT NULL PRIMARY KEY,
      value TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS retirements (
      node_id TEXT NOT NULL PRIMARY KEY,
      retired_at INTEGER NOT NULL,
      snapshot_at INTEGER NOT NULL,
      title TEXT NOT NULL,
      rebind_to TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS retirement_by_time ON retirements(retired_at, node_id);
    CREATE TABLE IF NOT EXISTS case_files (
      case_id TEXT NOT NULL PRIMARY KEY,
      title TEXT NOT NULL,
      verdict TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      archived_at INTEGER,
      resolution TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cases_by_archived_at
      ON case_files(archived_at) WHERE archived_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS case_nodes (
      case_id TEXT NOT NULL REFERENCES case_files(case_id),
      node_id TEXT NOT NULL,
      PRIMARY KEY (case_id, node_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cases_by_node ON case_nodes(node_id);
    CREATE TABLE IF NOT EXISTS case_entries (
      id INTEGER PRIMARY KEY,
      case_id TEXT NOT NULL REFERENCES case_files(case_id),
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS entries_by_case ON case_entries(case_id, id);
    CREATE INDEX IF NOT EXISTS entries_by_case_time ON case_entries(case_id, at, id);
  `);
  if (
    !sqlite
      .prepare(
        "SELECT 1 FROM pragma_table_info('retirements') WHERE name = 'snapshot'",
      )
      .get()
  ) {
    sqlite.exec("ALTER TABLE retirements ADD COLUMN snapshot TEXT");
  }
  // A retired snapshot can outlive the observations it came from. Upgrade its
  // frozen evidence in place so later declarations cannot change its history.
  const oldSnapshots = sqlite.prepare(
    "SELECT node_id, snapshot FROM retirements WHERE json_type(snapshot, '$.addressConflicts') = 'array'",
  );
  const replaceSnapshot = sqlite.prepare(
    "UPDATE retirements SET snapshot = ? WHERE node_id = ? AND snapshot = ?",
  );
  for (const row of oldSnapshots.all()) {
    const {
      healthState,
      coverageState: _coverage,
      addressConflicts,
      ...node
    } = JSON.parse(String(row.snapshot)) as Omit<
      NodeSurface,
      "onlineState" | "topologyConflicts" | "activeAlerts" | "nodeIndicator"
    > & {
      nodeCheckState?: string;
      nodeIndicator?: string;
      healthState: "up" | "asleep" | "unknown";
      coverageState: string;
      addressConflicts: Omit<
        Extract<NodeSurface["topologyConflicts"][number], { kind: "address" }>,
        "kind"
      >[];
    };
    const onlineState =
      node.claimAuthority === "neighbor"
        ? "unmanaged"
        : healthState === "unknown"
          ? "offline"
          : healthState;
    const { nodeCheckState: _dropCheckState, ...restNode } = node;
    const snapshot = withAlertIndicators(
      {
        ...restNode,
        onlineState,
        activeAlerts: [],
        nodeIndicator: deriveNodeIndicator({ onlineState, activeAlerts: [] }),
        topologyConflicts: addressConflicts.map((entry) => ({
          kind: "address",
          ...entry,
        })),
        ...collectorErrors(node.attributes),
      },
      [],
    );
    replaceSnapshot.run(JSON.stringify(snapshot), row.node_id!, row.snapshot!);
  }
  const legacySixStateSnapshots = sqlite.prepare(`
    SELECT node_id, snapshot FROM retirements
    WHERE snapshot IS NOT NULL AND (
      json_type(snapshot, '$.nodeCheckState') IS NOT NULL
      OR json_type(snapshot, '$.activeAlerts') IS NULL
      OR json_extract(snapshot, '$.nodeIndicator') IN ('unknown', 'unchecked')
    )
  `);
  for (const row of legacySixStateSnapshots.all()) {
    const parsed = JSON.parse(String(row.snapshot)) as Record<string, unknown>;
    const normalized = normalizeRetiredSnapshot(parsed);
    replaceSnapshot.run(
      JSON.stringify(normalized),
      row.node_id!,
      row.snapshot!,
    );
  }
  // Collections no longer inline frozen snapshots. Fold older retirement evidence
  // into the same lightweight references so retired node detail stays readable.
  const legacyDisconnectionSnapshots = sqlite.prepare(`
    SELECT node_id, snapshot FROM retirements
    WHERE EXISTS (
      SELECT 1 FROM json_each(snapshot, '$.disconnectionRecords') record
      WHERE json_type(record.value, '$.frozenSnapshot') IS NOT NULL
    )
  `);
  for (const row of legacyDisconnectionSnapshots.all()) {
    const snapshot = JSON.parse(String(row.snapshot)) as Omit<
      NodeSurface,
      "disconnectionRecords"
    > & {
      disconnectionRecords?: Array<
        DisconnectionRecord | DisconnectionRecordSummary
      >;
    };
    if (snapshot.disconnectionRecords === undefined) continue;
    const disconnectionRecords = snapshot.disconnectionRecords.map((record) => {
      if (!("frozenSnapshot" in record)) return record;
      const { frozenSnapshot, ...rest } = record;
      const recent = (frozenSnapshot as { recent?: unknown }).recent;
      return {
        ...rest,
        eventRef: encodeDisconnectionRecordRef(rest),
        snapshotSummary: {
          bytes: Buffer.byteLength(JSON.stringify(frozenSnapshot)),
          entries: Array.isArray(recent) ? recent.length : 0,
        },
      };
    });
    replaceSnapshot.run(
      JSON.stringify({ ...snapshot, disconnectionRecords }),
      row.node_id!,
      row.snapshot!,
    );
  }
  const getSnapshot = sqlite.prepare(
    "SELECT snapshot FROM retirements WHERE node_id = ?",
  );
  const missingSnapshots = sqlite.prepare(
    "SELECT node_id AS nodeId, snapshot_at AS snapshotAt FROM retirements WHERE snapshot IS NULL",
  );
  const setSnapshot = sqlite.prepare(
    "UPDATE retirements SET snapshot = ? WHERE node_id = ? AND snapshot IS NULL",
  );
  if (
    !sqlite
      .prepare(
        "SELECT 1 FROM pragma_table_info('guardrails') WHERE name = 'created_at'",
      )
      .get()
  ) {
    // Previous databases retained only the latest edit time as evidence of a reference.
    sqlite.exec(
      "BEGIN; ALTER TABLE guardrails ADD COLUMN created_at INTEGER; UPDATE guardrails SET created_at = updated_at; COMMIT",
    );
  }
  const getGuardrail = sqlite.prepare(
    "SELECT value FROM guardrails WHERE node_id = ?",
  );
  const hasGuardrail = sqlite.prepare(
    "SELECT 1 FROM guardrails WHERE node_id = ? AND created_at <= ? LIMIT 1",
  );
  const listGuardrails = sqlite.prepare(
    "SELECT node_id AS nodeId, value FROM guardrails WHERE created_at <= ? ORDER BY node_id",
  );
  const setGuardrail = sqlite.prepare(`
    INSERT INTO guardrails(node_id, value, created_at, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(node_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  const mergeGuardrail = sqlite.prepare(`
    INSERT INTO guardrails(node_id, value, created_at, updated_at)
    SELECT ?, value, created_at, updated_at FROM guardrails WHERE node_id = ?
    ON CONFLICT(node_id) DO UPDATE SET
      value = CASE WHEN excluded.updated_at > guardrails.updated_at THEN excluded.value ELSE guardrails.value END,
      updated_at = max(guardrails.updated_at, excluded.updated_at),
      created_at = min(guardrails.created_at, excluded.created_at)
  `);
  const deleteGuardrail = sqlite.prepare(
    "DELETE FROM guardrails WHERE node_id = ?",
  );
  const parseGuardrail = (value: string) => JSON.parse(value) as Guardrail;
  const insertRetirement = sqlite.prepare(
    "INSERT INTO retirements(node_id, retired_at, snapshot_at, title, rebind_to) VALUES (?, ?, ?, ?, ?)",
  );
  const retirementColumns = `
    node_id AS nodeId, retired_at AS retiredAt, snapshot_at AS snapshotAt, title, rebind_to AS rebindTo
  `;
  const getRetirement = sqlite.prepare(
    `SELECT ${retirementColumns} FROM retirements WHERE node_id = ? AND retired_at <= ?`,
  );
  const retirementByTitle = sqlite.prepare(
    "SELECT node_id AS nodeId FROM retirements WHERE title = ? AND retired_at <= ?",
  );
  const retirementIds = sqlite.prepare(
    `SELECT node_id AS nodeId FROM retirements WHERE retired_at <= ?
       AND (? IS NULL OR (retired_at, rowid) < (SELECT retired_at, rowid FROM retirements WHERE node_id = ?))`,
  );
  const retirementTimelineAll = sqlite.prepare(`
    SELECT ${retirementColumns} FROM retirements WHERE retired_at BETWEEN ? AND ?
    ORDER BY retired_at DESC
  `);
  const retirementTimelineByNode = sqlite.prepare(`
    SELECT ${retirementColumns} FROM retirements WHERE node_id = ? AND retired_at BETWEEN ? AND ?
    ORDER BY retired_at DESC
  `);
  const retirementByRef = sqlite.prepare(`
    SELECT ${retirementColumns} FROM retirements WHERE node_id = ? AND retired_at = ?
    LIMIT 1
  `);
  const mergeRetirement = sqlite.prepare(`
    INSERT INTO retirements(node_id, retired_at, snapshot_at, title, rebind_to, snapshot)
    SELECT ?, retired_at, snapshot_at, title, rebind_to, snapshot FROM retirements WHERE node_id = ?
    ON CONFLICT(node_id) DO UPDATE SET retired_at = excluded.retired_at, snapshot_at = excluded.snapshot_at,
      title = excluded.title, rebind_to = excluded.rebind_to, snapshot = excluded.snapshot WHERE excluded.retired_at < retirements.retired_at
  `);
  const deleteRetirement = sqlite.prepare(
    "DELETE FROM retirements WHERE node_id = ?",
  );
  const mergeRebindTarget = sqlite.prepare(
    "UPDATE retirements SET rebind_to = ? WHERE rebind_to = ?",
  );
  const caseColumns = `
    case_id AS caseId, title, verdict, created_at AS createdAt, updated_at AS updatedAt,
    archived_at AS archivedAt, resolution,
    (SELECT json_group_array(node_id ORDER BY node_id) FROM case_nodes WHERE case_id = case_files.case_id) AS nodeIds
  `;
  const getCase = sqlite.prepare(
    `SELECT ${caseColumns} FROM case_files WHERE case_id = ?`,
  );
  const listCases = sqlite.prepare(`
    SELECT ${caseColumns} FROM case_files
    ORDER BY archived_at IS NOT NULL, coalesce(archived_at, updated_at) DESC, case_id
  `);
  const listCasesAt = sqlite.prepare(`
    SELECT ${caseColumns} FROM case_files
    WHERE created_at <= ?
      AND (? IS NULL OR EXISTS (SELECT 1 FROM case_nodes WHERE case_id = case_files.case_id AND node_id = ?))
    ORDER BY (archived_at IS NOT NULL AND archived_at <= ?),
             coalesce(CASE WHEN archived_at <= ? THEN archived_at END, updated_at) DESC,
             case_id ASC
  `);
  const hasCaseNode = sqlite.prepare(`
    SELECT 1 FROM case_nodes cn
    JOIN case_files cf ON cf.case_id = cn.case_id
    WHERE cn.node_id = ? AND cf.created_at <= ?
    LIMIT 1
  `);
  const archivedCasesAll = sqlite.prepare(`
    SELECT ${caseColumns} FROM case_files WHERE archived_at BETWEEN ? AND ?
    ORDER BY archived_at DESC
  `);
  const archivedCasesByNode = sqlite.prepare(`
    SELECT ${caseColumns} FROM case_files
    WHERE archived_at BETWEEN ? AND ?
      AND EXISTS (SELECT 1 FROM case_nodes cn WHERE cn.case_id = case_files.case_id AND cn.node_id = ?)
    ORDER BY archived_at DESC
  `);
  const archivedCaseByRef = sqlite.prepare(`
    SELECT ${caseColumns} FROM case_files WHERE case_id = ? AND archived_at = ?
    LIMIT 1
  `);
  const addCase = sqlite.prepare(`
    INSERT INTO case_files(case_id, title, verdict, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
  `);
  const addCaseNode = sqlite.prepare(
    "INSERT INTO case_nodes VALUES (?, ?) ON CONFLICT DO NOTHING",
  );
  const rebindCaseNodes = sqlite.prepare(`
    INSERT INTO case_nodes(case_id, node_id)
    SELECT case_id, ? FROM case_nodes WHERE node_id = ? ON CONFLICT DO NOTHING
  `);
  const deleteCaseNodes = sqlite.prepare(
    "DELETE FROM case_nodes WHERE node_id = ?",
  );
  const getEntries = sqlite.prepare(
    "SELECT id, kind, text, at FROM case_entries WHERE case_id = ? ORDER BY at ASC, id ASC",
  );
  const getEntriesAt = sqlite.prepare(
    "SELECT id, kind, text, at FROM case_entries WHERE case_id = ? AND at <= ? ORDER BY at ASC, id ASC",
  );
  const getEntry = sqlite.prepare(
    "SELECT id, kind, text, at FROM case_entries WHERE case_id = ? AND id = ?",
  );
  const pageEntries = sqlite.prepare(`
    SELECT id, kind, text, at FROM case_entries
    WHERE case_id = ? AND at BETWEEN ? AND ?
    ORDER BY at ASC, id ASC
    LIMIT ?
  `);
  const pageEntriesAfterCursor = sqlite.prepare(`
    SELECT id, kind, text, at FROM case_entries
    WHERE case_id = ? AND at BETWEEN ? AND ?
      AND (at > ? OR (at = ? AND id > ?))
    ORDER BY at ASC, id ASC
    LIMIT ?
  `);
  const writeVerdict = sqlite.prepare(
    "UPDATE case_files SET verdict = ?, updated_at = ? WHERE case_id = ?",
  );
  const touchCase = sqlite.prepare(
    "UPDATE case_files SET updated_at = ? WHERE case_id = ?",
  );
  const addEntry = sqlite.prepare(
    "INSERT INTO case_entries(case_id, kind, text, at) VALUES (?, ?, ?, ?) RETURNING id",
  );
  const closeCase = sqlite.prepare(`
    UPDATE case_files SET verdict = ?, updated_at = ?, archived_at = ?, resolution = ?
    WHERE case_id = ?
  `);

  function record(row: CaseRow, at?: number): CaseRecord {
    const archived =
      row.archivedAt !== null && (at === undefined || row.archivedAt <= at);
    const entries = (
      (at === undefined
        ? getEntries.all(row.caseId)
        : getEntriesAt.all(row.caseId, at)) as CaseEntryRow[]
    ).map(toCaseEntry);
    return {
      ...caseIndex({ ...row, archivedAt: archived ? row.archivedAt : null }),
      entries,
      ...(archived && row.resolution !== null
        ? { resolution: JSON.parse(row.resolution) as CaseResolution }
        : {}),
    };
  }
  function readCase(caseId: string, at?: number): CaseRecord | undefined {
    const row = getCase.get(caseId) as CaseRow | undefined;
    if (row === undefined || (at !== undefined && row.createdAt > at))
      return undefined;
    return record(row, at);
  }

  function rebindCaseKnowledge(nodeId: string, aliasId: string): void {
    rebindCaseNodes.run(nodeId, aliasId);
    deleteCaseNodes.run(aliasId);
  }

  function retirementTimelineEntry(
    row: RetirementRow,
  ): Extract<TimelineEventEntry, { kind: "nodeRetired" }> {
    const { snapshotAt: _snapshotAt, ...rest } = retirement(row);
    const event = {
      ...rest,
      kind: "nodeRetired" as const,
      observedAt: rest.retiredAt,
    };
    return { ...event, eventRef: encodeTimelineEventRef(event) };
  }

  function caseTimelineEntry(
    row: CaseRow,
  ): Extract<TimelineEventEntry, { kind: "caseArchived" }> {
    const event = {
      kind: "caseArchived" as const,
      observedAt: row.archivedAt!,
      caseId: row.caseId,
      title: row.title,
      verdict: row.verdict,
      nodeIds: caseIndex(row).nodeIds,
    };
    return { ...event, eventRef: encodeTimelineEventRef(event) };
  }

  return {
    missingRetirementSnapshots(): { nodeId: string; snapshotAt: number }[] {
      return missingSnapshots.all() as { nodeId: string; snapshotAt: number }[];
    },
    readRetirementSnapshot(nodeId: string): NodeSurface | undefined {
      const row = getSnapshot.get(nodeId) as
        | { snapshot: string | null }
        | undefined;
      return row?.snapshot == null
        ? undefined
        : normalizeRetiredSnapshot(
            JSON.parse(row.snapshot) as Record<string, unknown>,
          );
    },
    freezeRetirementSnapshot(nodeId: string, node: NodeSurface): void {
      setSnapshot.run(JSON.stringify(node), nodeId);
    },
    /** Identity merges can reinsert legacy rows, so rowid only breaks ties at the same retirement time. */
    readRetiredNodeIds(at: number, beforeRetirementOf?: string): Set<string> {
      return new Set(
        (
          retirementIds.all(
            at,
            beforeRetirementOf ?? null,
            beforeRetirementOf ?? null,
          ) as { nodeId: string }[]
        ).map(({ nodeId }) => nodeId),
      );
    },
    readRetirement(nodeId: string, at: number): RetirementRecord | undefined {
      const row = getRetirement.get(nodeId, at) as RetirementRow | undefined;
      return row === undefined ? undefined : retirement(row);
    },
    readRetiredNodeIdByTitle(title: string, at: number): string | undefined {
      const rows = retirementByTitle.all(title, at) as { nodeId: string }[];
      return rows.length === 1 ? rows[0]!.nodeId : undefined;
    },
    readRetirementTimelineEntries(
      from: number,
      at: number,
      limit: number,
      options?: {
        cursor?: TimelineCursor | undefined;
        nodeId?: string | undefined;
      },
    ): Extract<TimelineEventEntry, { kind: "nodeRetired" }>[] {
      const upperAt =
        options?.cursor === undefined
          ? at
          : Math.min(at, options.cursor.observedAt);
      if (upperAt < from) return [];
      const rows = (
        options?.nodeId === undefined
          ? retirementTimelineAll.iterate(from, upperAt)
          : retirementTimelineByNode.iterate(options.nodeId, from, upperAt)
      ) as Iterable<RetirementRow>;
      return collectTimelineSlice(
        rows,
        retirementTimelineEntry,
        limit,
        options?.cursor,
      );
    },
    readRetirementTimelineEvent(
      nodeId: string,
      retiredAt: number,
      at: number,
    ): TimelineEventEntry | undefined {
      if (retiredAt > at) return undefined;
      const row = retirementByRef.get(nodeId, retiredAt) as
        | RetirementRow
        | undefined;
      return row === undefined ? undefined : retirementTimelineEntry(row);
    },
    writeRetirement({
      nodeId,
      retiredAt,
      snapshotAt,
      title,
      rebindTo,
    }: RetirementRecord): void {
      insertRetirement.run(
        nodeId,
        retiredAt,
        snapshotAt,
        title,
        rebindTo ?? null,
      );
    },
    moveNodeKnowledge(
      to: string,
      from: string,
      guardrail: Guardrail | undefined,
      at: number,
    ): void {
      if (guardrail !== undefined)
        setGuardrail.run(to, JSON.stringify(guardrail), at, at);
      deleteGuardrail.run(from);
      rebindCaseKnowledge(to, from);
    },
    readCase,
    readCaseMeta(caseId: string): CaseIndex | undefined {
      const row = getCase.get(caseId) as CaseRow | undefined;
      return row === undefined ? undefined : caseIndex(row);
    },
    readCaseIndex: (): CaseIndex[] =>
      (listCases.all() as CaseRow[]).map(caseIndex),
    readCasesAt(
      at: number,
      options: {
        nodeId?: string;
        includeEntries: boolean;
        includeResolution: boolean;
      },
    ): (CaseIndex & {
      entries?: CaseEntry[];
      resolution?: CaseResolution;
    })[] {
      const rows = listCasesAt.all(
        at,
        options.nodeId ?? null,
        options.nodeId ?? null,
        at,
        at,
      ) as CaseRow[];
      return rows.map((row) => {
        const archived = row.archivedAt !== null && row.archivedAt <= at;
        return {
          ...caseIndex({
            ...row,
            archivedAt: archived ? row.archivedAt : null,
          }),
          ...(options.includeEntries
            ? {
                entries: (
                  getEntriesAt.all(row.caseId, at) as CaseEntryRow[]
                ).map(toCaseEntry),
              }
            : {}),
          ...(options.includeResolution && archived && row.resolution !== null
            ? { resolution: JSON.parse(row.resolution) as CaseResolution }
            : {}),
        };
      });
    },
    readCaseEntries(
      caseId: string,
      {
        from,
        at,
        limit,
        cursor,
      }: {
        from?: number;
        at: number;
        limit: number;
        cursor?: { at: number; id: number };
      },
    ): CaseEntriesResponse | undefined {
      const row = getCase.get(caseId) as CaseRow | undefined;
      if (row === undefined || row.createdAt > at) return undefined;
      const effectiveFrom = from ?? row.createdAt;
      const rows = (
        cursor === undefined
          ? pageEntries.all(caseId, effectiveFrom, at, limit + 1)
          : pageEntriesAfterCursor.all(
              caseId,
              effectiveFrom,
              at,
              cursor.at,
              cursor.at,
              cursor.id,
              limit + 1,
            )
      ) as CaseEntryRow[];
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const last = pageRows.at(-1);
      const nextCursor =
        hasMore && last !== undefined
          ? encodeCaseEntryCursor(last.at, last.id)
          : undefined;
      return {
        at,
        from: effectiveFrom,
        caseId,
        entries: pageRows.map(toCaseEntry),
        ...(nextCursor === undefined ? {} : { nextCursor }),
      };
    },
    readCaseEntry(
      caseId: string,
      entryId: string,
    ): CaseEntryDetail | undefined {
      const id = decodeCaseEntryId(entryId);
      if (id === undefined) return undefined;
      const row = getEntry.get(caseId, id) as CaseEntryRow | undefined;
      return row === undefined ? undefined : { caseId, ...toCaseEntry(row) };
    },
    hasCaseReferenceToNode(nodeId: string, at: number): boolean {
      return hasCaseNode.get(nodeId, at) !== undefined;
    },
    hasGuardrailAt(nodeId: string, at: number): boolean {
      return hasGuardrail.get(nodeId, at) !== undefined;
    },
    readCaseTimelineEntries(
      from: number,
      at: number,
      limit: number,
      options?: {
        cursor?: TimelineCursor | undefined;
        nodeId?: string | undefined;
      },
    ): Extract<TimelineEventEntry, { kind: "caseArchived" }>[] {
      const upperAt =
        options?.cursor === undefined
          ? at
          : Math.min(at, options.cursor.observedAt);
      if (upperAt < from) return [];
      const rows = (
        options?.nodeId === undefined
          ? archivedCasesAll.iterate(from, upperAt)
          : archivedCasesByNode.iterate(from, upperAt, options.nodeId)
      ) as Iterable<CaseRow>;
      return collectTimelineSlice(
        rows,
        caseTimelineEntry,
        limit,
        options?.cursor,
      );
    },
    readCaseTimelineEvent(
      caseId: string,
      archivedAt: number,
      at: number,
    ): TimelineEventEntry | undefined {
      if (archivedAt > at) return undefined;
      const row = archivedCaseByRef.get(caseId, archivedAt) as
        | CaseRow
        | undefined;
      return row === undefined ? undefined : caseTimelineEntry(row);
    },
    /** Multi-step writes run within the caller's transaction. */
    createCase(
      { caseId, title, verdict, nodeIds }: CreateCase,
      at: number,
    ): boolean {
      if (addCase.run(caseId, title, verdict, at, at).changes !== 1)
        return false;
      for (const nodeId of nodeIds) addCaseNode.run(caseId, nodeId);
      return true;
    },
    writeCaseVerdict(caseId: string, verdict: string, at: number): void {
      writeVerdict.run(verdict, at, caseId);
    },
    appendCaseEntry(
      caseId: string,
      { kind, text }: CaseEntryInput,
      at: number,
    ): string {
      const { id } = addEntry.get(caseId, kind, text, at) as { id: number };
      touchCase.run(at, caseId);
      return encodeCaseEntryId(id);
    },
    archiveCase(
      caseId: string,
      verdict: string,
      resolution: CaseResolution,
      at: number,
    ): void {
      closeCase.run(verdict, at, at, JSON.stringify(resolution), caseId);
    },
    readGuardrail(nodeId: string): Guardrail | undefined {
      const row = getGuardrail.get(nodeId) as { value: string } | undefined;
      return row === undefined ? undefined : parseGuardrail(row.value);
    },
    readGuardrails(at = Number.MAX_SAFE_INTEGER): Map<string, Guardrail> {
      return new Map(
        (listGuardrails.all(at) as { nodeId: string; value: string }[]).map(
          ({ nodeId, value }) => [nodeId, parseGuardrail(value)],
        ),
      );
    },
    writeGuardrail(nodeId: string, guardrail: Guardrail, at: number): void {
      setGuardrail.run(nodeId, JSON.stringify(guardrail), at, at);
    },
    /** A confirmed identity merge carries knowledge to the remaining canonical node. */
    mergeNodeKnowledge(this: void, nodeId: string, aliasId: string): void {
      mergeGuardrail.run(nodeId, aliasId);
      deleteGuardrail.run(aliasId);
      rebindCaseKnowledge(nodeId, aliasId);
      mergeRetirement.run(nodeId, aliasId);
      deleteRetirement.run(aliasId);
      mergeRebindTarget.run(nodeId, aliasId);
    },
  };
}

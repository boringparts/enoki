import type { DatabaseSync } from "node:sqlite";

import type { AttributeValue, ObservationEnvelope } from "@enoki/core";

type Stamp = [
  time: number,
  collectorId: string,
  envelopeId: string,
  version: string,
  observerId: string,
];
type Page = { first_ms: number; stamps: string; retained: number };
type Revision = {
  value: string;
  previous_value: string | null;
  first_ms: number;
  last_confirmed_ms: number;
};

const pageCapacity = 64;

/** Resolves the last actual confirmation within the revision and the requested time. */
export const latestAttributeConfirmation = `
  JOIN (SELECT ? AS at) AS cutoff
  JOIN json_each((
    SELECT json_array(json(stamp.value))
    FROM json_each((
      SELECT page.stamps
      FROM attribute_stamp_pages page
      WHERE page.node_id = rev.node_id AND page.key = rev.key
        AND page.first_ms <= min(rev.last_confirmed_ms, cutoff.at)
      ORDER BY page.first_ms DESC LIMIT 1
    )) stamp
    WHERE stamp.value ->> 0 BETWEEN rev.first_ms AND min(rev.last_confirmed_ms, cutoff.at)
    ORDER BY stamp.key DESC LIMIT 1
  )) c
`;

export function createAttributeIntervals(sqlite: DatabaseSync) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS attribute_stamp_pages (
      node_id INTEGER NOT NULL REFERENCES topology_nodes(id),
      key TEXT NOT NULL,
      first_ms INTEGER NOT NULL,
      stamps TEXT NOT NULL,
      retained INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (node_id, key, first_ms)
    ) WITHOUT ROWID, STRICT;
    CREATE INDEX IF NOT EXISTS attribute_stamp_pages_by_age ON attribute_stamp_pages(first_ms)
    WHERE retained = 0;
    CREATE UNIQUE INDEX IF NOT EXISTS attribute_stamp_baseline_by_key
      ON attribute_stamp_pages(node_id, key) WHERE retained = 1;
  `);
  const beforePage = sqlite.prepare(`
    SELECT first_ms, stamps, retained FROM attribute_stamp_pages
    WHERE node_id = ? AND key = ? AND first_ms <= ?
    ORDER BY first_ms DESC LIMIT 1
  `);
  const afterPage = sqlite.prepare(`
    SELECT first_ms, stamps, retained FROM attribute_stamp_pages
    WHERE node_id = ? AND key = ? AND first_ms > ?
    ORDER BY first_ms LIMIT 1
  `);
  const erasePage = sqlite.prepare(`
    DELETE FROM attribute_stamp_pages WHERE node_id = ? AND key = ? AND first_ms = ?
  `);
  const savePage = sqlite.prepare(`
    INSERT INTO attribute_stamp_pages(node_id, key, first_ms, stamps, retained) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(node_id, key, first_ms) DO UPDATE SET stamps = excluded.stamps, retained = excluded.retained
  `);
  const findRevision = sqlite.prepare(`
    SELECT value, previous_value, first_ms, last_confirmed_ms FROM attribute_revisions
    WHERE node_id = ? AND key = ? AND first_ms <= ? ORDER BY first_ms DESC LIMIT 1
  `);
  const eraseRevision = sqlite.prepare(`
    DELETE FROM attribute_revisions WHERE node_id = ? AND key = ? AND first_ms = ?
  `);
  const saveRevision = sqlite.prepare(`
    INSERT INTO attribute_revisions(node_id, key, value, previous_value, first_ms, last_confirmed_ms)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(node_id, key, first_ms) DO UPDATE SET value = excluded.value,
      previous_value = excluded.previous_value, last_confirmed_ms = excluded.last_confirmed_ms
  `);

  /** Stores only the winning confirmation at each millisecond, with no duplicate attribute values. */
  function record(
    nodeId: number,
    key: string,
    value: AttributeValue,
    envelope: ObservationEnvelope,
  ) {
    const {
      observedAt: at,
      collectorId,
      envelopeId,
      collectorVersion,
      observerId,
    } = envelope;
    const page = beforePage.get(nodeId, key, at) as Page | undefined;
    const stamps =
      page === undefined ? [] : (JSON.parse(page.stamps) as Stamp[]);
    const index = stamps.findIndex(([time]) => time >= at);
    const position = index === -1 ? stamps.length : index;
    const sameTime = stamps[position]?.[0] === at;
    const existing = sameTime ? stamps[position] : undefined;
    if (existing !== undefined) {
      const order =
        Buffer.compare(Buffer.from(collectorId), Buffer.from(existing[1])) ||
        Buffer.compare(Buffer.from(envelopeId), Buffer.from(existing[2]));
      if (order <= 0) return;
    }

    const previousPage =
      position === 0 && sameTime
        ? (beforePage.get(nodeId, key, at - 1) as Page | undefined)
        : undefined;
    const leftTime =
      stamps[position - 1]?.[0] ??
      (previousPage === undefined
        ? undefined
        : (JSON.parse(previousPage.stamps) as Stamp[]).at(-1)?.[0]);
    const nextPage =
      position + Number(sameTime) >= stamps.length
        ? (afterPage.get(nodeId, key, at) as Page | undefined)
        : undefined;
    const rightTime =
      stamps[position + Number(sameTime)]?.[0] ?? nextPage?.first_ms;
    const left =
      leftTime === undefined
        ? undefined
        : (findRevision.get(nodeId, key, leftTime) as Revision);
    const right =
      rightTime === undefined
        ? undefined
        : (findRevision.get(nodeId, key, rightTime) as Revision);
    const replaced = sameTime
      ? (findRevision.get(nodeId, key, at) as Revision)
      : undefined;
    const json = JSON.stringify(value);

    if (replaced?.value !== json) {
      const affected = new Map<number, Revision>();
      for (const revision of [left, replaced, right]) {
        if (revision !== undefined) affected.set(revision.first_ms, revision);
      }
      const pieces: Revision[] = [];
      const prefixValue = left?.previous_value ?? null;
      if (left !== undefined && leftTime !== undefined)
        pieces.push({ ...left, last_confirmed_ms: leftTime });
      pieces.push({
        value: json,
        previous_value: null,
        first_ms: at,
        last_confirmed_ms: at,
      });
      if (right !== undefined && rightTime !== undefined)
        pieces.push({ ...right, first_ms: rightTime });

      const merged: Revision[] = [];
      for (const piece of pieces) {
        const previous = merged.at(-1);
        if (previous?.value === piece.value) {
          previous.last_confirmed_ms = piece.last_confirmed_ms;
        } else {
          piece.previous_value = previous?.value ?? prefixValue;
          merged.push(piece);
        }
      }
      const newStarts = new Set(merged.map((revision) => revision.first_ms));
      for (const first of affected.keys()) {
        if (!newStarts.has(first)) eraseRevision.run(nodeId, key, first);
      }
      for (const revision of merged) {
        const old = affected.get(revision.first_ms);
        if (
          old?.value === revision.value &&
          old.previous_value === revision.previous_value &&
          old.last_confirmed_ms === revision.last_confirmed_ms
        )
          continue;
        saveRevision.run(
          nodeId,
          key,
          revision.value,
          revision.previous_value,
          revision.first_ms,
          revision.last_confirmed_ms,
        );
      }
    }

    const stamp: Stamp = [
      at,
      collectorId,
      envelopeId,
      collectorVersion,
      observerId,
    ];
    if (page === undefined && nextPage !== undefined) {
      // Replace the first page's index entry when prepending an earlier confirmation.
      erasePage.run(nodeId, key, nextPage.first_ms);
      stamps.push(stamp, ...(JSON.parse(nextPage.stamps) as Stamp[]));
    } else if (
      !sameTime &&
      (position === pageCapacity || page?.retained === 1)
    ) {
      savePage.run(nodeId, key, at, JSON.stringify([stamp]), 0);
      return;
    } else {
      stamps.splice(position, Number(sameTime), stamp);
    }
    if (stamps.length > pageCapacity) {
      const suffix = stamps.splice(Math.ceil(stamps.length / 2));
      savePage.run(
        nodeId,
        key,
        (suffix[0] as Stamp)[0],
        JSON.stringify(suffix),
        0,
      );
    }
    savePage.run(
      nodeId,
      key,
      (stamps[0] as Stamp)[0],
      JSON.stringify(stamps),
      0,
    );
  }

  const expiredPages = sqlite.prepare(`
    SELECT node_id, key, first_ms, stamps, retained FROM attribute_stamp_pages
    WHERE first_ms < ? AND retained = 0 ORDER BY first_ms LIMIT ?
  `);
  const eraseBaseline = sqlite.prepare(`
    DELETE FROM attribute_stamp_pages WHERE node_id = ? AND key = ? AND retained = 1
  `);
  const revisionRange = sqlite.prepare(`
    SELECT rowid FROM attribute_revisions WHERE rowid > ? ORDER BY rowid LIMIT ?
  `);
  const eraseExpiredRevision = sqlite.prepare(`
    DELETE FROM attribute_revisions AS old
    WHERE rowid = ? AND old.first_ms < ? AND EXISTS (
      SELECT 1 FROM attribute_revisions next
      WHERE next.node_id = old.node_id AND next.key = old.key
        AND next.first_ms > old.first_ms AND next.first_ms < ?
    )
  `);
  let lastRevisionId = 0;

  function maintain(cutoff: number, limit: number): boolean {
    const pages = expiredPages.all(cutoff, limit) as (Page & {
      node_id: number;
      key: string;
    })[];
    for (const { node_id: nodeId, key, first_ms: first, stamps } of pages) {
      const baselinePage = beforePage.get(nodeId, key, cutoff - 1) as Page;
      erasePage.run(nodeId, key, first);
      if (first !== baselinePage.first_ms) continue;
      eraseBaseline.run(nodeId, key);
      const points = JSON.parse(stamps) as Stamp[];
      const baseline = points.findLast(([time]) => time < cutoff) as Stamp;
      savePage.run(nodeId, key, baseline[0], JSON.stringify([baseline]), 1);
      const survivors = points.filter(([time]) => time >= cutoff);
      if (survivors.length > 0)
        savePage.run(
          nodeId,
          key,
          (survivors[0] as Stamp)[0],
          JSON.stringify(survivors),
          0,
        );
    }
    const revisions = revisionRange.all(lastRevisionId, limit) as {
      rowid: number;
    }[];
    let removedRevisions = 0;
    for (const { rowid } of revisions)
      removedRevisions += Number(
        eraseExpiredRevision.run(rowid, cutoff, cutoff).changes,
      );
    lastRevisionId =
      revisions.length < limit
        ? 0
        : (revisions.at(-1) as { rowid: number }).rowid;
    return pages.length === limit || removedRevisions === limit;
  }

  const movePages = sqlite.prepare(
    "UPDATE attribute_stamp_pages SET node_id = ? WHERE node_id = ?",
  );
  const moveRevisions = sqlite.prepare(
    "UPDATE attribute_revisions SET node_id = ? WHERE node_id = ?",
  );
  function promote(nodeId: number, alias: number): void {
    // Binding can promote a provisional node to one observer's existing history.
    // Foreign observers keep their own identity and values.
    movePages.run(nodeId, alias);
    moveRevisions.run(nodeId, alias);
  }

  return { record, maintain, promote };
}

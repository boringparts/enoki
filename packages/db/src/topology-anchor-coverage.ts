import type { DatabaseSync } from "node:sqlite";

const maxLevel = 52;

type Bucket = [level: number, index: number];

function cover(from: number, to: number): Bucket[] {
  const buckets: Bucket[] = [];
  let start = from;
  while (start < to) {
    let size = 1;
    let level = 0;
    while (
      level < maxLevel &&
      start % (size * 2) === 0 &&
      start + size * 2 <= to
    ) {
      size *= 2;
      level++;
    }
    buckets.push([level, start / size]);
    start += size;
  }
  return buckets;
}

/** Returns the containing bucket at each level, using floor division for negative observation times. */
export function topologyAnchorBuckets(at: number): string {
  return JSON.stringify(
    Array.from({ length: maxLevel + 1 }, (_, level) =>
      Math.floor(at / 2 ** level),
    ),
  );
}

export function createTopologyAnchorCoverage(sqlite: DatabaseSync) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS topology_anchor_coverage (
      anchor TEXT NOT NULL,
      level INTEGER NOT NULL,
      bucket INTEGER NOT NULL,
      interval_id INTEGER NOT NULL,
      PRIMARY KEY (anchor, level, bucket, interval_id)
    ) WITHOUT ROWID, STRICT;
    CREATE INDEX IF NOT EXISTS topology_anchor_coverage_by_interval ON topology_anchor_coverage(interval_id);
    CREATE TRIGGER IF NOT EXISTS erase_topology_anchor_coverage AFTER DELETE ON topology_intervals BEGIN
      DELETE FROM topology_anchor_coverage WHERE interval_id = old.rowid;
    END;
  `);
  const anchorsForPayload = sqlite.prepare(`
    SELECT DISTINCT anchor.value AS anchor
    FROM topology_payloads p JOIN json_each(p.output, '$.anchors') anchor
    WHERE p.id = ?
  `);
  const add = sqlite.prepare(
    "INSERT INTO topology_anchor_coverage VALUES (?, ?, ?, ?)",
  );
  const erase = sqlite.prepare(`
    DELETE FROM topology_anchor_coverage WHERE anchor = ? AND level = ? AND bucket = ? AND interval_id = ?
  `);

  /** Updates the dyadic range cover by keeping its unchanged prefix. */
  return function update(
    intervalId: number,
    payload: number,
    from: number,
    to: number,
    oldTo: number = from,
  ): void {
    const anchors = anchorsForPayload.all(payload) as { anchor: string }[];
    if (anchors.length === 0) return;
    const old = cover(from, oldTo);
    const replacement = cover(from, to);
    const divergence = old.findIndex(
      ([level, index], at) =>
        replacement[at]?.[0] !== level || replacement[at]?.[1] !== index,
    );
    const offset = divergence < 0 ? old.length : divergence;
    for (const { anchor } of anchors) {
      for (const [level, index] of old.slice(offset))
        erase.run(anchor, level, index, intervalId);
      for (const [level, index] of replacement.slice(offset))
        add.run(anchor, level, index, intervalId);
    }
  };
}

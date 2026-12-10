import type { DatabaseSync } from "node:sqlite";

type Extent = {
  bucket: number;
  first_ms: number;
  last_ms: number;
  deadline: number;
  required: number;
  envelope_id: string | null;
};

// The root buckets cover the full signed range of safe JavaScript integers.
const levels = 14;
const fanout = 16;

export function createLeaseExtents(sqlite: DatabaseSync) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS lease_extents (
      observer_id TEXT NOT NULL,
      collector_id TEXT NOT NULL,
      kind INTEGER NOT NULL,
      level INTEGER NOT NULL,
      bucket INTEGER NOT NULL,
      first_ms INTEGER NOT NULL,
      last_ms INTEGER NOT NULL,
      deadline INTEGER NOT NULL,
      required INTEGER NOT NULL,
      envelope_id TEXT,
      PRIMARY KEY (observer_id, collector_id, kind, level, bucket)
    ) WITHOUT ROWID, STRICT;
  `);

  const childrenFor = sqlite.prepare(`
    SELECT bucket, first_ms, last_ms, deadline, required, envelope_id
    FROM lease_extents
    WHERE observer_id = ? AND collector_id = ? AND kind = ? AND level = ?
      AND bucket >= ? AND bucket < ?
    ORDER BY bucket
  `);
  const save = sqlite.prepare(`
    INSERT INTO lease_extents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(observer_id, collector_id, kind, level, bucket) DO UPDATE SET
      first_ms = excluded.first_ms, last_ms = excluded.last_ms, deadline = excluded.deadline,
      required = excluded.required, envelope_id = excluded.envelope_id
    WHERE first_ms != excluded.first_ms OR last_ms != excluded.last_ms
      OR deadline != excluded.deadline OR required != excluded.required
      OR envelope_id IS NOT excluded.envelope_id
  `);
  const readLeaf = sqlite.prepare(`
    SELECT envelope_id FROM lease_extents
    WHERE observer_id = ? AND collector_id = ? AND kind = ? AND level = 0 AND bucket = ?
  `);

  function forSource(observerId: string, collectorId: string, kind: 0 | 1) {
    const source = [observerId, collectorId, kind] as const;

    function children(level: number, from: number, to: number): Extent[] {
      return childrenFor.all(...source, level, from, to) as Extent[];
    }

    function record(
      time: number,
      deadline: number,
      envelopeId: string,
    ): "append" | "backfill" | undefined {
      const append = children(levels, -1, 1).every(
        ({ last_ms }) => last_ms < time,
      );
      const old = readLeaf.get(...source, time) as
        | { envelope_id: string }
        | undefined;
      if (
        old !== undefined &&
        Buffer.compare(Buffer.from(envelopeId), Buffer.from(old.envelope_id)) <=
          0
      )
        return undefined;

      save.run(...source, 0, time, time, time, deadline, time, envelopeId);
      let bucket = time;
      for (let level = 1; level <= levels; level++) {
        bucket = Math.floor(bucket / fanout);
        const siblings = children(
          level - 1,
          bucket * fanout,
          (bucket + 1) * fanout,
        );
        const first = siblings[0] as Extent;
        const last = siblings.at(-1) as Extent;
        let max = first.deadline;
        let required = first.required;
        for (const sibling of siblings.slice(1)) {
          if (max < sibling.required)
            required = Math.max(required, sibling.required);
          max = Math.max(max, sibling.deadline);
        }
        if (
          save.run(
            ...source,
            level,
            bucket,
            first.first_ms,
            last.last_ms,
            max,
            required,
            null,
          ).changes === 0
        )
          break;
      }
      return append ? "append" : "backfill";
    }

    /**
     * A subtree can be traversed in one step if the current deadline reaches its
     * latest internal gap. Otherwise descend only where the range or coverage breaks.
     * The caller bounds the range to events of one canonical topology payload.
     */
    function visit(
      after: number,
      before: number,
      readDeadline: () => number,
      accept: (from: number, deadline: number) => void,
    ): void {
      function descend(row: Extent, level: number): void {
        if (row.last_ms <= after || row.first_ms >= before) return;
        if (
          level === 0 ||
          (row.first_ms > after &&
            row.last_ms < before &&
            readDeadline() >= row.required)
        ) {
          accept(row.first_ms, row.deadline);
          return;
        }
        for (const child of children(
          level - 1,
          row.bucket * fanout,
          (row.bucket + 1) * fanout,
        ))
          descend(child, level - 1);
      }
      for (const root of children(levels, -1, 1)) descend(root, levels);
    }

    return { record, visit };
  }

  return { forSource };
}

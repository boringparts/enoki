import type { DatabaseSync } from "node:sqlite";

import type { LensScope } from "@enoki/core";

export type LensActivation = {
  path: string;
  source: string;
  hash: string;
  javascript: string;
  binding: { kind: "lens"; scope: LensScope; refs: Record<string, string> };
};

type LensRow = Omit<LensActivation, "binding"> & { binding: string };

export function createLensStore(sqlite: DatabaseSync) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS active_lenses (
      path TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      hash TEXT NOT NULL,
      javascript TEXT NOT NULL,
      binding TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS lens_seeds (
      version INTEGER PRIMARY KEY
    ) STRICT;
  `);
  const select = sqlite.prepare(
    "SELECT path, source, hash, javascript, binding FROM active_lenses ORDER BY path",
  );
  const remove = sqlite.prepare("DELETE FROM active_lenses WHERE path = ?");
  const save = sqlite.prepare(`
    INSERT INTO active_lenses (path, source, hash, javascript, binding) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (path) DO UPDATE SET source = excluded.source, hash = excluded.hash,
      javascript = excluded.javascript, binding = excluded.binding
  `);
  const markSeed = sqlite.prepare(
    "INSERT INTO lens_seeds VALUES (?) ON CONFLICT DO NOTHING",
  );

  return {
    readLenses: (): LensActivation[] =>
      (select.all() as LensRow[]).map((row) => ({
        ...row,
        binding: JSON.parse(row.binding) as LensActivation["binding"],
      })),
    /** Lenses retain current code only, including when replaying older observations. */
    activateLens(path: string, entry?: LensActivation): void {
      if (entry === undefined) remove.run(path);
      else
        save.run(
          path,
          entry.source,
          entry.hash,
          entry.javascript,
          JSON.stringify(entry.binding),
        );
    },
    /** Call in the same transaction as saving the default lenses. */
    markLensSeed: (version: number): boolean =>
      markSeed.run(version).changes === 1,
  };
}

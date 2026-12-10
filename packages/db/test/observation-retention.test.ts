import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import { openDatabase } from "@enoki/db";

void it("opens persistent databases in WAL mode", () => {
  const directory = mkdtempSync(join(tmpdir(), "enoki-wal-"));
  const path = join(directory, "center.db");
  try {
    openDatabase(path).close();
    const sqlite = new DatabaseSync(path);
    try {
      assert.equal(sqlite.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    } finally {
      sqlite.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

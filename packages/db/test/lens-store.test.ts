import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { openDatabase } from "@enoki/db";

void it("stores single-card lens metadata and reads a single lens without altering PRAGMA user_version", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "enoki-lens-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(join(dir, "center.db"));
  t.after(() => db.close());

  const versionBefore = db.sqlite.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  assert.equal(db.readLens("lenses/load.ts"), undefined);
  db.activateLens("lenses/load.ts", {
    path: "lenses/load.ts",
    source: "export default {}",
    hash: "a".repeat(64),
    javascript: "exports.default = {};",
    binding: {
      kind: "lens",
      scope: "node",
      blockKind: "stat",
      id: "load",
      title: "Load",
      refs: {},
    },
  });
  const stored = db.readLens("lenses/load.ts");
  assert.equal(stored?.binding.blockKind, "stat");
  assert.equal(stored?.binding.id, "load");
  assert.equal(stored?.binding.title, "Load");
  const versionAfter = db.sqlite.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  assert.equal(versionAfter.user_version, versionBefore.user_version);
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { workspaceFiles } from "../../src/workspace-files.ts";

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

void describe("workspace files", () => {
  void it("syncs and reads checks, probes, lenses folders, and optional root notifications.ts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "enoki-ws-"));
    try {
      const files = await workspaceFiles(dir);
      const remoteFiles = {
        "checks/a.ts": "// check\n",
        "alerts/al.ts": "// alert\n",
        "probes/p.ts": "// probe\n",
        "lenses/l.ts": "// lens\n",
        "notifications.ts": "// policy\n",
      };
      const conflicts = await files.sync({
        sdk: "sdk\n",
        tsconfig: "{}\n",
        files: remoteFiles,
        state: {
          version: 1,
          hashes: Object.fromEntries(
            Object.entries(remoteFiles).map(([path, content]) => [
              path,
              sha256(content),
            ]),
          ),
        },
      });
      assert.deepStrictEqual(conflicts, []);
      assert.equal(
        await readFile(join(dir, "probes", "p.ts"), "utf8"),
        "// probe\n",
      );
      assert.equal(
        await readFile(join(dir, "notifications.ts"), "utf8"),
        "// policy\n",
      );

      await writeFile(join(dir, "probes", "local.ts"), "// added\n", "utf8");
      const snapshot = await workspaceFiles(dir);
      assert.deepStrictEqual(Object.keys(snapshot.files).sort(), [
        "alerts/al.ts",
        "checks/a.ts",
        "lenses/l.ts",
        "notifications.ts",
        "probes/local.ts",
        "probes/p.ts",
      ]);

      // Removing notifications.ts remotely deletes the local file on next clean sync.
      const { "notifications.ts": _removed, ...withoutPolicy } = remoteFiles;
      await snapshot.sync({
        sdk: "sdk\n",
        tsconfig: "{}\n",
        files: {
          ...withoutPolicy,
          "probes/local.ts": "// added\n",
        },
        state: {
          version: 1,
          hashes: Object.fromEntries(
            Object.entries(withoutPolicy).map(([path, content]) => [
              path,
              sha256(content),
            ]),
          ),
        },
      });
      const afterDelete = await workspaceFiles(dir);
      assert.equal("notifications.ts" in afterDelete.files, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

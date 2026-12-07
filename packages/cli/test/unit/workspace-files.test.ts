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
  void it("syncs and reads checks, probes, and lenses folders", async () => {
    const dir = await mkdtemp(join(tmpdir(), "enoki-ws-"));
    try {
      const files = await workspaceFiles(dir);
      const remoteFiles = {
        "checks/a.ts": "// check\n",
        "alerts/al.ts": "// alert\n",
        "probes/p.ts": "// probe\n",
        "lenses/l.ts": "// lens\n",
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

      await writeFile(join(dir, "probes", "local.ts"), "// added\n", "utf8");
      const snapshot = await workspaceFiles(dir);
      assert.deepStrictEqual(Object.keys(snapshot.files).sort(), [
        "alerts/al.ts",
        "checks/a.ts",
        "lenses/l.ts",
        "probes/local.ts",
        "probes/p.ts",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

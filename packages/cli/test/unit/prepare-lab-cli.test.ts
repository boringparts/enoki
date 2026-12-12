import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  cleanLabCli,
  labCliLockPath,
  prepareLabCli,
} from "../../scripts/prepare-lab-cli.ts";

const tempRoots: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "enoki-cli-prepare-test-"));
  tempRoots.push(dir);
  return dir;
}

function fakeInstaller(integrity: string) {
  let installs = 0;
  return {
    get installs() {
      return installs;
    },
    pack: (stagingDir: string) => {
      const tarball = path.join(stagingDir, `enoki-${integrity}.tgz`);
      writeFileSync(tarball, integrity);
      return {
        name: "@boringparts/enoki",
        filename: tarball,
        integrity,
      };
    },
    install: (consumerDir: string) => {
      installs += 1;
      const binDir = path.join(consumerDir, "node_modules", ".bin");
      mkdirSync(binDir, { recursive: true });
      const binary = path.join(binDir, "enoki");
      writeFileSync(binary, `#!/bin/sh\necho ${integrity}\n`, { mode: 0o755 });
      return binary;
    },
  };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(labCliLockPath(path.join(dir, ".local")), { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

void describe("lab CLI cache preparation and cleanup", () => {
  void it("prunes superseded digest directories and stale staging directories while preserving the active binary", () => {
    const cacheDir = path.join(makeTempDir(), ".local");
    const first = fakeInstaller("sha512-first");
    const link1 = prepareLabCli({
      cacheDir,
      turboHash: "hash-1",
      pack: first.pack,
      install: first.install,
    });
    assert.equal(first.installs, 1);
    const firstTarget = readlinkSync(link1);
    const firstDigest = firstTarget.split(path.sep)[0]!;
    assert.ok(existsSync(path.join(cacheDir, firstTarget)));

    // Simulate a staging directory left behind by a killed preparation run.
    const staleStaging = path.join(cacheDir, "install-leftover");
    mkdirSync(staleStaging, { recursive: true });
    writeFileSync(path.join(staleStaging, "partial"), "incomplete");

    const second = fakeInstaller("sha512-second");
    const link2 = prepareLabCli({
      cacheDir,
      turboHash: "hash-2",
      pack: second.pack,
      install: second.install,
    });
    assert.equal(second.installs, 1);
    const secondTarget = readlinkSync(link2);
    const secondDigest = secondTarget.split(path.sep)[0]!;
    assert.notEqual(secondDigest, firstDigest);
    assert.ok(existsSync(path.join(cacheDir, secondTarget)));

    const entries = readdirSync(cacheDir).toSorted();
    assert.deepEqual(entries, [secondDigest, "packed-enoki"].toSorted());
  });

  void it("reuses an existing digest directory on cache hit while still sweeping stale staging directories", () => {
    const cacheDir = path.join(makeTempDir(), ".local");
    const first = fakeInstaller("sha512-same");
    prepareLabCli({
      cacheDir,
      turboHash: "hash-same",
      pack: first.pack,
      install: first.install,
    });
    assert.equal(first.installs, 1);

    const staleStaging = path.join(cacheDir, "install-crashed");
    mkdirSync(staleStaging, { recursive: true });

    const second = fakeInstaller("sha512-same");
    const link = prepareLabCli({
      cacheDir,
      turboHash: "hash-same",
      pack: second.pack,
      install: second.install,
    });
    assert.equal(second.installs, 0);
    assert.ok(existsSync(path.join(cacheDir, readlinkSync(link))));
    assert.equal(existsSync(staleStaging), false);
  });

  void it("removes the cache directory on clean and succeeds idempotently when absent", () => {
    const cacheDir = path.join(makeTempDir(), ".local");
    const installer = fakeInstaller("sha512-clean");
    prepareLabCli({
      cacheDir,
      turboHash: "hash-clean",
      pack: installer.pack,
      install: installer.install,
    });
    assert.equal(existsSync(cacheDir), true);

    cleanLabCli(cacheDir);
    assert.equal(existsSync(cacheDir), false);

    // Repeating cleanup on an already removed directory must succeed without throwing.
    cleanLabCli(cacheDir);
    assert.equal(existsSync(cacheDir), false);
  });

  void it("serializes concurrent clean and prepare calls via flock without ENOENT races", async () => {
    const root = makeTempDir();
    const cacheDir = path.join(root, ".local");
    const lockPath = labCliLockPath(cacheDir);
    const initial = fakeInstaller("sha512-locked");
    prepareLabCli({
      cacheDir,
      turboHash: "hash-locked",
      pack: initial.pack,
      install: initial.install,
    });

    const releaseSignal = path.join(root, "release");
    const readySignal = path.join(root, "ready");
    const holder = spawn(
      "flock",
      [
        lockPath,
        "sh",
        "-ec",
        'touch "$1"; until test -f "$2"; do sleep 0.05; done',
        "sh",
        readySignal,
        releaseSignal,
      ],
      { stdio: "ignore" },
    );
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(readySignal)) {
        assert.ok(Date.now() < deadline, "Lock holder did not acquire flock");
        await delay(25);
      }

      const cleanScript = `
        import { cleanLabCli } from "./scripts/prepare-lab-cli.ts";
        cleanLabCli(${JSON.stringify(cacheDir)});
      `;
      const cleaner = spawn(
        process.execPath,
        ["--input-type=module", "-e", cleanScript],
        { cwd: process.cwd(), stdio: "pipe" },
      );

      // While the advisory lock is held, cleanup must block and leave the cache intact.
      await delay(250);
      assert.equal(cleaner.exitCode, null);
      assert.equal(existsSync(cacheDir), true);

      // Start a waiting prepare behind the blocked clean to ensure clean's rmSync
      // does not unlink the lock inode or trigger ENOENT when prepare wakes up.
      const prepareScript = `
        import { mkdirSync, writeFileSync } from "node:fs";
        import path from "node:path";
        import { prepareLabCli } from "./scripts/prepare-lab-cli.ts";
        prepareLabCli({
          cacheDir: ${JSON.stringify(cacheDir)},
          turboHash: "hash-after-clean",
          pack: (dir) => {
            const filename = path.join(dir, "enoki.tgz");
            writeFileSync(filename, "after-clean");
            return { name: "@boringparts/enoki", filename, integrity: "sha512-after" };
          },
          install: (dir) => {
            const binDir = path.join(dir, "node_modules", ".bin");
            mkdirSync(binDir, { recursive: true });
            const binary = path.join(binDir, "enoki");
            writeFileSync(binary, "#!/bin/sh\\necho ok\\n", { mode: 0o755 });
            return binary;
          },
        });
      `;
      const preparer = spawn(
        process.execPath,
        ["--input-type=module", "-e", prepareScript],
        { cwd: process.cwd(), stdio: "pipe" },
      );
      await delay(150);
      assert.equal(preparer.exitCode, null);

      writeFileSync(releaseSignal, "go");
      const [[holderCode], [cleanCode], [prepareCode]] = await Promise.all([
        once(holder, "exit"),
        once(cleaner, "exit"),
        once(preparer, "exit"),
      ]);
      assert.equal(holderCode, 0);
      assert.equal(cleanCode, 0);
      assert.equal(prepareCode, 0);

      // Regardless of whether clean or prepare ran second, neither threw ENOENT;
      // running prepare once more produces a clean valid link.
      const finalLink = prepareLabCli({
        cacheDir,
        turboHash: "hash-after-clean",
        pack: fakeInstaller("sha512-after").pack,
        install: fakeInstaller("sha512-after").install,
      });
      assert.ok(existsSync(path.join(cacheDir, readlinkSync(finalLink))));
    } finally {
      writeFileSync(releaseSignal, "go");
      holder.kill("SIGKILL");
    }
  });
});

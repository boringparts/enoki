import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { installCli, packCli } from "../../scripts/packed-consumer.ts";
import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { discoverJourneys, runJourney } from "./run-journeys.ts";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const journeys = await discoverJourneys();

function runExec(
  command: string,
  args: readonly string[],
  cwd: string,
): string {
  return execFileSync(command, [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

void describe("installed CLI journeys", () => {
  let tempRoot: string | undefined;
  let packedBin: string;

  before(() => {
    assert.equal(process.versions.node, "24.0.0");

    const sourceManifest = JSON.parse(
      readFileSync(path.join(packageRoot, "package.json"), "utf8"),
    ) as {
      readonly bin: Readonly<Record<string, string>>;
      readonly version?: string;
    };
    const identity = cliCommandIdentity(sourceManifest);

    tempRoot = mkdtempSync(path.join(tmpdir(), "ts-cli-dist-test-"));
    const packDir = path.join(tempRoot, "packed");
    const unpackDir = path.join(tempRoot, "unpacked");
    const consumerDir = path.join(tempRoot, "consumer");
    mkdirSync(packDir, { recursive: true });
    mkdirSync(unpackDir, { recursive: true });
    mkdirSync(consumerDir, { recursive: true });

    const cli = packCli(packDir);
    const tarballPath = cli.filename;
    const entries = runExec("tar", ["-tzf", tarballPath], tempRoot)
      .split(/\r?\n/u)
      .filter(Boolean);
    assert.deepStrictEqual(
      entries.filter((entry) => entry.startsWith("package/dist/")),
      ["package/dist/cli.js"],
    );
    assert.ok(entries.includes("package/package.json"));
    for (const entry of entries) {
      assert.equal(
        entry.startsWith("package/src/"),
        false,
        `Unexpected source entry in tarball: ${entry}`,
      );
      assert.equal(
        entry.startsWith("package/test/"),
        false,
        `Unexpected test entry in tarball: ${entry}`,
      );
      assert.equal(
        entry.includes("node_modules/"),
        false,
        `Unexpected node_modules entry in tarball: ${entry}`,
      );
    }

    runExec("tar", ["-xzf", tarballPath, "-C", unpackDir], tempRoot);
    const packedManifest = JSON.parse(
      readFileSync(path.join(unpackDir, "package/package.json"), "utf8"),
    ) as {
      readonly name?: string;
      readonly version?: string;
      readonly bin?: Readonly<Record<string, string>>;
      readonly dependencies?: Readonly<Record<string, string>>;
      readonly engines?: { readonly node?: string };
    };
    assert.equal(packedManifest.name, "@boringparts/enoki");
    assert.equal(packedManifest.version, sourceManifest.version);
    assert.deepStrictEqual(packedManifest.bin, {
      [identity.commandName]: "./dist/cli.js",
    });
    assert.deepStrictEqual(packedManifest.engines, { node: ">=24.0.0" });
    assert.deepStrictEqual(
      Object.keys(packedManifest.dependencies ?? {}).filter((name) =>
        name.startsWith("@enoki/"),
      ),
      [],
      "Packed CLI must not depend on private workspace packages",
    );
    if (process.platform !== "win32") {
      const unpackedCliMode = statSync(
        path.join(unpackDir, "package/dist/cli.js"),
      ).mode;
      assert.notEqual(
        unpackedCliMode & 0o111,
        0,
        "dist/cli.js must be executable",
      );
    }

    packedBin = installCli(consumerDir, cli);
    assert.ok(existsSync(packedBin), `Missing installed binary: ${packedBin}`);
    if (process.platform !== "win32") {
      assert.notEqual(
        statSync(packedBin).mode & 0o111,
        0,
        "Installed CLI binary must preserve executable bit",
      );
    }
  });

  after(() => {
    if (tempRoot !== undefined)
      rmSync(tempRoot, { recursive: true, force: true });
  });

  for (const journey of journeys) {
    void test(
      `runs the ${journey.name} journey from the installed package`,
      { timeout: 180_000 },
      async () => {
        await runJourney(journey, packedBin);
      },
    );
  }
});

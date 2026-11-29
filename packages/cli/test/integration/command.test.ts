import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runCli, type CliRuntime } from "../../src/main.ts";

const identity = cliCommandIdentity(
  createRequire(import.meta.url)("../../package.json"),
);

function testRuntime(args: readonly string[]) {
  let stdout = "";
  let stderr = "";
  const runtime: CliRuntime = {
    argv: ["node", identity.commandName, ...args],
    identity,
    write: ({ destination, chunk }) => {
      if (destination === "stdout") stdout += chunk;
      else stderr += chunk;
    },
  };
  return { runtime, stdout: () => stdout, stderr: () => stderr };
}

void describe("CLI contract", () => {
  void it("awaits output completion and exits 0 only on stdout EPIPE", async () => {
    const output = testRuntime(["--version"]);
    assert.equal(await runCli(output.runtime), 0);
    assert.equal(
      output.stdout(),
      `${identity.commandName} ${identity.version}\n`,
    );
    assert.equal(
      await runCli({
        ...output.runtime,
        write: async () => {
          throw Object.assign(new Error("pipe"), { code: "EPIPE" });
        },
      }),
      0,
    );
    assert.equal(
      await runCli({
        ...output.runtime,
        write: async () => {
          throw new Error("disk");
        },
      }),
      70,
    );

    const failure = testRuntime(["unknown-command"]);
    assert.equal(
      await runCli({
        ...failure.runtime,
        write: async () => {
          throw Object.assign(new Error("pipe"), { code: "EPIPE" });
        },
      }),
      70,
    );
  });
});

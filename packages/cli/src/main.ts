import {
  CliWriteError,
  defineCli,
  executeCli,
  helpCapability,
  parseCliInvocation,
  schemaCapability,
  text,
  versionCapability,
  type WriteCliOutput,
} from "@boringparts/cli-contract";
import { isNodeBrokenPipe } from "@boringparts/cli-contract/node";

import { createCenterClient, type CenterConfiguration } from "./center.ts";
import type { CliCommandIdentity } from "./cli-command-identity.ts";
import { diagCommands } from "./diag.ts";
import { edgeCommands, type CliDependencies } from "./edge.ts";
import { knowledgeCommands } from "./knowledge.ts";
import { topologyCommands } from "./read-topology.ts";
import { sinkCommands } from "./sink.ts";
import { workspaceCommands } from "./workspace.ts";

export type CliRuntime = {
  readonly argv: readonly string[];
  readonly write: WriteCliOutput;
  readonly identity: CliCommandIdentity;
  readonly center?: CenterConfiguration;
};

function createCliContract(identity: CliCommandIdentity) {
  const define = defineCli<CliDependencies>();

  return define({
    root: "cli",
    help: helpCapability({
      shortAlias: "-h",
      headings: {
        usage: "Usage",
        commands: "Commands",
        arguments: "Arguments",
        options: "Options",
        constraints: "Option Constraints",
        schema: "Contract Discovery",
        examples: "Examples",
      },
      wording: {
        commandPlaceholder: "command",
        outputModePlaceholder: "mode",
        choices: "{usage} (choices: {choices})",
        choicesAndDefault: "{usage} (choices: {choices}, default: {value})",
        list: "{left}, {right}",
        facts: "{left} and {right}",
        effects: "{left} and {right}",
        countAtMost: "Use at most {max} of {fields}.",
        whenOnMatch: "With {facts}, {onMatch}.",
        whenOtherwise: "Without {facts}, {otherwise}.",
        whenOnMatchOtherwise:
          "With {facts}, {onMatch}. Otherwise, {otherwise}.",
        require: "supply {fields}",
        present: "{field}",
        equals: "{field} is {value}",
        forbid: "omit {fields}",
      },
    }),
    version: versionCapability({
      value: text.line(`${identity.commandName} ${identity.version}`),
      description: "Print the CLI version.",
      shortAlias: "-V",
    }),
    schema: schemaCapability({
      description: text.line("Inspect command contracts and wire schemas."),
    }),
    usageFailureExitCode: 2,
    commands: {
      cli: {
        kind: "rootGroup",
        name: identity.commandName,
        description: "Query and maintain Enoki.",
      },
      ...diagCommands(define),
      ...edgeCommands(define),
      ...knowledgeCommands(define),
      ...topologyCommands(define),
      ...sinkCommands(define),
      ...workspaceCommands(define),
    },
  });
}

/**
 * Parses and executes a CLI invocation against the contract and returns the process exit code.
 *
 * Exit codes: `0` on success or stdout `EPIPE`, `1` on declared failure, `2` on usage failure,
 * and `70` on unexpected runtime or write failure.
 */
export async function runCli(runtime: CliRuntime): Promise<number> {
  try {
    const contract = createCliContract(runtime.identity);
    const invocation = parseCliInvocation(contract, runtime.argv.slice(2));
    const result =
      invocation.kind === "parsed"
        ? await executeCli(contract, {
            invocation,
            dependencies: { request: createCenterClient(runtime.center ?? {}) },
            write: runtime.write,
          })
        : await executeCli(contract, {
            invocation,
            write: runtime.write,
          });
    return result.exitCode;
  } catch (error) {
    if (
      error instanceof CliWriteError &&
      error.destination === "stdout" &&
      isNodeBrokenPipe(error)
    )
      return 0;
    try {
      await runtime.write({
        destination: "stderr",
        chunk:
          "Command execution failed; check your runtime environment or report this issue.\n",
      });
    } catch {
      // Preserve the original failure exit code even when the diagnostic stream cannot be written.
    }
    return 70;
  }
}

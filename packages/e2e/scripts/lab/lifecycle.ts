import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { interrupt, resumeCommands } from "./command.ts";
import { LabRun } from "./run.ts";

/** A signal stops further setup at the next subprocess boundary, then takes the same failure path. */
export async function withLab(
  work: (run: LabRun, interrupted: AbortSignal) => Promise<void>,
) {
  const run = await LabRun.create();
  const controller = new AbortController();
  let closing = false;
  const stop = (signal: string) => {
    if (closing) return;
    const error = new Error(`Lab interrupted by ${signal}`);
    interrupt(error);
    controller.abort(error);
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const sig of signals) process.on(sig, stop);
  let failure: unknown;
  try {
    await work(run, controller.signal);
    controller.signal.throwIfAborted();
  } catch (error) {
    failure = error;
  }
  closing = true;
  resumeCommands();
  try {
    await run.close(failure);
  } catch (error) {
    if (failure === undefined) failure = error;
    else process.stderr.write(`Cleanup also failed: ${String(error)}\n`);
  } finally {
    for (const sig of signals) process.off(sig, stop);
  }
  if (failure !== undefined) throw failure;
}

export async function phase(run: LabRun, stage: string) {
  await mkdir(run.evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(run.evidence, "stage.log"), `${stage}\n`, { flag: "a" });
}

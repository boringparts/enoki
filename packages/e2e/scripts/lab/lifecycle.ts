import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { interrupt, resumeCommands } from "./command.ts";
import { LabRun } from "./run.ts";

/**
 * Intercepts termination signals, aborts in-flight work, resumes commands for teardown,
 * and always runs cleanup before propagating the originating failure.
 */
export async function withSignalGuard<T>(
  work: (interrupted: AbortSignal) => Promise<T>,
  cleanup: (failure: unknown) => Promise<void>,
): Promise<T> {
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
  let result!: T;
  let failure: unknown;
  try {
    result = await work(controller.signal);
    controller.signal.throwIfAborted();
  } catch (error) {
    failure = error;
  }
  closing = true;
  resumeCommands();
  try {
    await cleanup(failure);
  } catch (error) {
    if (failure === undefined) failure = error;
    else process.stderr.write(`Cleanup also failed: ${String(error)}\n`);
  } finally {
    for (const sig of signals) process.off(sig, stop);
  }
  if (failure !== undefined) throw failure;
  return result;
}

/** A signal stops further setup at the next subprocess boundary, then takes the same failure path. */
export async function withLab(
  work: (run: LabRun, interrupted: AbortSignal) => Promise<void>,
) {
  const run = await LabRun.create();
  await withSignalGuard(
    (signal) => work(run, signal),
    (failure) => run.close(failure),
  );
}

export async function phase(run: LabRun, stage: string) {
  await mkdir(run.evidence, { recursive: true, mode: 0o700 });
  await writeFile(join(run.evidence, "stage.log"), `${stage}\n`, { flag: "a" });
}

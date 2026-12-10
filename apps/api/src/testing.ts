import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startCenter, type CenterOptions } from "./center.ts";
import type { CenterLogEvent, CenterLogWriter } from "./observability.ts";

export type TestWorldOptions = Pick<
  CenterOptions,
  | "webRoot"
  | "log"
  | "catchupMaxBytes"
  | "catchupMaxItems"
  | "scheduleCatchupSlice"
  | "leaseExpiryGraceMs"
> & {
  /** Starting time in epoch milliseconds. */
  readonly now?: number;
  readonly writeFailureLog?: CenterLogWriter;
};

/** Starts an isolated center on an OS-assigned loopback port. Use `run()` to scope ownership. */
export async function createTestWorld(options: TestWorldOptions = {}) {
  const logs: CenterLogEvent[] = [];
  const children = new Map<ChildProcess, Promise<void>>();
  const directory = await mkdtemp(join(tmpdir(), "enoki-world-"));
  const adminToken = randomBytes(32).toString("base64url");
  let now = options.now ?? Date.UTC(2025, 0, 1);
  const clockListeners = new Set<() => void>();
  const clock = {
    now: () => now,
    subscribe(listener: () => void): () => void {
      clockListeners.add(listener);
      return () => void clockListeners.delete(listener);
    },
    advance(milliseconds: number): number {
      if (
        !Number.isSafeInteger(milliseconds) ||
        milliseconds < 0 ||
        !Number.isSafeInteger(now + milliseconds)
      ) {
        throw new RangeError("Invalid clock advance in milliseconds");
      }
      now += milliseconds;
      if (milliseconds > 0) for (const listener of clockListeners) listener();
      return now;
    },
  };
  function dumpLogs(): void {
    for (const event of logs) {
      if (options.writeFailureLog !== undefined) options.writeFailureLog(event);
      else process.stderr.write(`${JSON.stringify(event)}\n`);
    }
  }
  try {
    const start = () =>
      startCenter({
        ...options,
        adminToken,
        clock,
        databasePath: join(directory, "enoki.db"),
        port: 0,
        log(event) {
          logs.push(event);
          if (logs.length > 100) logs.shift();
          options.log?.(event);
        },
      });
    let center = await start();
    let closing: Promise<void> | undefined;
    async function dispose(): Promise<void> {
      try {
        for (const child of children.keys()) child.kill("SIGKILL");
        const [result] = await Promise.allSettled([
          center.close(),
          ...children.values(),
        ]);
        if (result.status === "rejected") throw result.reason;
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
    const world = {
      get url() {
        return center.url;
      },
      /** Restarts the production service on the same database with a newly assigned loopback URL. */
      async restart(downtimeMs = 0): Promise<void> {
        if (closing !== undefined)
          throw new Error("Cannot restart a closed test world");
        await center.close();
        clock.advance(downtimeMs);
        center = await start();
      },
      adminToken,
      clock,
      dumpLogs,
      /** Waits until any async backfill catchup slices scheduled on the active center finish. */
      waitForCatchupIdle(): Promise<void> {
        return center.waitForCatchupIdle();
      },
      /** Registers a freshly spawned test child for cleanup on scope exit. */
      track<T extends ChildProcess>(this: void, child: T): T {
        if (closing !== undefined)
          throw new Error("Cannot track a child in a closed test world");
        if (!children.has(child)) {
          children.set(
            child,
            new Promise((resolve) => {
              child.once("close", () => {
                children.delete(child);
                resolve();
              });
            }),
          );
        }
        return child;
      },
      close(): Promise<void> {
        closing ??= dispose();
        return closing;
      },
    };
    return Object.assign(world, {
      async run<T>(test: (scope: typeof world) => Promise<T>): Promise<T> {
        try {
          return await test(world);
        } catch (error) {
          dumpLogs();
          throw error;
        } finally {
          await world.close();
        }
      },
    });
  } catch (error) {
    dumpLogs();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export type TestWorld = Awaited<ReturnType<typeof createTestWorld>>;

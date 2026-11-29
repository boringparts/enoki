import { once } from "node:events";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { ListenOptions } from "node:net";
import { dirname, resolve } from "node:path";

import { openDatabase, type CenterDatabase } from "@enoki/db";
import { getRequestListener, RequestError } from "@hono/node-server";

import { tokenHash, tokenPattern } from "./auth.ts";
import { createCheckService } from "./check-service.ts";
import { seedDefaultLenses } from "./default-lenses.ts";
import { createNotificationSink } from "./notification-sink.ts";
import {
  createObservability,
  scheduleCenterSweep,
  type CenterLogWriter,
  type Clock,
  writeCenterLog,
} from "./observability.ts";
import { createApp } from "./runtime.ts";

export type CenterOptions = {
  readonly adminToken: string;
  readonly databasePath: string;
  readonly port: number;
  readonly host?: string;
  /** Optional second listener. Its parent directory must belong to the center user and have mode 0700. */
  readonly socketPath?: string;
  /** Directory containing the built SPA index and hashed assets. */
  readonly webRoot?: string;
  readonly clock?: Clock;
  readonly log?: CenterLogWriter;
};

async function listen(server: Server, options: ListenOptions): Promise<void> {
  server.listen(options);
  await once(server, "listening");
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolvePromise, reject) => {
    // The database must remain open until active requests finish.
    server.close((error) =>
      error === undefined ? resolvePromise() : reject(error),
    );
  });
}

async function listenUnix(server: Server, path: string): Promise<void> {
  const socketPath = resolve(path);
  const directory = dirname(socketPath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o777) !== 0o700
  ) {
    throw new Error(
      "Center socket directory must be private to the center user",
    );
  }
  // The parent directory keeps the socket private from bind until chmod completes.
  await listen(server, { path: socketPath });
  await chmod(socketPath, 0o600);
}

/** Starts the center and owns the database and its listeners until `close()` settles. */
export async function startCenter(options: CenterOptions) {
  const telemetry = createObservability(
    options.clock ?? { now: Date.now },
    options.log ?? writeCenterLog,
  );
  const startedAt = performance.now();
  if (!tokenPattern.test(options.adminToken)) {
    telemetry.internalError("invalid_admin_token", startedAt);
    throw new Error("ENOKI_ADMIN_TOKEN must be a nonempty Bearer token");
  }
  let database: CenterDatabase | undefined;
  try {
    database = openDatabase(options.databasePath, () => telemetry.clock.now());
    seedDefaultLenses(database);
  } catch {
    database?.close();
    database = undefined;
    telemetry.internalError("database_open_failed", startedAt);
  }
  const checks =
    database === undefined
      ? undefined
      : createCheckService(database, () =>
          telemetry.internalError("check_evaluation_failed", performance.now()),
        );
  const notifications =
    database === undefined
      ? undefined
      : createNotificationSink(database, () =>
          telemetry.internalError(
            "notification_delivery_failed",
            performance.now(),
          ),
        );
  const app = createApp(
    database,
    tokenHash(options.adminToken),
    telemetry,
    options.webRoot,
    checks,
    notifications,
  );
  const listener = getRequestListener(app.fetch, {
    overrideGlobalObjects: false,
    errorHandler(error) {
      if (error instanceof RequestError) {
        return Response.json({ code: "invalid_request" }, { status: 400 });
      }
      telemetry.internalError("transport_failed", performance.now());
      return Response.json({ code: "internal_error" }, { status: 500 });
    },
  });
  const tcp = createServer(listener);
  const unix =
    options.socketPath === undefined ? undefined : createServer(listener);
  let closing: Promise<void> | undefined;
  function sweep(): void {
    const started = performance.now();
    try {
      const now = telemetry.clock.now();
      database?.maintainMetrics(now);
      checks?.sweep(now);
      notifications?.flush();
    } catch {
      telemetry.internalError("metric_maintenance_failed", started);
    }
  }
  let stopSweep: (() => void) | undefined;
  async function dispose(): Promise<void> {
    stopSweep?.();
    try {
      const results = await Promise.allSettled([
        closeServer(tcp),
        unix === undefined ? undefined : closeServer(unix),
      ]);
      for (const result of results)
        if (result.status === "rejected") throw result.reason;
    } finally {
      try {
        await notifications?.close();
      } finally {
        database?.close();
        telemetry.diagnostics();
      }
    }
  }
  try {
    await listen(tcp, {
      port: options.port,
      host: options.host ?? "127.0.0.1",
    });
    if (unix !== undefined && options.socketPath !== undefined)
      await listenUnix(unix, options.socketPath);
    const address = tcp.address();
    if (address === null || typeof address === "string") {
      throw new Error("Center failed to establish its TCP listener");
    }
    const host =
      address.family === "IPv6" ? `[${address.address}]` : address.address;
    const url = new URL(`http://${host}:${address.port}`);
    sweep();
    stopSweep = scheduleCenterSweep(telemetry.clock, sweep);
    for (const server of [tcp, unix]) {
      server?.on("error", () =>
        telemetry.internalError("listener_failed", performance.now()),
      );
    }
    telemetry.listening(url);
    return {
      url,
      close(): Promise<void> {
        closing ??= dispose();
        return closing;
      },
    };
  } catch (error) {
    telemetry.internalError("center_start_failed", startedAt);
    await dispose();
    throw error;
  }
}

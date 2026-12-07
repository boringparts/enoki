import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { ListenOptions } from "node:net";

import { openDatabase, type CenterDatabase } from "@enoki/db";
import { getRequestListener, RequestError } from "@hono/node-server";

import { createAlertService } from "./alert-service.ts";
import { tokenHash, tokenPattern } from "./auth.ts";
import { createCatchupQueue } from "./catchup.ts";
import { createCheckService } from "./check-service.ts";
import { seedDefaultLenses } from "./default-lenses.ts";
import { createNotificationService } from "./notification-service.ts";
import { createNotificationSink } from "./notification-sink.ts";
import {
  createObservability,
  scheduleCenterSweep,
  type CenterLogWriter,
  type Clock,
  writeCenterLog,
} from "./observability.ts";
import { createProbeService } from "./probe-service.ts";
import { observationFrame } from "./rule-data.ts";
import { createApp } from "./runtime.ts";

export type CenterOptions = {
  readonly adminToken: string;
  readonly databasePath: string;
  readonly port: number;
  readonly host?: string;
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

/** Starts the center and owns the database and its HTTP listener until `close()` settles. */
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
    // Older centers recorded only an observation time. Capture that evidence before accepting backfills.
    for (const {
      nodeId,
      snapshotAt,
    } of database.missingRetirementSnapshots()) {
      const node = observationFrame(database, snapshotAt, nodeId).nodes.get(
        nodeId,
      );
      if (node !== undefined)
        database.freezeRetirementSnapshot(nodeId, {
          ...node,
          ...database.readNodeBlame(nodeId, snapshotAt),
        });
    }
  } catch {
    database?.close();
    database = undefined;
    telemetry.internalError("database_open_failed", startedAt);
  }
  const checks =
    database === undefined
      ? undefined
      : createCheckService(
          database,
          telemetry.checkEvaluationFinished,
          telemetry.snapshots,
        );
  const probes =
    database === undefined
      ? undefined
      : createProbeService(
          database,
          telemetry.probeEvaluationFinished,
          telemetry.snapshots,
        );
  const alerts =
    database === undefined
      ? undefined
      : createAlertService({
          database,
          probes,
          reportEvaluation: telemetry.alertEvaluationFinished,
          snapshots: telemetry.snapshots,
        });
  const notifications =
    database === undefined
      ? undefined
      : createNotificationSink(database, () =>
          telemetry.internalError(
            "notification_delivery_failed",
            performance.now(),
          ),
        );
  const alertNotifications =
    database === undefined
      ? undefined
      : createNotificationService({
          database,
          telemetry,
          alerts,
          probes,
          clock: telemetry.clock,
        });
  if (alerts !== undefined && alertNotifications !== undefined) {
    alerts.setConfirmedLiveTransitionListener((events) =>
      alertNotifications.handleTransitions(events),
    );
  }
  const catchup =
    database === undefined || checks === undefined
      ? undefined
      : createCatchupQueue({
          database,
          checks,
          probes,
          alerts,
          telemetry,
          notifications,
          alertNotifications,
        });
  const app = createApp(
    database,
    tokenHash(options.adminToken),
    telemetry,
    options.webRoot,
    checks,
    notifications,
    catchup,
    probes,
    alerts,
    alertNotifications,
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
  let closing: Promise<void> | undefined;
  function sweep(): void {
    const started = performance.now();
    try {
      const now = telemetry.clock.now();
      database?.maintainMetrics(now);
      checks?.sweep(now);
      probes?.sweep(now);
      alerts?.sweep(now);
      notifications?.flush();
      alertNotifications?.sweep(now);
    } catch {
      telemetry.internalError("metric_maintenance_failed", started);
    }
  }
  let stopSweep: (() => void) | undefined;
  async function dispose(): Promise<void> {
    stopSweep?.();
    try {
      await closeServer(tcp);
    } finally {
      try {
        await catchup?.dispose();
        await notifications?.close();
        await alertNotifications?.close();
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
    const address = tcp.address();
    if (address === null || typeof address === "string") {
      throw new Error("Center failed to establish its TCP listener");
    }
    const host =
      address.family === "IPv6" ? `[${address.address}]` : address.address;
    const url = new URL(`http://${host}:${address.port}`);
    sweep();
    stopSweep = scheduleCenterSweep(telemetry.clock, sweep);
    tcp.on("error", () =>
      telemetry.internalError("listener_failed", performance.now()),
    );
    telemetry.listening(url);
    return {
      url,
      /** Resolves once all currently queued catchup slices have settled. */
      waitForCatchupIdle(): Promise<void> {
        return catchup?.waitForIdle() ?? Promise.resolve();
      },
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

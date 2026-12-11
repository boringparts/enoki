import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { ListenOptions } from "node:net";

import { openDatabase, type CenterDatabase } from "@enoki/db";
import { getRequestListener, RequestError } from "@hono/node-server";

import { createAlertService } from "./alert-service.ts";
import { tokenHash, tokenPattern } from "./auth.ts";
import { createCatchupQueue } from "./catchup.ts";
import { seedDefaultLenses } from "./default-lenses.ts";
import { createNotificationService } from "./notification-service.ts";
import {
  createObservability,
  scheduleCenterSweep,
  sweepIntervalMs,
  type CenterLogWriter,
  type Clock,
  writeCenterLog,
} from "./observability.ts";
import { createProbeService } from "./probe-service.ts";
import { observationFrame } from "./rule-data.ts";
import { createApp } from "./runtime.ts";
import { createSurfaceService } from "./surface-service.ts";
import { prepareWebDocument, type WebAppearance } from "./web-document.ts";

export type CenterOptions = {
  readonly adminToken: string;
  readonly databasePath: string;
  readonly port: number;
  readonly host?: string;
  /** Directory containing the built SPA index and hashed assets. */
  readonly webRoot?: string;
  readonly webAppearance?: WebAppearance;
  readonly clock?: Clock;
  readonly catchupMaxBytes?: number;
  readonly catchupMaxItems?: number;
  /** Delays live lease expiry decisions after startup or a late timer wake. Zero disables it. */
  readonly leaseExpiryGraceMs?: number;
  /** Schedules a deferred catchup slice and returns its cancellation callback. */
  readonly scheduleCatchupSlice?: (drain: () => void) => () => void;
  readonly log?: CenterLogWriter;
};

const sweepLateToleranceMs = 5_000;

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
  const maxBytes = options.catchupMaxBytes ?? 32 * 1024 * 1024;
  const maxItems = options.catchupMaxItems ?? 16_384;
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes <= 0 ||
    !Number.isSafeInteger(maxItems) ||
    maxItems <= 0
  ) {
    telemetry.internalError("invalid_catchup_limit", startedAt);
    throw new RangeError("Catchup limits must be positive safe integers");
  }
  const graceMs = options.leaseExpiryGraceMs ?? 60_000;
  if (!Number.isSafeInteger(graceMs) || graceMs < 0) {
    telemetry.internalError("invalid_lease_expiry_grace", startedAt);
    throw new RangeError(
      "Lease expiry grace must be a non-negative safe integer",
    );
  }
  let lastWakeAt = telemetry.clock.now();
  let graceUntil = Number.NEGATIVE_INFINITY;
  const leaseExpiryGraceUntil = () => graceUntil;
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
  const surfaces =
    database === undefined
      ? undefined
      : createSurfaceService(database, telemetry.snapshots);
  const probes =
    database === undefined
      ? undefined
      : createProbeService(
          database,
          telemetry.probeEvaluationFinished,
          telemetry.snapshots,
          leaseExpiryGraceUntil,
          telemetry.clock.now,
        );
  const alerts =
    database === undefined
      ? undefined
      : createAlertService({
          database,
          probes,
          reportEvaluation: telemetry.alertEvaluationFinished,
          snapshots: telemetry.snapshots,
          leaseExpiryGraceUntil,
          wallNow: telemetry.clock.now,
        });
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
    database === undefined
      ? undefined
      : createCatchupQueue({
          database,
          probes,
          alerts,
          telemetry,
          alertNotifications,
          maxBytes,
          maxItems,
          scheduleSlice: options.scheduleCatchupSlice,
        });
  const web =
    options.webRoot === undefined
      ? undefined
      : await prepareWebDocument(
          options.webRoot,
          options.webAppearance,
          (code) => telemetry.internalError(code, startedAt),
        );
  const app = createApp(
    database,
    tokenHash(options.adminToken),
    telemetry,
    web,
    surfaces,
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
  let historyDrain: NodeJS.Immediate | undefined;
  function maintainHistory(now: number): void {
    if (historyDrain !== undefined || !database?.maintainHistory(now)) return;
    // Yield after each bounded write transaction so requests can run during pruning.
    historyDrain = setImmediate(() => {
      historyDrain = undefined;
      const started = performance.now();
      try {
        maintainHistory(lastWakeAt);
      } catch {
        telemetry.internalError("history_maintenance_failed", started);
      }
    });
    historyDrain.unref();
  }
  function sweep(): void {
    const started = performance.now();
    try {
      const now = telemetry.clock.now();
      const graceEnded = lastWakeAt < graceUntil && graceUntil <= now;
      if (
        graceMs > 0 &&
        now - lastWakeAt > sweepIntervalMs + sweepLateToleranceMs
      )
        graceUntil = now + graceMs;
      lastWakeAt = now;
      maintainHistory(now);
      const expiredProbes = probes?.sweep(now);
      alerts?.sweep(now, graceEnded && now >= graceUntil, expiredProbes);
      alertNotifications?.sweep(now);
    } catch {
      telemetry.internalError("history_maintenance_failed", started);
    }
  }
  let stopSweep: (() => void) | undefined;
  async function dispose(): Promise<void> {
    stopSweep?.();
    clearImmediate(historyDrain);
    try {
      await closeServer(tcp);
    } finally {
      try {
        await catchup?.dispose();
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
    lastWakeAt = telemetry.clock.now();
    if (graceMs > 0) graceUntil = lastWakeAt + graceMs;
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

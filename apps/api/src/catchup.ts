import type { ObservationEnvelope } from "@enoki/core";
import type { CenterDatabase, NeighborCorrection } from "@enoki/db";

import type { AlertCatchupSession, AlertService } from "./alert-service.ts";
import type { NotificationService } from "./notification-service.ts";
import type { Observability } from "./observability.ts";
import type { ProbeCatchupSession, ProbeService } from "./probe-service.ts";

const catchupScope = { category: "catchup", key: "catchup" } as const;
const defaultSliceSize = 16;

type QueuedCatchup = {
  readonly probeSession?: ProbeCatchupSession | undefined;
  readonly alertSession?: AlertCatchupSession | undefined;
  readonly totalItems: number;
  readonly reachesLiveFrontier: boolean;
  readonly totalBytes: number;
  remainingBytes: number;
};

export type CatchupOptions = {
  readonly database: CenterDatabase;
  readonly probes?: ProbeService | undefined;
  readonly alerts?: AlertService | undefined;
  readonly telemetry: Observability;
  readonly alertNotifications?: NotificationService | undefined;
  readonly sliceSize?: number | undefined;
};

/**
 * In-process single-thread catchup queue that drains historical probe and
 * alert evaluations in bounded chronological slices between `setImmediate` yields.
 */
export function createCatchupQueue({
  database,
  probes,
  alerts,
  telemetry,
  alertNotifications,
  sliceSize = defaultSliceSize,
}: CatchupOptions) {
  const queue: QueuedCatchup[] = [];
  const idleWaiters: Array<() => void> = [];
  let scheduled: ReturnType<typeof setImmediate> | undefined;
  let draining = false;
  let disposed = false;

  function resolveIdleWaiters(): void {
    while (idleWaiters.length > 0) {
      idleWaiters.shift()!();
    }
  }

  function updateWatermark(): void {
    if (queue.length === 0) {
      telemetry.telemetry.watermark(catchupScope, {
        depth: 0,
        bytes: 0,
        oldestAt: 0,
      });
      return;
    }
    let depth = 0;
    let bytes = 0;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const item of queue) {
      depth +=
        (item.probeSession?.remainingItems() ?? 0) +
        (item.alertSession?.remainingItems() ?? 0);
      bytes += item.remainingBytes;
      for (const candidate of [
        item.probeSession?.oldestRemainingAt(),
        item.alertSession?.oldestRemainingAt(),
      ]) {
        if (candidate !== undefined && candidate < oldestAt) {
          oldestAt = candidate;
        }
      }
    }
    telemetry.telemetry.watermark(catchupScope, {
      depth,
      bytes,
      oldestAt: Number.isFinite(oldestAt) ? oldestAt : 0,
    });
  }

  function runNextSlice(): void {
    scheduled = undefined;
    if (disposed || queue.length === 0) {
      resolveIdleWaiters();
      return;
    }
    draining = true;
    const startedAt = performance.now();
    let failed = false;
    let converged = false;
    const head = queue[0]!;
    try {
      const processed = database.transact(() => {
        const probesProcessed =
          head.probeSession === undefined || head.probeSession.isDone()
            ? 0
            : head.probeSession.runNextSlice(sliceSize);
        const alertsProcessed =
          head.alertSession === undefined || head.alertSession.isDone()
            ? 0
            : head.alertSession.runNextSlice(sliceSize);
        return Math.max(probesProcessed, alertsProcessed);
      });
      if (
        (head.probeSession === undefined || head.probeSession.isDone()) &&
        (head.alertSession === undefined || head.alertSession.isDone())
      ) {
        head.remainingBytes = 0;
        queue.shift();
        head.alertSession?.release?.();
        converged = head.reachesLiveFrontier;
      } else {
        const consumedBytes = Math.min(
          head.remainingBytes,
          Math.floor(
            (head.totalBytes * processed) / Math.max(1, head.totalItems),
          ),
        );
        head.remainingBytes = Math.max(0, head.remainingBytes - consumedBytes);
      }
    } catch {
      failed = true;
      queue.shift();
      head.alertSession?.release?.();
      telemetry.internalError("catchup_slice_failed", startedAt);
    } finally {
      draining = false;
      telemetry.telemetry.record({
        category: "catchup",
        key: "catchup",
        durationMs: performance.now() - startedAt,
        error: failed,
      });
      updateWatermark();
    }
    if (converged && !disposed) {
      // Only flush after the batch's live frontier transaction commits.
      alertNotifications?.flush();
    }
    if (!disposed && queue.length > 0) {
      scheduleDrain();
      return;
    }
    resolveIdleWaiters();
  }

  function scheduleDrain(): void {
    if (disposed || draining || scheduled !== undefined || queue.length === 0)
      return;
    scheduled = setImmediate(runNextSlice);
  }

  return {
    enqueue(job: {
      readonly envelopes: readonly ObservationEnvelope[];
      readonly corrections: readonly NeighborCorrection[];
      readonly acceptedAt: number;
      readonly bytes: number;
      readonly reachesLiveFrontier?: boolean | undefined;
      readonly observerId?: string | undefined;
    }): void {
      if (disposed) return;
      const reachesLiveFrontier = job.reachesLiveFrontier ?? true;
      const probeSession = probes?.prepareCatchup(
        job.envelopes,
        job.acceptedAt,
        job.corrections,
        reachesLiveFrontier,
      );
      const alertSession = alerts?.prepareCatchup(
        job.envelopes,
        job.acceptedAt,
        job.corrections,
        reachesLiveFrontier,
        job.observerId,
      );
      const totalItems = Math.max(
        probeSession?.totalItems ?? 0,
        alertSession?.totalItems ?? 0,
      );
      if (
        totalItems === 0 &&
        (alertSession === undefined || alertSession.isDone())
      ) {
        alertSession?.release?.();
        return;
      }
      queue.push({
        probeSession,
        alertSession,
        totalItems,
        reachesLiveFrontier,
        totalBytes: Math.max(0, job.bytes),
        remainingBytes: Math.max(0, job.bytes),
      });
      updateWatermark();
      scheduleDrain();
    },
    waitForIdle(): Promise<void> {
      if (
        disposed ||
        (!draining && scheduled === undefined && queue.length === 0)
      ) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
      });
    },
    async dispose(): Promise<void> {
      disposed = true;
      if (scheduled !== undefined) {
        clearImmediate(scheduled);
        scheduled = undefined;
      }
      for (const item of queue) {
        item.alertSession?.release?.();
      }
      queue.length = 0;
      resolveIdleWaiters();
    },
  };
}

export type CatchupQueue = ReturnType<typeof createCatchupQueue>;

import type { ObservationEnvelope } from "@enoki/core";
import type { CenterDatabase, NeighborCorrection } from "@enoki/db";

import type { CheckService, CatchupSession } from "./check-service.ts";
import type { NotificationSink } from "./notification-sink.ts";
import type { Observability } from "./observability.ts";
import type { ProbeCatchupSession, ProbeService } from "./probe-service.ts";

const catchupScope = { category: "catchup", key: "catchup" } as const;
const defaultSliceSize = 16;

type QueuedCatchup = {
  readonly session: CatchupSession;
  readonly probeSession?: ProbeCatchupSession | undefined;
  readonly totalBytes: number;
  remainingBytes: number;
};

export type CatchupOptions = {
  readonly database: CenterDatabase;
  readonly checks: CheckService;
  readonly probes?: ProbeService | undefined;
  readonly telemetry: Observability;
  readonly notifications?: NotificationSink | undefined;
  readonly sliceSize?: number | undefined;
};

/**
 * In-process single-thread catchup queue that drains historical check and probe
 * evaluations in bounded chronological slices between `setImmediate` yields.
 */
export function createCatchupQueue({
  database,
  checks,
  probes,
  telemetry,
  notifications,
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
      depth += item.session.remainingItems();
      bytes += item.remainingBytes;
      const itemOldest = item.session.oldestRemainingAt();
      if (itemOldest !== undefined && itemOldest < oldestAt) {
        oldestAt = itemOldest;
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
        const checksProcessed = head.session.isDone()
          ? 0
          : head.session.runNextSlice(sliceSize);
        const probesProcessed =
          head.probeSession === undefined || head.probeSession.isDone()
            ? 0
            : head.probeSession.runNextSlice(sliceSize);
        return Math.max(checksProcessed, probesProcessed);
      });
      if (
        head.session.isDone() &&
        (head.probeSession === undefined || head.probeSession.isDone())
      ) {
        head.remainingBytes = 0;
        queue.shift();
        converged = head.session.reachesLiveFrontier;
      } else {
        const consumedBytes = Math.min(
          head.remainingBytes,
          Math.floor(
            (head.totalBytes * processed) /
              Math.max(1, head.session.totalItems),
          ),
        );
        head.remainingBytes = Math.max(0, head.remainingBytes - consumedBytes);
      }
    } catch {
      failed = true;
      queue.shift();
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
      notifications?.flush();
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
    }): void {
      if (disposed) return;
      const session = checks.prepareCatchup(
        job.envelopes,
        job.acceptedAt,
        job.corrections,
        job.reachesLiveFrontier ?? true,
      );
      const probeSession = probes?.prepareCatchup(
        job.envelopes,
        job.acceptedAt,
        job.corrections,
        job.reachesLiveFrontier ?? true,
      );
      if (
        session.totalItems === 0 &&
        (probeSession === undefined || probeSession.totalItems === 0)
      )
        return;
      queue.push({
        session,
        probeSession,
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
      queue.length = 0;
      resolveIdleWaiters();
    },
  };
}

export type CatchupQueue = ReturnType<typeof createCatchupQueue>;

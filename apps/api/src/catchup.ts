import type { ObservationEnvelope } from "@enoki/core";
import type { CenterDatabase } from "@enoki/db";

import type { AlertCatchupSession, AlertService } from "./alert-service.ts";
import type { NotificationService } from "./notification-service.ts";
import type { Observability } from "./observability.ts";
import type { ProbeCatchupSession, ProbeService } from "./probe-service.ts";

const catchupScope = { category: "catchup", key: "catchup" } as const;
const defaultSliceSize = 16;

type QueuedCatchup = {
  readonly probeSession?: ProbeCatchupSession | undefined;
  readonly alertSession?: AlertCatchupSession | undefined;
  readonly reachesLiveFrontier: boolean;
  readonly totalBytes: number;
  readonly acceptedAt: number;
  remainingItems: number;
};

export class CatchupOverCapacity extends Error {}

type CatchupJob = {
  readonly envelopes: readonly ObservationEnvelope[];
  readonly acceptedAt: number;
  readonly bytes: number;
  readonly reachesLiveFrontier: boolean;
  readonly observerId: string;
};

export type CatchupOptions = {
  readonly database: CenterDatabase;
  readonly probes?: ProbeService | undefined;
  readonly alerts?: AlertService | undefined;
  readonly telemetry: Observability;
  readonly alertNotifications?: NotificationService | undefined;
  readonly sliceSize?: number | undefined;
  readonly maxBytes: number;
  readonly maxItems: number;
  readonly scheduleSlice?: ((drain: () => void) => () => void) | undefined;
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
  maxBytes,
  maxItems,
  scheduleSlice = (drain) => {
    const immediate = setImmediate(drain);
    return () => clearImmediate(immediate);
  },
}: CatchupOptions) {
  const queue: QueuedCatchup[] = [];
  const idleWaiters: Array<() => void> = [];
  let cancelScheduled: (() => void) | undefined;
  let draining = false;
  let disposed = false;
  let bytes = 0;
  let depth = 0;

  function pendingItems(
    item: Pick<QueuedCatchup, "probeSession" | "alertSession">,
  ): number {
    return (
      (item.probeSession?.remainingItems() ?? 0) +
      (item.alertSession?.remainingItems() ?? 0)
    );
  }

  function resolveIdleWaiters(): void {
    while (idleWaiters.length > 0) {
      idleWaiters.shift()!();
    }
  }

  function updateWatermark(): void {
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const item of queue) {
      for (const candidate of [
        item.probeSession?.oldestRemainingAt(),
        item.alertSession?.oldestRemainingAt() ??
          (item.alertSession?.isDone() === false ? item.acceptedAt : undefined),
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
    cancelScheduled = undefined;
    if (disposed || queue.length === 0) {
      resolveIdleWaiters();
      return;
    }
    draining = true;
    const startedAt = performance.now();
    let failed = false;
    let converged = false;
    const head = queue[0]!;
    depth -= head.remainingItems;
    function removeHead(): void {
      queue.shift();
      // Both sessions can keep references to the entire batch until dequeue.
      bytes -= head.totalBytes;
      head.alertSession?.release?.();
    }
    try {
      database.transact(() => {
        if (head.probeSession?.isDone() === false)
          head.probeSession.runNextSlice(sliceSize);
        if (head.alertSession?.isDone() === false)
          head.alertSession.runNextSlice(sliceSize);
      });
      if (
        (head.probeSession?.isDone() ?? true) &&
        (head.alertSession?.isDone() ?? true)
      ) {
        removeHead();
        converged = head.reachesLiveFrontier;
      } else {
        head.remainingItems = pendingItems(head);
        depth += head.remainingItems;
      }
    } catch {
      failed = true;
      removeHead();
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
    if (
      disposed ||
      draining ||
      cancelScheduled !== undefined ||
      queue.length === 0
    )
      return;
    cancelScheduled = scheduleSlice(runNextSlice);
  }

  return {
    /** Called inside ingest's transaction. Queue work is registered after commit. */
    admit(job: CatchupJob): boolean {
      const count = job.envelopes.length;
      const items =
        count === 0
          ? Number(
              job.reachesLiveFrontier &&
                alerts?.hasPendingCatchup(job.observerId) === true,
            )
          : count *
            (Number(probes !== undefined) + Number(alerts !== undefined));
      if (items === 0) return false;
      if (job.bytes > maxBytes - bytes || items > maxItems - depth) {
        throw new CatchupOverCapacity();
      }
      return true;
    },
    reject(): void {
      telemetry.telemetry.increment(catchupScope, "rejected");
      if (queue.length === 0) updateWatermark();
    },
    enqueue(job: CatchupJob): void {
      if (disposed) return;
      const { reachesLiveFrontier } = job;
      const probeSession = probes?.prepareCatchup(
        job.envelopes,
        job.acceptedAt,
        reachesLiveFrontier,
      );
      const alertSession = alerts?.prepareCatchup(
        job.envelopes,
        job.acceptedAt,
        reachesLiveFrontier,
        job.observerId,
      );
      const items = pendingItems({ probeSession, alertSession });
      if (items === 0) {
        alertSession?.release?.();
        return;
      }
      bytes += job.bytes;
      depth += items;
      queue.push({
        probeSession,
        alertSession,
        reachesLiveFrontier,
        totalBytes: job.bytes,
        acceptedAt: job.acceptedAt,
        remainingItems: items,
      });
      updateWatermark();
      scheduleDrain();
    },
    waitForIdle(): Promise<void> {
      if (
        disposed ||
        (!draining && cancelScheduled === undefined && queue.length === 0)
      ) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
      });
    },
    async dispose(): Promise<void> {
      disposed = true;
      if (cancelScheduled !== undefined) {
        cancelScheduled();
        cancelScheduled = undefined;
      }
      for (const item of queue) {
        item.alertSession?.release?.();
      }
      queue.length = 0;
      bytes = 0;
      depth = 0;
      updateWatermark();
      resolveIdleWaiters();
    },
  };
}

export type CatchupQueue = ReturnType<typeof createCatchupQueue>;

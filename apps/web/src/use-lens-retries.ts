import type { LensCardOutcome, SeriesSurface } from "@enoki/core";
import { onUnmounted, ref, watch, type WatchSource } from "vue";

import { describeSurfaceError, readLensResult } from "./api.ts";
import { dismissToast, upsertToast } from "./ui/toast.ts";

export type LensRetryOverride = {
  item: LensCardOutcome;
  series?: SeriesSurface | undefined;
};

function retryToastKey(outcome: LensCardOutcome): string {
  return `lens-retry:${outcome.nodeId ?? "global"}:${outcome.lensId}`;
}

/** Manages per-card retry requests, aborts, and in-place overrides aligned to one observation timestamp. */
export function useLensCardRetries(
  resetSources: WatchSource<unknown>[],
  getObservationAt: () => number | undefined,
) {
  const overrides = ref(new Map<string, LensRetryOverride>());
  const retrying = ref(new Set<string>());
  const controllers = new Map<string, AbortController>();
  const activeToastKeys = new Set<string>();

  function clearRetryToasts(): void {
    for (const key of activeToastKeys) {
      dismissToast(key);
    }
    activeToastKeys.clear();
  }

  function abortAll(): void {
    for (const controller of controllers.values()) controller.abort();
    controllers.clear();
    if (retrying.value.size > 0) retrying.value = new Set();
    clearRetryToasts();
  }

  watch(resetSources, () => {
    abortAll();
    if (overrides.value.size > 0) overrides.value = new Map();
  });
  onUnmounted(abortAll);

  async function retryOutcome(outcome: LensCardOutcome): Promise<void> {
    const { blockId, lensId, nodeId, kind } = outcome;
    const toastKey = retryToastKey(outcome);
    controllers.get(blockId)?.abort();
    const controller = new AbortController();
    controllers.set(blockId, controller);
    retrying.value = new Set([...retrying.value, blockId]);
    try {
      const result = await readLensResult(
        {
          lensId,
          nodeId,
          at: getObservationAt(),
          include: kind === "series" ? "series" : undefined,
        },
        controller.signal,
      );
      if (!controller.signal.aborted) {
        dismissToast(toastKey);
        activeToastKeys.delete(toastKey);
        const next = new Map(overrides.value);
        next.set(blockId, { item: result.item, series: result.series });
        overrides.value = next;
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        activeToastKeys.add(toastKey);
        upsertToast({
          sourceKey: toastKey,
          kind: "transient",
          title: `${outcome.title}重试失败`,
          message: describeSurfaceError(error),
          settledAt: getObservationAt(),
          onRetry: () => {
            void retryOutcome(outcome);
          },
        });
      }
      // Keep the card in its failed state so the user can retry again.
    } finally {
      if (controllers.get(blockId) === controller) controllers.delete(blockId);
      const nextRetrying = new Set(retrying.value);
      nextRetrying.delete(blockId);
      retrying.value = nextRetrying;
    }
  }

  return { overrides, retrying, retryOutcome };
}

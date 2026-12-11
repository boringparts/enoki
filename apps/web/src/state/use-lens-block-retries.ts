import type { LensBlockOutcome } from "@enoki/core";
import { onUnmounted, ref, watch, type WatchSource } from "vue";

import { describeLensFailure } from "../blocks/lens-failure.ts";
import { dismissToast, upsertToast } from "../ui/toast.ts";
import { describeSurfaceError, readLensResult } from "./api.ts";

type LensRetryTarget = Pick<
  LensBlockOutcome,
  "blockId" | "lensId" | "title" | "nodeId"
>;

function retryToastKey(outcome: LensRetryTarget): string {
  return `lens-retry:${outcome.nodeId ?? "global"}:${outcome.lensId}`;
}

/** Manages per-block retry requests, aborts, and in-place overrides aligned to one observation timestamp. */
export function useLensBlockRetries(
  resetSources: WatchSource<unknown>[],
  getObservationAt: () => number | undefined,
) {
  const overrides = ref(new Map<string, LensBlockOutcome>());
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

  async function retryOutcome(outcome: LensRetryTarget): Promise<void> {
    const { blockId, lensId, nodeId } = outcome;
    if (controllers.has(blockId)) return;
    const toastKey = retryToastKey(outcome);
    const observationAt = getObservationAt();
    const controller = new AbortController();
    controllers.set(blockId, controller);
    retrying.value = new Set([...retrying.value, blockId]);
    function reportFailure(message: string): void {
      activeToastKeys.add(toastKey);
      upsertToast({
        sourceKey: toastKey,
        kind: "transient",
        title: `${outcome.title}重试失败`,
        message,
        settledAt: observationAt,
        onRetry: () => {
          void retryOutcome(outcome);
        },
      });
    }
    try {
      const result = await readLensResult(
        {
          lensId,
          nodeId,
          at: observationAt,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const next = new Map(overrides.value);
      next.set(blockId, result.item);
      overrides.value = next;
      if (result.item.status === "failed") {
        reportFailure(describeLensFailure(result.item.error));
      } else {
        dismissToast(toastKey);
        activeToastKeys.delete(toastKey);
      }
    } catch (error) {
      if (!controller.signal.aborted)
        reportFailure(describeSurfaceError(error));
    } finally {
      if (controllers.get(blockId) === controller) {
        controllers.delete(blockId);
        const nextRetrying = new Set(retrying.value);
        nextRetrying.delete(blockId);
        retrying.value = nextRetrying;
      }
    }
  }

  return { overrides, retrying, retryOutcome };
}

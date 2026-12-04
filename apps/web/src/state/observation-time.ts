import { observedAtSchema } from "@enoki/core";
import { computed, readonly, ref, type ComputedRef } from "vue";
import { useRoute, useRouter, type RouteLocationRaw } from "vue-router";

import { currentCenterNow } from "./api.ts";

/** Foreground automatic refresh cadence across all views on a screen. */
export const screenRefreshIntervalMs = 30_000;

export function dateTimeInput(at: number): string {
  return new Date(at).toISOString().slice(0, -1);
}

export function parseDateTimeInput(value: string): number | undefined {
  const parsed = observedAtSchema.safeParse(Date.parse(`${value}Z`));
  return parsed.success ? parsed.data : undefined;
}

export function displayObservationTime(at: number): string {
  return new Date(at)
    .toISOString()
    .replace("T", " ")
    .replace(/\.000Z$/u, "Z");
}

const liveRoundAt = ref(currentCenterNow());
const refreshRound = ref(0);

let activeSubscribers = 0;
let lastRoutePath: string | undefined;
let intervalId: ReturnType<typeof setInterval> | undefined;
let listeningVisibility = false;

function stopForegroundTimer(): void {
  if (intervalId !== undefined) {
    clearInterval(intervalId);
    intervalId = undefined;
  }
}

function startForegroundTimer(): void {
  if (
    activeSubscribers === 0 ||
    intervalId !== undefined ||
    typeof document === "undefined" ||
    document.visibilityState === "hidden"
  ) {
    return;
  }
  intervalId = setInterval(() => {
    refreshObservationRound();
  }, screenRefreshIntervalMs);
}

function handleVisibilityChange(): void {
  if (document.visibilityState === "visible") {
    stopForegroundTimer();
    startForegroundTimer();
    refreshObservationRound();
  } else {
    stopForegroundTimer();
  }
}

/**
 * Advances the shared observation round for every active query on screen.
 * Live queries pick up the updated center clock; historical queries keep
 * their URL `at` fixed and re-read to absorb late backfills.
 */
export function refreshObservationRound(): void {
  liveRoundAt.value = currentCenterNow();
  refreshRound.value += 1;
}

/** Updates the shared live observation timestamp without starting a refresh round. */
export function syncLiveObservationTime(): void {
  liveRoundAt.value = currentCenterNow();
}

/**
 * Registers an active screen query with the 30-second foreground polling loop
 * and `visibilitychange` refresh listener, cleaning up when none remain.
 */
export function subscribeScreenRefresh(routePath?: string): () => void {
  if (
    activeSubscribers === 0 ||
    (routePath !== undefined &&
      lastRoutePath !== undefined &&
      routePath !== lastRoutePath)
  ) {
    liveRoundAt.value = currentCenterNow();
  }
  if (routePath !== undefined) lastRoutePath = routePath;
  activeSubscribers += 1;
  if (!listeningVisibility && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
    listeningVisibility = true;
  }
  startForegroundTimer();

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    activeSubscribers = Math.max(0, activeSubscribers - 1);
    if (activeSubscribers === 0) {
      stopForegroundTimer();
      if (listeningVisibility && typeof document !== "undefined") {
        document.removeEventListener(
          "visibilitychange",
          handleVisibilityChange,
        );
        listeningVisibility = false;
      }
      refreshRound.value = 0;
      lastRoutePath = undefined;
    }
  };
}

/** Stores the shared observation time in the URL and exposes the active screen `at`. */
export function useObservationTime() {
  const route = useRoute();
  const router = useRouter();
  const at = computed(() => {
    const query = route.query.at;
    if (typeof query !== "string" || !/^-?\d+$/u.test(query)) return undefined;
    const result = observedAtSchema.safeParse(Number(query));
    return result.success ? result.data : undefined;
  });
  const effectiveAt: ComputedRef<number> = computed(
    () => at.value ?? liveRoundAt.value,
  );

  function changeObservationTime(next?: number) {
    if (next === undefined) syncLiveObservationTime();
    const { at: _previous, ...query } = route.query;
    return router.push({
      path: route.path,
      query: { ...query, ...(next === undefined ? {} : { at: next }) },
      hash: route.hash,
    });
  }

  function replayLink(
    target: { path: string } | { name: string },
    query: Record<string, string> = {},
  ): RouteLocationRaw {
    return {
      ...target,
      query: { ...query, ...(at.value === undefined ? {} : { at: at.value }) },
    };
  }

  return {
    at,
    effectiveAt,
    refreshRound: readonly(refreshRound),
    refreshNow: refreshObservationRound,
    syncLiveObservationTime,
    changeObservationTime,
    replayLink,
  };
}

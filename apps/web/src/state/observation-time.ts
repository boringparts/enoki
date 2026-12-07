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

export type ScreenRefreshState = {
  inFlight: boolean;
  liveMode: boolean;
  routePath?: string;
};

export type ScreenRefreshRegistration = {
  update: (state: ScreenRefreshState) => void;
  dispose: () => void;
};

type RegisteredSubscriber = {
  inFlight: boolean;
  liveMode: boolean;
};

const subscribers = new Map<symbol, RegisteredSubscriber>();
let lastRoutePath: string | undefined;
let timerId: ReturnType<typeof setTimeout> | undefined;
let listeningVisibility = false;

/** Cancels any armed single-shot live refresh timer without bumping the round. */
export function clearScreenRefreshTimer(): void {
  if (timerId !== undefined) {
    clearTimeout(timerId);
    timerId = undefined;
  }
}

function canScheduleForegroundTimer(): boolean {
  if (subscribers.size === 0) return false;
  if (
    typeof document === "undefined" ||
    document.visibilityState !== "visible"
  ) {
    return false;
  }
  for (const state of subscribers.values()) {
    if (state.inFlight || !state.liveMode) return false;
  }
  return true;
}

function syncForegroundTimer(): void {
  if (!canScheduleForegroundTimer()) {
    clearScreenRefreshTimer();
    return;
  }
  if (timerId !== undefined) return;
  // Arm the next 30s live poll only once all mounted views on the screen have settled.
  timerId = setTimeout(() => {
    timerId = undefined;
    refreshObservationRound();
  }, screenRefreshIntervalMs);
}

function handleVisibilityChange(): void {
  if (document.visibilityState === "visible") {
    clearScreenRefreshTimer();
    refreshObservationRound();
  } else {
    clearScreenRefreshTimer();
  }
}

/**
 * Advances the shared observation round for every active query on screen.
 * Live queries pick up the updated center clock; historical queries keep
 * their URL `at` fixed and re-read to absorb late backfills.
 */
export function refreshObservationRound(): void {
  clearScreenRefreshTimer();
  liveRoundAt.value = currentCenterNow();
  refreshRound.value += 1;
}

/** Updates the shared live observation timestamp without starting a refresh round. */
export function syncLiveObservationTime(): void {
  liveRoundAt.value = currentCenterNow();
}

/**
 * Registers an active screen query group with the settle-based live refresh coordinator.
 * A single-shot 30s timer is armed only when every registered group is settled, live, and visible.
 */
export function subscribeScreenRefresh(
  routePath?: string,
): ScreenRefreshRegistration {
  if (
    subscribers.size === 0 ||
    (routePath !== undefined &&
      lastRoutePath !== undefined &&
      routePath !== lastRoutePath)
  ) {
    clearScreenRefreshTimer();
    liveRoundAt.value = currentCenterNow();
  }
  if (routePath !== undefined) lastRoutePath = routePath;

  const token = Symbol("screen-refresh");
  subscribers.set(token, { inFlight: false, liveMode: false });

  if (!listeningVisibility && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
    listeningVisibility = true;
  }

  let disposed = false;
  return {
    update: ({ inFlight, liveMode, routePath: nextRoutePath }) => {
      if (disposed) return;
      if (
        nextRoutePath !== undefined &&
        lastRoutePath !== undefined &&
        nextRoutePath !== lastRoutePath
      ) {
        clearScreenRefreshTimer();
        if (liveMode) liveRoundAt.value = currentCenterNow();
      }
      if (nextRoutePath !== undefined) lastRoutePath = nextRoutePath;
      subscribers.set(token, { inFlight, liveMode });
      syncForegroundTimer();
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      subscribers.delete(token);
      if (subscribers.size === 0) {
        clearScreenRefreshTimer();
        if (listeningVisibility && typeof document !== "undefined") {
          document.removeEventListener(
            "visibilitychange",
            handleVisibilityChange,
          );
          listeningVisibility = false;
        }
        refreshRound.value = 0;
        lastRoutePath = undefined;
      } else {
        syncForegroundTimer();
      }
    },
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

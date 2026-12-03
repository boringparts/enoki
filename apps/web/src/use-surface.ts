import {
  computed,
  onScopeDispose,
  ref,
  shallowRef,
  watch,
  type ComputedRef,
  type Ref,
} from "vue";
import { useRoute } from "vue-router";

import { currentCenterNow } from "./api.ts";
import {
  subscribeScreenRefresh,
  useObservationTime,
} from "./observation-time.ts";

export type ScreenGroupOptions = {
  /**
   * Only top-level screen views should sync the shared live observation clock on manual retry.
   * Standalone dialogs and inspectors leave `false` so retrying them never overwrites the
   * screen's `liveRoundAt`.
   */
  syncLiveClock?: boolean;
};

export type ScreenQueryRole = "primary" | "detail";

export type ScreenQueryOptions = {
  /**
   * Primary slots synchronize together on both active time changes and refreshes.
   * Detail slots (such as a node drawer) load independently when opened or switched
   * while still joining screen refresh rounds atomically.
   */
  role?: ScreenQueryRole;
};

export type ScreenQueryHandle<T> = {
  data: Ref<T | undefined>;
  /** True only while waiting on a new selection or time before any success arrives. */
  loading: Ref<boolean>;
  /** True while a same-selection background or manual refresh is in flight. */
  refreshing: Ref<boolean>;
  /** True when the latest attempt failed (paired with retained `data` on refresh failure). */
  failed: Ref<boolean>;
  /** Center UTC timestamp (ms) of the last successful load for the active selection. */
  lastSuccessAt: Ref<number | undefined>;
  /** Explicit observation timestamp `at` (ms) used for the current `data`. */
  observationAt: Ref<number | undefined>;
  reload: () => void;
};

export type ScreenGroup = {
  query: <Selection, T>(
    select: () => Selection | undefined,
    load: (selection: Selection, at: number, signal: AbortSignal) => Promise<T>,
    options?: ScreenQueryOptions,
  ) => ScreenQueryHandle<T>;
  /** True when the latest coordinated refresh round failed while retaining previous data. */
  failed: ComputedRef<boolean>;
  lastSuccessAt: ComputedRef<number | undefined>;
  reload: () => void;
};

type InternalSlot = {
  role: ScreenQueryRole;
  select: () => unknown;
  load: (
    selection: unknown,
    at: number,
    signal: AbortSignal,
  ) => Promise<unknown>;
  data: Ref<unknown>;
  loading: Ref<boolean>;
  refreshing: Ref<boolean>;
  failed: Ref<boolean>;
  lastSuccessAt: Ref<number | undefined>;
  observationAt: Ref<number | undefined>;
  retryTick: Ref<number>;
  controller: AbortController | undefined;
  generation: number;
  roundId: number | undefined;
  activeKey: string | undefined;
  causedFailure: boolean;
};

type PendingRound = {
  id: number;
  at: number;
  pending: Set<InternalSlot>;
  staged: Map<InternalSlot, unknown>;
  failed: boolean;
};

function normalizeSelectionKey(selection: unknown): string | undefined {
  if (selection === undefined) return undefined;
  if (typeof selection === "bigint" || typeof selection === "symbol") {
    return String(selection);
  }
  return JSON.stringify(selection) ?? typeof selection;
}

function abortSlot(slot: InternalSlot): void {
  slot.generation += 1;
  slot.controller?.abort();
  slot.controller = undefined;
}

function resetSlotData(slot: InternalSlot): void {
  slot.data.value = undefined;
  slot.lastSuccessAt.value = undefined;
  slot.observationAt.value = undefined;
  slot.failed.value = false;
  slot.refreshing.value = false;
  slot.causedFailure = false;
}

/**
 * Coordinates one or more queries on the same screen so parallel requests share
 * an explicit observation timestamp, wait for every member of a refresh round
 * before committing together, and preserve previous data when a refresh fails.
 */
export function useScreenGroup(options: ScreenGroupOptions = {}): ScreenGroup {
  const syncLiveClock = options.syncLiveClock ?? false;
  const route = useRoute();
  const {
    at: routeAt,
    effectiveAt,
    refreshRound,
    syncLiveObservationTime,
  } = useObservationTime();

  const slots: InternalSlot[] = [];
  const groupRetryTick = ref(0);
  const roundFailed = ref(false);
  const groupLastSuccessAt = ref<number>();
  const activeRounds = new Map<number, PendingRound>();

  let roundSequence = 0;
  let releaseRefresh: (() => void) | undefined;
  let stopWatch: (() => void) | undefined;
  let initialized = false;
  let disposed = false;

  function reconcileGroupFailure(): void {
    if (
      slots.some((slot) => slot.activeKey !== undefined && slot.causedFailure)
    ) {
      return;
    }
    roundFailed.value = false;
    for (const slot of slots) {
      if (slot.role === "primary" || slot.data.value !== undefined) {
        slot.failed.value = false;
      }
    }
  }

  function deactivateSlot(slot: InternalSlot): void {
    detachFromRound(slot);
    abortSlot(slot);
    const wasFailureSource = slot.causedFailure;
    resetSlotData(slot);
    slot.loading.value = false;
    if (wasFailureSource) reconcileGroupFailure();
  }

  function updateRefreshSubscription(): void {
    const anyActive = slots.some((slot) => slot.activeKey !== undefined);
    if (anyActive && releaseRefresh === undefined) {
      releaseRefresh = subscribeScreenRefresh(route.path);
    } else if (!anyActive && releaseRefresh !== undefined) {
      releaseRefresh();
      releaseRefresh = undefined;
    }
  }

  function detachFromRound(slot: InternalSlot): void {
    if (slot.roundId === undefined) return;
    const round = activeRounds.get(slot.roundId);
    slot.roundId = undefined;
    if (round === undefined) return;
    round.pending.delete(slot);
    round.staged.delete(slot);
    tryFinalizeRound(round);
  }

  function tryFinalizeRound(round: PendingRound): void {
    if (round.failed) return;
    if (round.pending.size === 0) {
      activeRounds.delete(round.id);
      return;
    }
    if (round.staged.size < round.pending.size) return;

    activeRounds.delete(round.id);
    const committedAt = currentCenterNow();
    for (const [slot, value] of round.staged) {
      slot.roundId = undefined;
      slot.data.value = value;
      slot.loading.value = false;
      slot.refreshing.value = false;
      slot.failed.value = false;
      slot.causedFailure = false;
      slot.lastSuccessAt.value = committedAt;
      slot.observationAt.value = round.at;
    }
    roundFailed.value = false;
    groupLastSuccessAt.value = committedAt;
  }

  function failRound(round: PendingRound, causeSlot?: InternalSlot): void {
    if (round.failed) return;
    round.failed = true;
    activeRounds.delete(round.id);
    round.staged.clear();
    if (causeSlot !== undefined) causeSlot.causedFailure = true;
    let hasRetainedData = false;
    for (const slot of round.pending) {
      slot.roundId = undefined;
      abortSlot(slot);
      slot.loading.value = false;
      slot.refreshing.value = false;
      slot.failed.value = true;
      if (slot.data.value !== undefined) hasRetainedData = true;
    }
    round.pending.clear();
    if (hasRetainedData) roundFailed.value = true;
  }

  function runSingleSlot(
    slot: InternalSlot,
    selection: unknown,
    at: number,
  ): void {
    detachFromRound(slot);
    abortSlot(slot);
    const controller = new AbortController();
    slot.controller = controller;
    const generation = slot.generation;
    if (slot.data.value === undefined) slot.loading.value = true;
    else slot.refreshing.value = true;
    slot.failed.value = false;
    slot.causedFailure = false;

    void slot.load(selection, at, controller.signal).then(
      (value) => {
        if (
          disposed ||
          controller.signal.aborted ||
          generation !== slot.generation
        )
          return;
        const committedAt = currentCenterNow();
        slot.data.value = value;
        slot.loading.value = false;
        slot.refreshing.value = false;
        slot.failed.value = false;
        slot.causedFailure = false;
        slot.lastSuccessAt.value = committedAt;
        slot.observationAt.value = at;
        if (slot.role === "primary") {
          roundFailed.value = false;
          groupLastSuccessAt.value = committedAt;
        }
      },
      () => {
        if (
          disposed ||
          controller.signal.aborted ||
          generation !== slot.generation
        )
          return;
        slot.loading.value = false;
        slot.refreshing.value = false;
        slot.failed.value = true;
        if (slot.role === "primary" && slot.data.value !== undefined) {
          roundFailed.value = true;
        }
      },
    );
  }

  function runRound(
    roundSlots: { slot: InternalSlot; selection: unknown }[],
    at: number,
  ): void {
    if (roundSlots.length === 0) return;
    const id = ++roundSequence;
    const round: PendingRound = {
      id,
      at,
      pending: new Set(roundSlots.map(({ slot }) => slot)),
      staged: new Map(),
      failed: false,
    };
    activeRounds.set(id, round);

    for (const { slot, selection } of roundSlots) {
      detachFromRound(slot);
      abortSlot(slot);
      slot.roundId = id;
      const controller = new AbortController();
      slot.controller = controller;
      const generation = slot.generation;
      if (slot.data.value === undefined) slot.loading.value = true;
      else slot.refreshing.value = true;
      slot.failed.value = false;
      slot.causedFailure = false;

      void slot.load(selection, at, controller.signal).then(
        (value) => {
          if (
            disposed ||
            round.failed ||
            controller.signal.aborted ||
            generation !== slot.generation ||
            !round.pending.has(slot)
          ) {
            return;
          }
          round.staged.set(slot, value);
          tryFinalizeRound(round);
        },
        () => {
          if (
            disposed ||
            round.failed ||
            controller.signal.aborted ||
            generation !== slot.generation ||
            !round.pending.has(slot)
          ) {
            return;
          }
          const hasPrimary = [...round.pending].some(
            (entry) => entry.role === "primary",
          );
          // When switching time with an open drawer whose new timestamp fails (e.g. 404), keep primary canvas visible.
          if (
            slot.role === "detail" &&
            slot.data.value === undefined &&
            hasPrimary
          ) {
            slot.roundId = undefined;
            slot.loading.value = false;
            slot.refreshing.value = false;
            slot.failed.value = true;
            round.pending.delete(slot);
            round.staged.delete(slot);
            tryFinalizeRound(round);
            return;
          }
          failRound(round, slot);
        },
      );
    }
  }

  function startWatching(): void {
    if (initialized || disposed) return;
    initialized = true;

    let firstRun = true;
    let prevRouteAt: number | undefined = routeAt.value;
    let prevRefreshRound = refreshRound.value;
    let prevGroupRetry = groupRetryTick.value;
    let prevKeys: (string | undefined)[] = slots.map(() => undefined);
    let prevRetries: number[] = slots.map((slot) => slot.retryTick.value);

    stopWatch = watch(
      [
        () =>
          slots.map((slot) => {
            const value = slot.select();
            return { value, key: normalizeSelectionKey(value) };
          }),
        routeAt,
        refreshRound,
        groupRetryTick,
        () => slots.map((slot) => slot.retryTick.value),
      ],
      ([
        selections,
        curRouteAt,
        curRefreshRound,
        curGroupRetry,
        slotRetries,
      ]) => {
        if (disposed) return;

        for (let i = 0; i < slots.length; i++) {
          slots[i]!.activeKey = selections[i]!.key;
        }
        updateRefreshSubscription();

        const timeChanged = firstRun || curRouteAt !== prevRouteAt;
        const groupRetryChanged = !firstRun && curGroupRetry !== prevGroupRetry;
        const roundChanged =
          !firstRun &&
          (curRefreshRound !== prevRefreshRound || groupRetryChanged);

        if (groupRetryChanged && curRouteAt === undefined && syncLiveClock) {
          syncLiveObservationTime();
        }

        const targetAt = effectiveAt.value;

        if (timeChanged) {
          for (const round of activeRounds.values()) {
            round.failed = true;
            activeRounds.delete(round.id);
          }
          roundFailed.value = false;
          groupLastSuccessAt.value = undefined;

          const atomicBatch: { slot: InternalSlot; selection: unknown }[] = [];
          for (let i = 0; i < slots.length; i++) {
            const slot = slots[i]!;
            const { value, key } = selections[i]!;
            detachFromRound(slot);
            abortSlot(slot);
            resetSlotData(slot);
            if (key === undefined) {
              slot.loading.value = false;
            } else {
              slot.loading.value = true;
              atomicBatch.push({ slot, selection: value });
            }
          }
          runRound(atomicBatch, targetAt);
        } else if (roundChanged) {
          roundFailed.value = false;
          const refreshBatch: { slot: InternalSlot; selection: unknown }[] = [];
          for (let i = 0; i < slots.length; i++) {
            const slot = slots[i]!;
            const { value, key } = selections[i]!;
            const keyChanged = key !== prevKeys[i];
            if (key === undefined) {
              deactivateSlot(slot);
            } else if (keyChanged) {
              detachFromRound(slot);
              abortSlot(slot);
              resetSlotData(slot);
              runSingleSlot(slot, value, targetAt);
            } else if (
              slot.role === "detail" &&
              slot.data.value === undefined
            ) {
              // Isolate an initially failing detail slot so 30s refreshes do not abort healthy primary updates.
              runSingleSlot(slot, value, targetAt);
            } else {
              refreshBatch.push({ slot, selection: value });
            }
          }
          runRound(refreshBatch, targetAt);
        } else {
          for (let i = 0; i < slots.length; i++) {
            const slot = slots[i]!;
            const { value, key } = selections[i]!;
            const keyChanged = key !== prevKeys[i];
            const retried = slotRetries[i] !== prevRetries[i];
            if (!keyChanged && !retried) continue;

            if (key === undefined) {
              deactivateSlot(slot);
            } else if (keyChanged) {
              detachFromRound(slot);
              abortSlot(slot);
              resetSlotData(slot);
              runSingleSlot(slot, value, targetAt);
            } else {
              const singleActive =
                slots.filter((entry) => entry.activeKey !== undefined)
                  .length === 1;
              if (curRouteAt === undefined && singleActive && syncLiveClock) {
                syncLiveObservationTime();
              }
              runSingleSlot(slot, value, effectiveAt.value);
            }
          }
        }

        firstRun = false;
        prevRouteAt = curRouteAt;
        prevRefreshRound = curRefreshRound;
        prevGroupRetry = curGroupRetry;
        prevKeys = selections.map(({ key }) => key);
        prevRetries = [...slotRetries];
      },
      { immediate: true },
    );
  }

  queueMicrotask(startWatching);

  onScopeDispose(() => {
    disposed = true;
    stopWatch?.();
    stopWatch = undefined;
    for (const round of activeRounds.values()) {
      round.failed = true;
    }
    activeRounds.clear();
    for (const slot of slots) {
      slot.roundId = undefined;
      abortSlot(slot);
    }
    releaseRefresh?.();
    releaseRefresh = undefined;
  });

  function query<Selection, T>(
    select: () => Selection | undefined,
    load: (selection: Selection, at: number, signal: AbortSignal) => Promise<T>,
    options: ScreenQueryOptions = {},
  ): ScreenQueryHandle<T> {
    const data = shallowRef<T>();
    const loading = ref(false);
    const refreshing = ref(false);
    const failed = ref(false);
    const lastSuccessAt = ref<number>();
    const observationAt = ref<number>();
    const retryTick = ref(0);

    const slot: InternalSlot = {
      role: options.role ?? "primary",
      select,
      load: load as InternalSlot["load"],
      data,
      loading,
      refreshing,
      failed,
      lastSuccessAt,
      observationAt,
      retryTick,
      controller: undefined,
      generation: 0,
      roundId: undefined,
      activeKey: undefined,
      causedFailure: false,
    };
    slots.push(slot);

    return {
      data,
      loading,
      refreshing,
      failed,
      lastSuccessAt,
      observationAt,
      reload: () => {
        if (data.value === undefined) retryTick.value += 1;
        else groupRetryTick.value += 1;
      },
    };
  }

  return {
    query,
    failed: computed(() => roundFailed.value),
    lastSuccessAt: computed(() => groupLastSuccessAt.value),
    reload: () => {
      groupRetryTick.value += 1;
    },
  };
}

/**
 * Convenience composable for a single coordinated query that automatically syncs
 * with the screen's observation clock, foreground 30s polling, and visibility refresh.
 */
export function useScreenQuery<Selection, T>(
  select: () => Selection | undefined,
  load: (selection: Selection, at: number, signal: AbortSignal) => Promise<T>,
  options?: ScreenGroupOptions,
): ScreenQueryHandle<T> {
  return useScreenGroup(options).query(select, load);
}

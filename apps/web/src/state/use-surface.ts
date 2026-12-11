import {
  computed,
  onScopeDispose,
  readonly,
  ref,
  shallowReactive,
  shallowRef,
  watch,
  watchEffect,
  type ComputedRef,
  type Ref,
} from "vue";
import { useRoute } from "vue-router";

import { dismissToast, upsertToast } from "../ui/toast.ts";
import { currentCenterNow, describeSurfaceError } from "./api.ts";
import {
  clearScreenRefreshTimer,
  subscribeScreenRefresh,
  useObservationTime,
  type ScreenRefreshRegistration,
} from "./observation-time.ts";

const slowTimeSwitchThresholdMs = 150;
let surfaceSequence = 0;

/**
 * Explicit coordination handle exposed by `useScreenGroup` and `useScreenQuery`
 * so `AsyncRegion` and view shells consume loading, transition, and failure
 * states uniformly without dropping errors.
 */
export interface AsyncSurfaceHandle {
  readonly sourceKey: string;
  readonly hasData: ComputedRef<boolean>;
  readonly initialLoading: ComputedRef<boolean>;
  readonly slowTimeSwitch: Readonly<Ref<boolean>>;
  readonly blockingError: ComputedRef<boolean>;
  readonly refreshError: ComputedRef<boolean>;
  readonly errorMessage: ComputedRef<string | undefined>;
  readonly settledAt: Readonly<Ref<number | undefined>>;
  reload(): void;
}

export type ScreenGroupOptions = {
  /**
   * Only top-level screen views should sync the shared live observation clock on manual retry.
   * Standalone dialogs and inspectors leave `false` so retrying them never overwrites the
   * screen's `liveRoundAt`.
   */
  syncLiveClock?: boolean | undefined;
  /** Disable route-driven reloads for queries with their own observation-time bounds. */
  refreshOnObservationTimeChange?: boolean | undefined;
  /** Stable fault-source key for deduplicated refresh-failure toast notifications. */
  sourceKey?: string | undefined;
  /** Optional title shown in the persistent refresh-failure toast. */
  refreshErrorTitle?: string | undefined;
  /** Observation timestamp of a retained view whose data is independent of the refresh round. */
  refreshToastAt?: (() => number | undefined) | undefined;
};

export type ScreenQueryRole = "primary" | "detail";

export type ScreenQueryOptions = {
  /**
   * Primary slots synchronize together on both active time changes and refreshes.
   * Detail slots (such as a node drawer) load independently when opened or switched
   * while still joining screen refresh rounds atomically.
   */
  role?: ScreenQueryRole | undefined;
  /** Use a displayed snapshot for independent selections and retries. Coordinated rounds supply their own time. */
  independentAt?: (() => number | undefined) | undefined;
  /** Stable fault-source key for isolated detail-slot toast notifications. */
  sourceKey?: string | undefined;
  /** Optional title shown in persistent toast notifications for this slot. */
  refreshErrorTitle?: string | undefined;
};

export interface ScreenQueryHandle<T> extends AsyncSurfaceHandle {
  readonly data: Ref<T | undefined>;
  /** True only while waiting on a new selection or time before any success arrives. */
  readonly loading: Ref<boolean>;
  /** True while a same-selection background, manual, or historical refresh is in flight. */
  readonly refreshing: Ref<boolean>;
  /** True when the latest attempt failed (paired with retained `data` on refresh failure). */
  readonly failed: Ref<boolean>;
  /** Center UTC timestamp (ms) of the last successful load for the active selection. */
  readonly lastSuccessAt: Ref<number | undefined>;
  /** Explicit observation timestamp `at` (ms) used for the current `data`. */
  readonly observationAt: Ref<number | undefined>;
}

export interface ScreenGroup extends AsyncSurfaceHandle {
  query: <Selection, T>(
    select: () => Selection | undefined,
    load: (selection: Selection, at: number, signal: AbortSignal) => Promise<T>,
    options?: ScreenQueryOptions,
  ) => ScreenQueryHandle<T>;
  /** True when the latest coordinated refresh round failed while retaining previous data. */
  readonly failed: ComputedRef<boolean>;
  readonly lastSuccessAt: ComputedRef<number | undefined>;
}

type InternalSlot = {
  role: ScreenQueryRole;
  independentAt: ScreenQueryOptions["independentAt"];
  sourceKey: string;
  refreshErrorTitle: string;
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
  errorMessage: Ref<string | undefined>;
  lastSuccessAt: Ref<number | undefined>;
  observationAt: Ref<number | undefined>;
  slowTimeSwitch: Ref<boolean>;
  switchTimer: ReturnType<typeof setTimeout> | undefined;
  failureSeq: Ref<number>;
  retryTick: Ref<number>;
  controller: AbortController | undefined;
  inFlight: boolean;
  generation: number;
  roundId: number | undefined;
  activeKey: Ref<string | undefined>;
  causedFailure: boolean;
};

type PendingRound = {
  id: number;
  at: number;
  isTimeSwitch: boolean;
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
  slot.inFlight = false;
  slot.controller?.abort();
  slot.controller = undefined;
}

function clearSlotSwitchTimer(slot: InternalSlot): void {
  if (slot.switchTimer !== undefined) {
    clearTimeout(slot.switchTimer);
    slot.switchTimer = undefined;
  }
  slot.slowTimeSwitch.value = false;
}

function startSlotSwitchTimer(slot: InternalSlot): void {
  clearSlotSwitchTimer(slot);
  slot.switchTimer = setTimeout(() => {
    slot.switchTimer = undefined;
    slot.slowTimeSwitch.value = true;
  }, slowTimeSwitchThresholdMs);
}

function resetSlotData(slot: InternalSlot): void {
  clearSlotSwitchTimer(slot);
  slot.data.value = undefined;
  slot.lastSuccessAt.value = undefined;
  slot.observationAt.value = undefined;
  slot.failed.value = false;
  slot.errorMessage.value = undefined;
  slot.refreshing.value = false;
  slot.causedFailure = false;
}

/**
 * Coordinates one or more queries on the same screen so parallel requests share
 * an explicit observation timestamp, wait for every member of a refresh round
 * before committing together, preserve existing content across historical time
 * switches, and synchronize refresh errors with the deduplicated toast store.
 */
export function useScreenGroup(options: ScreenGroupOptions = {}): ScreenGroup {
  const syncLiveClock = options.syncLiveClock ?? false;
  const groupSourceKey =
    options.sourceKey ?? `surface:${String(++surfaceSequence)}`;
  const groupRefreshErrorTitle = options.refreshErrorTitle ?? "刷新失败";
  const route = useRoute();
  const {
    at: routeAt,
    effectiveAt,
    refreshRound,
    syncLiveObservationTime,
  } = useObservationTime();
  const watchedRouteAt = () =>
    options.refreshOnObservationTimeChange === false
      ? undefined
      : routeAt.value;

  const slots = shallowReactive<InternalSlot[]>([]);
  const detailHandles = shallowReactive<
    {
      slot: InternalSlot;
      handle: ScreenQueryHandle<unknown>;
    }[]
  >([]);
  const groupRetryTick = ref(0);
  const roundFailed = ref(false);
  const groupErrorMessage = ref<string | undefined>(undefined);
  const groupFailureSeq = ref(0);
  const groupLastSuccessAt = ref<number>();
  const groupSettledAt = ref<number>();
  const groupSlowTimeSwitch = ref(false);
  const activeRounds = new Map<number, PendingRound>();

  let groupSwitchTimer: ReturnType<typeof setTimeout> | undefined;
  let roundSequence = 0;
  let releaseRefresh: ScreenRefreshRegistration | undefined;
  let stopWatch: (() => void) | undefined;
  let stopModeWatch: (() => void) | undefined;
  let initialized = false;
  let disposed = false;

  function clearGroupSwitchTimer(): void {
    if (groupSwitchTimer !== undefined) {
      clearTimeout(groupSwitchTimer);
      groupSwitchTimer = undefined;
    }
    groupSlowTimeSwitch.value = false;
  }

  function startGroupSwitchTimer(): void {
    clearGroupSwitchTimer();
    groupSwitchTimer = setTimeout(() => {
      groupSwitchTimer = undefined;
      groupSlowTimeSwitch.value = true;
    }, slowTimeSwitchThresholdMs);
  }

  function reconcileGroupFailure(): void {
    if (
      slots.some(
        (slot) => slot.activeKey.value !== undefined && slot.causedFailure,
      )
    ) {
      return;
    }
    roundFailed.value = false;
    groupErrorMessage.value = undefined;
    for (const slot of slots) {
      if (slot.data.value !== undefined) {
        slot.failed.value = false;
        slot.errorMessage.value = undefined;
      }
    }
  }

  function clearSlotSelection(slot: InternalSlot): void {
    detachFromRound(slot);
    abortSlot(slot);
    const wasFailureSource = slot.causedFailure;
    resetSlotData(slot);
    if (wasFailureSource) reconcileGroupFailure();
    syncRefreshActivity();
  }

  function deactivateSlot(slot: InternalSlot): void {
    clearSlotSelection(slot);
    slot.loading.value = false;
  }

  function isAnySlotInFlight(): boolean {
    if (activeRounds.size > 0) return true;
    return slots.some((slot) => slot.inFlight);
  }

  function syncRefreshActivity(): void {
    if (disposed || releaseRefresh === undefined) return;
    releaseRefresh.update({
      inFlight: isAnySlotInFlight(),
      liveMode: routeAt.value === undefined,
      routePath: route.path,
    });
  }

  function updateRefreshSubscription(): void {
    const anyActive = slots.some((slot) => slot.activeKey.value !== undefined);
    if (anyActive && releaseRefresh === undefined) {
      releaseRefresh = subscribeScreenRefresh(route.path);
    } else if (!anyActive && releaseRefresh !== undefined) {
      releaseRefresh.dispose();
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
      clearGroupSwitchTimer();
      syncRefreshActivity();
      return;
    }
    if (round.staged.size < round.pending.size) return;

    activeRounds.delete(round.id);
    clearGroupSwitchTimer();
    const committedAt = currentCenterNow();
    for (const [slot, value] of round.staged) {
      slot.roundId = undefined;
      slot.inFlight = false;
      clearSlotSwitchTimer(slot);
      slot.data.value = value;
      slot.loading.value = false;
      slot.refreshing.value = false;
      slot.failed.value = false;
      slot.errorMessage.value = undefined;
      slot.causedFailure = false;
      slot.lastSuccessAt.value = committedAt;
      slot.observationAt.value = round.at;
    }
    roundFailed.value = false;
    groupErrorMessage.value = undefined;
    groupLastSuccessAt.value = committedAt;
    groupSettledAt.value = round.at;
    syncRefreshActivity();
  }

  function failRound(
    round: PendingRound,
    causeSlot?: InternalSlot,
    error?: unknown,
  ): void {
    if (round.failed) return;
    round.failed = true;
    activeRounds.delete(round.id);
    round.staged.clear();
    clearGroupSwitchTimer();
    const message = describeSurfaceError(error);
    let hasRetainedData = false;
    for (const slot of round.pending) {
      slot.roundId = undefined;
      abortSlot(slot);
      if (round.isTimeSwitch) resetSlotData(slot);
      else clearSlotSwitchTimer(slot);
      slot.loading.value = false;
      slot.refreshing.value = false;
      slot.failed.value = true;
      slot.errorMessage.value = message;
      slot.failureSeq.value += 1;
      if (slot.data.value !== undefined) hasRetainedData = true;
    }
    round.pending.clear();
    if (causeSlot !== undefined) causeSlot.causedFailure = true;
    if (round.isTimeSwitch) {
      groupLastSuccessAt.value = undefined;
      groupSettledAt.value = undefined;
    }
    groupErrorMessage.value = message;
    groupFailureSeq.value += 1;
    if (hasRetainedData) roundFailed.value = true;
    syncRefreshActivity();
  }

  function runSingleSlot(
    slot: InternalSlot,
    selection: unknown,
    requestedAt: number,
  ): void {
    const at = slot.independentAt?.() ?? requestedAt;
    detachFromRound(slot);
    abortSlot(slot);
    clearSlotSwitchTimer(slot);
    const controller = new AbortController();
    slot.controller = controller;
    slot.inFlight = true;
    const generation = slot.generation;
    if (slot.data.value === undefined) {
      slot.loading.value = true;
      slot.failed.value = false;
      slot.errorMessage.value = undefined;
    } else {
      slot.refreshing.value = true;
    }
    slot.causedFailure = false;

    void slot.load(selection, at, controller.signal).then(
      (value) => {
        if (
          disposed ||
          controller.signal.aborted ||
          generation !== slot.generation
        )
          return;
        slot.inFlight = false;
        clearSlotSwitchTimer(slot);
        const committedAt = currentCenterNow();
        slot.data.value = value;
        slot.loading.value = false;
        slot.refreshing.value = false;
        slot.failed.value = false;
        slot.errorMessage.value = undefined;
        slot.causedFailure = false;
        slot.lastSuccessAt.value = committedAt;
        slot.observationAt.value = at;
        if (slot.role === "primary") {
          roundFailed.value = false;
          groupErrorMessage.value = undefined;
          groupLastSuccessAt.value = committedAt;
          groupSettledAt.value = at;
        }
        syncRefreshActivity();
      },
      (error) => {
        if (
          disposed ||
          controller.signal.aborted ||
          generation !== slot.generation
        )
          return;
        slot.inFlight = false;
        clearSlotSwitchTimer(slot);
        const message = describeSurfaceError(error);
        slot.loading.value = false;
        slot.refreshing.value = false;
        slot.failed.value = true;
        slot.errorMessage.value = message;
        slot.failureSeq.value += 1;
        if (slot.role === "primary" && slot.data.value !== undefined) {
          roundFailed.value = true;
          groupErrorMessage.value = message;
          groupFailureSeq.value += 1;
        }
        syncRefreshActivity();
      },
    );
  }

  function runRound(
    roundSlots: { slot: InternalSlot; selection: unknown }[],
    at: number,
    isTimeSwitch: boolean,
  ): void {
    if (roundSlots.length === 0) return;
    const id = ++roundSequence;
    const round: PendingRound = {
      id,
      at,
      isTimeSwitch,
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
      slot.inFlight = true;
      const generation = slot.generation;
      if (slot.data.value === undefined) {
        slot.loading.value = true;
        slot.failed.value = false;
        slot.errorMessage.value = undefined;
      } else {
        slot.refreshing.value = true;
        if (isTimeSwitch) {
          slot.failed.value = false;
          slot.errorMessage.value = undefined;
        }
      }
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
        (error) => {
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
          // Isolate an open drawer that fails on initial open or historical time switch so the primary canvas commits cleanly.
          if (
            slot.role === "detail" &&
            hasPrimary &&
            (slot.data.value === undefined || round.isTimeSwitch)
          ) {
            slot.roundId = undefined;
            slot.inFlight = false;
            if (round.isTimeSwitch) resetSlotData(slot);
            else clearSlotSwitchTimer(slot);
            slot.loading.value = false;
            slot.refreshing.value = false;
            slot.failed.value = true;
            slot.errorMessage.value = describeSurfaceError(error);
            slot.failureSeq.value += 1;
            round.pending.delete(slot);
            round.staged.delete(slot);
            tryFinalizeRound(round);
            return;
          }
          failRound(round, slot, error);
        },
      );
    }
  }

  function startWatching(): void {
    if (initialized || disposed) return;
    initialized = true;

    let firstRun = true;
    let prevRouteAt = watchedRouteAt();
    let prevRoutePath = route.path;
    let prevRefreshRound = refreshRound.value;
    let prevGroupRetry = groupRetryTick.value;
    let prevKeys: (string | undefined)[] = slots.map(() => undefined);
    let prevRetries: number[] = slots.map((slot) => slot.retryTick.value);

    stopModeWatch = watch([routeAt, () => route.path], () => {
      syncRefreshActivity();
    });

    stopWatch = watch(
      [
        () =>
          slots.map((slot) => {
            const value = slot.select();
            return { value, key: normalizeSelectionKey(value) };
          }),
        watchedRouteAt,
        refreshRound,
        groupRetryTick,
        () => slots.map((slot) => slot.retryTick.value),
        () => route.path,
      ],
      ([
        selections,
        curRouteAt,
        curRefreshRound,
        curGroupRetry,
        slotRetries,
        curRoutePath,
      ]) => {
        if (disposed) return;

        for (let i = 0; i < slots.length; i++) {
          slots[i]!.activeKey.value = selections[i]!.key;
        }
        updateRefreshSubscription();

        const timeChanged = firstRun || curRouteAt !== prevRouteAt;
        const routePathChanged = !firstRun && curRoutePath !== prevRoutePath;
        const groupRetryChanged = !firstRun && curGroupRetry !== prevGroupRetry;
        const roundChanged =
          !firstRun &&
          (curRefreshRound !== prevRefreshRound || groupRetryChanged);
        const switchingTime =
          timeChanged ||
          (roundChanged &&
            [...activeRounds.values()].some((round) => round.isTimeSwitch));

        if (
          syncLiveClock &&
          ((groupRetryChanged && curRouteAt === undefined) ||
            (timeChanged &&
              !firstRun &&
              curRouteAt === undefined &&
              prevRouteAt !== undefined) ||
            (routePathChanged && curRouteAt === undefined))
        ) {
          clearScreenRefreshTimer();
          syncLiveObservationTime();
        }

        const targetAt = effectiveAt.value;

        if (switchingTime) {
          if (releaseRefresh !== undefined) clearScreenRefreshTimer();
          clearGroupSwitchTimer();
          for (const round of activeRounds.values()) {
            round.failed = true;
            activeRounds.delete(round.id);
          }
          roundFailed.value = false;
          groupErrorMessage.value = undefined;

          const atomicBatch: { slot: InternalSlot; selection: unknown }[] = [];
          let anyPrimaryCleared = false;
          let anyPrimaryRetained = false;

          for (let i = 0; i < slots.length; i++) {
            const slot = slots[i]!;
            const { value, key } = selections[i]!;
            const selectionChanged = key !== prevKeys[i];
            detachFromRound(slot);
            abortSlot(slot);
            clearSlotSwitchTimer(slot);

            if (key === undefined) {
              resetSlotData(slot);
              slot.loading.value = false;
              if (slot.role === "primary") anyPrimaryCleared = true;
            } else if (selectionChanged || slot.data.value === undefined) {
              resetSlotData(slot);
              slot.loading.value = true;
              atomicBatch.push({ slot, selection: value });
              if (slot.role === "primary") anyPrimaryCleared = true;
            } else {
              // Keep existing DOM/data intact across historical time switches; apply slow indicator only past 150ms.
              slot.failed.value = false;
              slot.errorMessage.value = undefined;
              slot.causedFailure = false;
              slot.loading.value = false;
              slot.refreshing.value = true;
              startSlotSwitchTimer(slot);
              atomicBatch.push({ slot, selection: value });
              if (slot.role === "primary") anyPrimaryRetained = true;
            }
          }

          if (anyPrimaryRetained && !anyPrimaryCleared) {
            startGroupSwitchTimer();
          } else {
            groupLastSuccessAt.value = undefined;
            if (!anyPrimaryRetained) groupSettledAt.value = undefined;
          }

          runRound(atomicBatch, targetAt, true);
        } else if (roundChanged) {
          const refreshBatch: { slot: InternalSlot; selection: unknown }[] = [];
          for (let i = 0; i < slots.length; i++) {
            const slot = slots[i]!;
            const { value, key } = selections[i]!;
            const keyChanged = key !== prevKeys[i];
            if (key === undefined) {
              deactivateSlot(slot);
            } else if (keyChanged) {
              clearSlotSelection(slot);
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
          runRound(refreshBatch, targetAt, false);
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
              clearSlotSelection(slot);
              runSingleSlot(slot, value, targetAt);
            } else {
              const singleActive =
                slots.filter((entry) => entry.activeKey.value !== undefined)
                  .length === 1;
              if (curRouteAt === undefined && singleActive && syncLiveClock) {
                syncLiveObservationTime();
              }
              runSingleSlot(slot, value, effectiveAt.value);
            }
          }
        }

        syncRefreshActivity();
        firstRun = false;
        prevRouteAt = curRouteAt;
        prevRoutePath = curRoutePath;
        prevRefreshRound = curRefreshRound;
        prevGroupRetry = curGroupRetry;
        prevKeys = selections.map(({ key }) => key);
        prevRetries = [...slotRetries];
      },
      { immediate: true },
    );
  }

  queueMicrotask(startWatching);

  const activePrimarySlots = computed(() =>
    slots.filter(
      (slot) => slot.role === "primary" && slot.activeKey.value !== undefined,
    ),
  );
  const groupHasData = computed(
    () =>
      activePrimarySlots.value.length > 0 &&
      activePrimarySlots.value.every((slot) => slot.data.value !== undefined),
  );
  const groupBlockingError = computed(
    () =>
      !groupHasData.value &&
      activePrimarySlots.value.some((slot) => slot.failed.value),
  );
  const groupInitialLoading = computed(
    () =>
      !groupHasData.value &&
      !groupBlockingError.value &&
      activePrimarySlots.value.some((slot) => slot.loading.value),
  );
  const groupRefreshError = computed(
    () =>
      groupHasData.value &&
      (roundFailed.value ||
        activePrimarySlots.value.some((slot) => slot.failed.value)),
  );
  const resolvedGroupErrorMessage = computed(() => {
    if (groupErrorMessage.value !== undefined) return groupErrorMessage.value;
    return activePrimarySlots.value.find((slot) => slot.failed.value)
      ?.errorMessage.value;
  });

  function reloadGroup(): void {
    clearScreenRefreshTimer();
    groupRetryTick.value += 1;
  }

  const groupHandle: ScreenGroup = {
    sourceKey: groupSourceKey,
    hasData: groupHasData,
    initialLoading: groupInitialLoading,
    slowTimeSwitch: readonly(groupSlowTimeSwitch),
    blockingError: groupBlockingError,
    refreshError: groupRefreshError,
    errorMessage: resolvedGroupErrorMessage,
    settledAt: readonly(groupSettledAt),
    query,
    failed: computed(() => roundFailed.value),
    lastSuccessAt: computed(() => groupLastSuccessAt.value),
    reload: reloadGroup,
  };

  watchEffect(() => {
    if (disposed) return;
    if (groupRefreshError.value) {
      const seq = groupFailureSeq.value;
      void seq;
      upsertToast({
        sourceKey: groupSourceKey,
        kind: "persistent",
        title: groupRefreshErrorTitle,
        message: resolvedGroupErrorMessage.value,
        settledAt: options.refreshToastAt?.() ?? groupSettledAt.value,
        onRetry: reloadGroup,
      });
    } else {
      dismissToast(groupSourceKey);
    }

    for (const { slot, handle } of detailHandles) {
      if (handle.refreshError.value && !groupRefreshError.value) {
        const seq = slot.failureSeq.value;
        void seq;
        upsertToast({
          sourceKey: slot.sourceKey,
          kind: "persistent",
          title: slot.refreshErrorTitle,
          message: handle.errorMessage.value,
          settledAt: handle.settledAt.value,
          onRetry: () => handle.reload(),
        });
      } else {
        dismissToast(slot.sourceKey);
      }
    }
  });

  onScopeDispose(() => {
    disposed = true;
    clearGroupSwitchTimer();
    stopModeWatch?.();
    stopModeWatch = undefined;
    stopWatch?.();
    stopWatch = undefined;
    for (const round of activeRounds.values()) {
      round.failed = true;
    }
    activeRounds.clear();
    dismissToast(groupSourceKey);
    for (const slot of slots) {
      slot.roundId = undefined;
      clearSlotSwitchTimer(slot);
      abortSlot(slot);
      dismissToast(slot.sourceKey);
    }
    releaseRefresh?.dispose();
    releaseRefresh = undefined;
  });

  function query<Selection, T>(
    select: () => Selection | undefined,
    load: (selection: Selection, at: number, signal: AbortSignal) => Promise<T>,
    queryOptions: ScreenQueryOptions = {},
  ): ScreenQueryHandle<T> {
    const initialKey = normalizeSelectionKey(select());
    const data = shallowRef<T>();
    const loading = ref(initialKey !== undefined);
    const refreshing = ref(false);
    const failed = ref(false);
    const errorMessage = ref<string | undefined>(undefined);
    const lastSuccessAt = ref<number>();
    const observationAt = ref<number>();
    const slowTimeSwitch = ref(false);
    const failureSeq = ref(0);
    const retryTick = ref(0);
    const role = queryOptions.role ?? "primary";
    const slotSourceKey =
      queryOptions.sourceKey ??
      (role === "primary"
        ? groupSourceKey
        : `${groupSourceKey}:detail:${String(slots.length)}`);

    const slot: InternalSlot = {
      role,
      independentAt: queryOptions.independentAt,
      sourceKey: slotSourceKey,
      refreshErrorTitle: queryOptions.refreshErrorTitle ?? "刷新失败",
      select,
      load: load as InternalSlot["load"],
      data,
      loading,
      refreshing,
      failed,
      errorMessage,
      lastSuccessAt,
      observationAt,
      slowTimeSwitch,
      switchTimer: undefined,
      failureSeq,
      retryTick,
      controller: undefined,
      inFlight: false,
      generation: 0,
      roundId: undefined,
      activeKey: ref(initialKey),
      causedFailure: false,
    };
    slots.push(slot);

    const hasData = computed(() => data.value !== undefined);
    const initialLoading = computed(
      () => data.value === undefined && loading.value,
    );
    const blockingError = computed(
      () => data.value === undefined && failed.value,
    );
    const refreshError = computed(
      () => data.value !== undefined && failed.value,
    );

    const handle: ScreenQueryHandle<T> = {
      sourceKey: slotSourceKey,
      data,
      loading,
      refreshing,
      failed,
      lastSuccessAt,
      observationAt,
      hasData,
      initialLoading,
      slowTimeSwitch: readonly(slowTimeSwitch),
      blockingError,
      refreshError,
      errorMessage: computed(() => errorMessage.value),
      settledAt: readonly(observationAt),
      reload: () => {
        clearScreenRefreshTimer();
        if (data.value === undefined) retryTick.value += 1;
        else if (role === "detail") retryTick.value += 1;
        else groupRetryTick.value += 1;
      },
    };

    if (role === "detail") {
      detailHandles.push({
        slot,
        handle: handle,
      });
    }

    return handle;
  }

  return groupHandle;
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
  return useScreenGroup(options).query(select, load, {
    sourceKey: options?.sourceKey,
    refreshErrorTitle: options?.refreshErrorTitle,
  });
}

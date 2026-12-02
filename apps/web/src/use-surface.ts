import { ref, shallowRef, watch, type Ref } from "vue";

import { useObservationTime } from "./observation-time.ts";

/** Cancels the old request when the route changes or its view is unmounted. */
export function useSurfaceData<Selection, T>(
  select: () => Selection | undefined,
  load: (
    selection: Selection,
    at: number | undefined,
    signal: AbortSignal,
  ) => Promise<T>,
): { data: Ref<T | undefined>; failed: Ref<boolean>; reload: () => void } {
  const data = shallowRef<T>();
  const failed = ref(false);
  const request = ref(0);
  const { at } = useObservationTime();
  watch(
    [select, at, request],
    async ([selection, at], _previous, cleanup) => {
      data.value = undefined;
      failed.value = false;
      if (selection === undefined) return;
      const controller = new AbortController();
      cleanup(() => controller.abort());
      try {
        const value = await load(selection, at, controller.signal);
        if (!controller.signal.aborted) data.value = value;
      } catch {
        if (!controller.signal.aborted) failed.value = true;
      }
    },
    { immediate: true },
  );
  return {
    data,
    failed,
    reload: () => {
      request.value += 1;
    },
  };
}

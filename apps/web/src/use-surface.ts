import { ref, shallowRef, watch, type Ref } from "vue";

import { requestApi } from "./api.ts";

/** Cancels the old request when the route changes or its view is unmounted. */
export function useSurface<T>(
  path: () => `/api/${string}`,
  decode: (value: unknown) => T,
): { data: Ref<T | undefined>; failed: Ref<boolean>; reload: () => void } {
  const data = shallowRef<T>();
  const failed = ref(false);
  const request = ref(0);
  watch(
    [path, request],
    async ([url], _previous, cleanup) => {
      const controller = new AbortController();
      cleanup(() => controller.abort());
      data.value = undefined;
      failed.value = false;
      try {
        const response = await requestApi(url, { signal: controller.signal });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("Surface request failed");
        }
        const value = decode(await response.json());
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

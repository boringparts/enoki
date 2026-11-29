import { ref, shallowRef, watch, type Ref } from "vue";

import { requestApi } from "./api.ts";
import { useObservationTime } from "./observation-time.ts";

/** Cancels the old request when the route changes or its view is unmounted. */
export function useSurface<T>(
  path: () => `/api/${string}` | undefined,
  decode: (value: unknown) => T,
): { data: Ref<T | undefined>; failed: Ref<boolean>; reload: () => void } {
  const data = shallowRef<T>();
  const failed = ref(false);
  const request = ref(0);
  const { at } = useObservationTime();
  watch(
    [path, at, request],
    async ([path, at], _previous, cleanup) => {
      data.value = undefined;
      failed.value = false;
      if (path === undefined) return;
      const controller = new AbortController();
      cleanup(() => controller.abort());
      const [endpoint, query] = path.split("?", 2);
      const params = new URLSearchParams(query);
      if (at !== undefined) params.set("at", String(at));
      const url =
        `${endpoint}${params.size === 0 ? "" : `?${params.toString()}`}` as `/api/${string}`;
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

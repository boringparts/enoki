import { observedAtSchema } from "@enoki/core";
import { computed } from "vue";
import { useRoute, useRouter, type RouteLocationRaw } from "vue-router";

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

/** Stores the shared observation time in the URL so navigation and reload retain it. */
export function useObservationTime() {
  const route = useRoute();
  const router = useRouter();
  const at = computed(() => {
    const query = route.query.at;
    if (typeof query !== "string" || !/^-?\d+$/u.test(query)) return undefined;
    const result = observedAtSchema.safeParse(Number(query));
    return result.success ? result.data : undefined;
  });

  function changeObservationTime(next?: number) {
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

  return { at, changeObservationTime, replayLink };
}

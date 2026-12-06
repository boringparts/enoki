import { computed, onUnmounted, ref, watch } from "vue";

import {
  observeThemeTokens,
  resolveChartTheme,
  type ChartThemePalette,
} from "./echarts-runtime.ts";
import type { ChartLegendItem } from "./types.ts";

/** Retains legend choices across a card refresh and resets them when the card identity changes. */
export function useChartLegend(
  getBlockId: () => string | undefined,
  getItems: (theme: ChartThemePalette) => ChartLegendItem[],
) {
  const hiddenKeys = ref(new Set<string>());
  const themeTick = ref(0);
  const stopObservingTheme = observeThemeTokens(() => {
    themeTick.value += 1;
  });
  onUnmounted(stopObservingTheme);

  watch(getBlockId, () => {
    hiddenKeys.value = new Set();
  });

  const legendItems = computed(() => {
    void themeTick.value;
    return getItems(resolveChartTheme());
  });

  const visibleKeys = computed(() =>
    legendItems.value
      .filter(({ key }) => !hiddenKeys.value.has(key))
      .map(({ key }) => key),
  );

  function setVisibleKeys(keys: unknown): void {
    if (!Array.isArray(keys)) return;
    const shown = new Set(keys.filter((key) => typeof key === "string"));
    hiddenKeys.value = new Set(
      legendItems.value
        .filter(({ key }) => !shown.has(key))
        .map(({ key }) => key),
    );
  }

  return { hiddenKeys, legendItems, visibleKeys, setVisibleKeys };
}

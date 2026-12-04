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

  function toggleKey(key: string): void {
    const next = new Set(hiddenKeys.value);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    hiddenKeys.value = next;
  }

  return { hiddenKeys, legendItems, toggleKey };
}

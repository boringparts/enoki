<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";

import {
  EChartsCanvas,
  getSeriesLegendItems,
  observeThemeTokens,
  resolveChartTheme,
  type ChartRenderSpec,
  type SeriesChartInput,
} from "../charts/index.ts";

const props = withDefaults(
  defineProps<{
    block?: SeriesChartInput | undefined;
    underlay?: boolean | undefined;
    framed?: boolean | undefined;
  }>(),
  {
    underlay: false,
    framed: false,
  },
);

const hiddenKeys = ref(new Set<string>());
const themeTick = ref(0);

const stopThemeObserver = observeThemeTokens(() => {
  themeTick.value += 1;
});
onUnmounted(stopThemeObserver);

watch(
  () => props.block?.blockId,
  () => {
    hiddenKeys.value = new Set();
  },
);

const legendItems = computed(() => {
  void themeTick.value;
  if (props.block === undefined) return [];
  const items = getSeriesLegendItems(props.block, resolveChartTheme());
  if (
    items.length === 1 &&
    items[0]!.label === props.block.title &&
    !items[0]!.missing
  ) {
    return [];
  }
  return items;
});

const renderSpec = computed<ChartRenderSpec | undefined>(() =>
  props.block === undefined ? undefined : { kind: "series", data: props.block },
);

function toggleSeries(key: string): void {
  const next = new Set(hiddenKeys.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  hiddenKeys.value = next;
}
</script>

<template>
  <div
    v-if="underlay"
    aria-hidden="true"
    class="flex h-52 w-full flex-col justify-between px-4 py-4"
  >
    <div
      class="flex flex-1 flex-col justify-between border-b border-l border-line/80 pb-2 pl-2"
    >
      <div class="border-t border-dashed border-line/60" />
      <div class="border-t border-dashed border-line/60" />
      <div class="border-t border-dashed border-line/60" />
      <div class="border-t border-dashed border-line/60" />
    </div>
    <div class="mt-2 flex justify-between px-2">
      <span class="h-2.5 w-10 rounded bg-line/60" />
      <span class="h-2.5 w-10 rounded bg-line/60" />
      <span class="h-2.5 w-10 rounded bg-line/60" />
    </div>
  </div>
  <div
    v-else-if="block && renderSpec"
    v-bind="framed ? {} : { role: 'region', 'aria-label': block.title }"
    class="min-w-0 space-y-2 px-2 pb-3 sm:px-4"
  >
    <EChartsCanvas
      :spec="renderSpec"
      :hidden-keys="hiddenKeys"
      enable-zoom
      height-class="h-52"
    />
    <div
      v-if="legendItems.length > 0"
      role="group"
      aria-label="序列图例"
      class="flex flex-wrap items-center gap-1.5 px-1"
    >
      <button
        v-for="item in legendItems"
        :key="item.key"
        type="button"
        :aria-pressed="!hiddenKeys.has(item.key)"
        class="inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs transition-opacity focus-visible:ring-2 focus-visible:ring-action/50"
        :class="
          hiddenKeys.has(item.key)
            ? 'border-line/70 bg-paper text-muted opacity-55'
            : 'border-line bg-panel text-ink hover:border-ink/30'
        "
        @click="toggleSeries(item.key)"
      >
        <span
          data-legend-swatch
          class="size-2 shrink-0 rounded-full"
          :style="{ backgroundColor: item.color }"
          aria-hidden="true"
        />
        <span class="wrap-anywhere">{{ item.label }}</span>
        <span
          v-if="item.missing"
          class="rounded bg-paper px-1 text-[10px] text-muted"
          >无样本</span
        >
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";

import {
  EChartsCanvas,
  getSeriesLegendItems,
  useChartLegend,
  type ChartRenderSpec,
  type SeriesChartInput,
} from "../charts/index.ts";

const props = defineProps<{
  block?: SeriesChartInput | undefined;
  underlay?: boolean | undefined;
}>();

const { hiddenKeys, legendItems, toggleKey } = useChartLegend(
  () => props.block?.blockId,
  (theme) => {
    if (props.block === undefined) return [];
    const items = getSeriesLegendItems(props.block, theme);
    if (
      items.length === 1 &&
      items[0]!.label === props.block.title &&
      (props.underlay || !items[0]!.missing)
    ) {
      return [];
    }
    return items;
  },
);

const renderSpec = computed<ChartRenderSpec>(() => ({
  kind: "series",
  data: props.block ?? { blockId: "", title: "", stale: false, lines: [] },
}));
</script>

<template>
  <div
    v-if="block || underlay"
    :inert="underlay"
    role="region"
    :aria-label="block?.title"
    class="min-w-0 space-y-2 px-2 pb-3 sm:px-4"
  >
    <EChartsCanvas
      :spec="renderSpec"
      :underlay="underlay"
      :hidden-keys="hiddenKeys"
      :enable-zoom="!underlay"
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
        @click="toggleKey(item.key)"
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

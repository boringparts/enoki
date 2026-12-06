<script setup lang="ts">
import { ToggleGroupItem, ToggleGroupRoot } from "reka-ui";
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

const { hiddenKeys, legendItems, visibleKeys, setVisibleKeys } = useChartLegend(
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
    <ToggleGroupRoot
      v-if="legendItems.length > 0"
      type="multiple"
      :model-value="visibleKeys"
      aria-label="序列图例"
      class="flex flex-wrap items-center gap-1.5 px-1"
      @update:model-value="setVisibleKeys"
    >
      <ToggleGroupItem
        v-for="item in legendItems"
        :key="item.key"
        :value="item.key"
        class="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-line bg-panel px-2 py-0.5 text-xs text-ink outline-none transition-opacity hover:border-ink/30 focus-visible:ring-2 focus-visible:ring-action/50 data-[state=off]:border-line/70 data-[state=off]:bg-paper data-[state=off]:text-muted data-[state=off]:opacity-55"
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
      </ToggleGroupItem>
    </ToggleGroupRoot>
  </div>
</template>

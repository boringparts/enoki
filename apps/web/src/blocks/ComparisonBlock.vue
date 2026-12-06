<script setup lang="ts">
import { ToggleGroupItem, ToggleGroupRoot } from "reka-ui";
import { computed } from "vue";

import {
  EChartsCanvas,
  getComparisonLegendItems,
  hasIncompleteParts,
  useChartLegend,
  resolveComparisonMode,
  type ComparisonChartInput,
} from "../charts/index.ts";

const props = defineProps<{
  block?: ComparisonChartInput | undefined;
  underlay?: boolean | undefined;
}>();

const { hiddenKeys, legendItems, visibleKeys, setVisibleKeys } = useChartLegend(
  () => props.block?.blockId,
  (theme) =>
    props.block === undefined
      ? []
      : getComparisonLegendItems(props.block, theme),
);

const renderSpec = computed(() => ({
  kind: "comparison" as const,
  data: props.block ?? { blockId: "", title: "", stale: false, items: [] },
}));

const mode = computed(() => resolveComparisonMode(renderSpec.value.data));

const canvasHeightPx = computed<number | undefined>(() => {
  if (props.block === undefined || mode.value === "parts-donut") {
    return undefined;
  }
  const hasUnallocatedRow =
    mode.value === "parts-bar" &&
    props.block.total !== undefined &&
    !hasIncompleteParts(props.block);
  const rows = props.block.items.length + (hasUnallocatedRow ? 1 : 0);
  if (rows <= 6) return undefined;
  return Math.min(480, Math.max(208, rows * 30 + 36));
});
</script>

<template>
  <div
    v-if="!underlay && block && block.items.length === 0"
    role="region"
    :aria-label="block.title"
    class="px-4 py-8 text-center text-xs text-muted"
  >
    暂无记录
  </div>
  <div
    v-else-if="block || underlay"
    :inert="underlay"
    role="region"
    :aria-label="block?.title"
    :data-comparison-mode="mode"
    class="min-w-0 space-y-2 px-2 pb-3 sm:px-4"
  >
    <EChartsCanvas
      :spec="renderSpec"
      :underlay="underlay"
      :hidden-keys="hiddenKeys"
      :height-class="mode === 'parts-donut' ? 'h-56' : 'h-52'"
      :height-px="canvasHeightPx"
    />
    <ToggleGroupRoot
      v-if="legendItems.length > 0"
      type="multiple"
      :model-value="visibleKeys"
      aria-label="对比图例"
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
        <span
          v-else-if="item.detail"
          :title="item.detailTitle"
          class="text-muted tabular-nums"
          >{{ item.detail }}</span
        >
      </ToggleGroupItem>
    </ToggleGroupRoot>
  </div>
</template>

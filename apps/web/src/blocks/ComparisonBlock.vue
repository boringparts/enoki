<script setup lang="ts">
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

const { hiddenKeys, legendItems, toggleKey } = useChartLegend(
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
    <div
      v-if="legendItems.length > 0"
      role="group"
      aria-label="对比图例"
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
        <span
          v-else-if="item.detail"
          :title="item.detailTitle"
          class="text-muted tabular-nums"
          >{{ item.detail }}</span
        >
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";

import {
  EChartsCanvas,
  getComparisonLegendItems,
  hasIncompleteParts,
  observeThemeTokens,
  resolveChartTheme,
  resolveComparisonMode,
  type ChartRenderSpec,
  type ComparisonChartInput,
} from "../charts/index.ts";

const props = withDefaults(
  defineProps<{
    block?: ComparisonChartInput | undefined;
    underlay?: boolean | undefined;
    underlayDonut?: boolean | undefined;
    framed?: boolean | undefined;
  }>(),
  {
    underlay: false,
    underlayDonut: false,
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

const mode = computed(() =>
  props.block === undefined ? undefined : resolveComparisonMode(props.block),
);

const legendItems = computed(() => {
  void themeTick.value;
  if (props.block === undefined) return [];
  return getComparisonLegendItems(props.block, resolveChartTheme());
});

const renderSpec = computed<ChartRenderSpec | undefined>(() =>
  props.block === undefined
    ? undefined
    : { kind: "comparison", data: props.block },
);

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

function toggleKey(key: string): void {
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
    class="flex h-52 w-full items-center justify-center px-4 py-4"
  >
    <div
      v-if="underlayDonut"
      class="size-36 rounded-full border-[16px] border-line/60"
    />
    <div v-else class="flex h-full w-full flex-col justify-between py-2">
      <div class="h-3.5 w-3/4 rounded bg-line/60" />
      <div class="h-3.5 w-1/2 rounded bg-line/60" />
      <div class="h-3.5 w-5/6 rounded bg-line/60" />
      <div class="h-3.5 w-2/3 rounded bg-line/60" />
    </div>
  </div>
  <div
    v-else-if="block && block.items.length === 0"
    v-bind="framed ? {} : { role: 'region', 'aria-label': block.title }"
    class="px-4 py-8 text-center text-xs text-muted"
  >
    暂无记录
  </div>
  <div
    v-else-if="block && renderSpec"
    v-bind="framed ? {} : { role: 'region', 'aria-label': block.title }"
    :data-comparison-mode="mode"
    class="min-w-0 space-y-2 px-2 pb-3 sm:px-4"
  >
    <EChartsCanvas
      :spec="renderSpec"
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
        <span v-else-if="item.detail" class="text-muted tabular-nums">{{
          item.detail
        }}</span>
      </button>
    </div>
  </div>
</template>

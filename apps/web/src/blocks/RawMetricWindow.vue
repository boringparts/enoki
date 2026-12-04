<script setup lang="ts">
import { computed } from "vue";

import {
  isSeriesLineAvailable,
  type SeriesChartInput,
} from "../charts/index.ts";
import { readMetricWindowSurface } from "../state/api.ts";
import { useScreenQuery } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import BlockStateOverlay from "../ui/BlockStateOverlay.vue";
import SeriesBlock from "./SeriesBlock.vue";

const props = defineProps<{
  nodeId: string;
  metricKey: string;
}>();

const windowQuery = useScreenQuery(
  () => ({ nodeId: props.nodeId, key: props.metricKey }),
  ({ nodeId, key }, at, signal) =>
    readMetricWindowSurface({ nodeId, key }, at, signal),
  {
    sourceKey: `raw-metric-window:${props.nodeId}:${props.metricKey}`,
    refreshErrorTitle: `${props.metricKey} 历史图表刷新失败`,
  },
);

const seriesInput = computed<SeriesChartInput | undefined>(() => {
  const surface = windowQuery.data.value;
  if (surface === undefined) return undefined;
  return {
    ...surface.series,
    from: surface.from,
    to: surface.to,
  };
});

const hasValues = computed(
  () => seriesInput.value?.lines.some(isSeriesLineAvailable) ?? false,
);
</script>

<template>
  <figure :aria-label="metricKey">
    <AsyncRegion :state="windowQuery" size="panel">
      <template #skeleton>
        <div
          class="h-52 w-full animate-pulse rounded-lg bg-paper"
          aria-hidden="true"
        />
      </template>
      <template #error="{ retry, message }">
        <div class="relative isolate overflow-hidden rounded-lg bg-slate-50">
          <SeriesBlock underlay />
          <BlockStateOverlay tone="failed" role="alert">
            <span class="font-medium">加载失败</span>
            <button
              type="button"
              class="pointer-events-auto cursor-pointer font-medium text-action underline underline-offset-4"
              @click="retry()"
            >
              重试
            </button>
            <p v-if="message" class="w-full text-center">{{ message }}</p>
          </BlockStateOverlay>
        </div>
      </template>
      <div v-if="seriesInput">
        <div
          class="relative isolate overflow-hidden rounded-lg"
          :class="{ 'bg-slate-50': !hasValues }"
        >
          <SeriesBlock :block="seriesInput" :underlay="!hasValues" />
          <BlockStateOverlay v-if="!hasValues" tone="insufficient">
            数据不足
          </BlockStateOverlay>
        </div>
        <p
          v-if="hasValues && seriesInput.stale"
          class="px-4 pb-2 text-xs text-muted"
        >
          数据过期
        </p>
        <p
          v-if="hasValues && windowQuery.data.value?.status === 'insufficient'"
          class="px-4 pb-2 text-xs text-muted"
        >
          数据不足
        </p>
      </div>
    </AsyncRegion>
  </figure>
</template>

<script setup lang="ts">
import type { LensCardOutcome } from "@enoki/core";
import { computed } from "vue";

import {
  isSeriesLineAvailable,
  type SeriesChartInput,
} from "../charts/index.ts";
import { readMetricWindowSurface } from "../state/api.ts";
import { useScreenQuery } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import BlockFrame from "../ui/BlockFrame.vue";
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
  () =>
    seriesInput.value?.lines.some((line) => isSeriesLineAvailable(line)) ??
    false,
);

const outcome = computed<LensCardOutcome | undefined>(() => {
  const surface = windowQuery.data.value;
  if (surface === undefined) return undefined;
  if (surface.status === "available" && hasValues.value) {
    return {
      status: "available",
      lensId: "",
      blockId: surface.series.blockId,
      scope: "node",
      nodeId: props.nodeId,
      kind: "series",
      title: surface.series.title,
      block: surface.series,
      inputs: [],
    };
  }
  return {
    status: "insufficient",
    lensId: "",
    blockId: surface.series.blockId,
    scope: "node",
    nodeId: props.nodeId,
    kind: "series",
    title: surface.series.title,
    stale: surface.series.stale,
    partial: {
      unit: surface.series.unit,
      from: surface.from,
      to: surface.to,
      lines: surface.series.lines,
    },
    inputs: [],
  };
});
</script>

<template>
  <AsyncRegion
    :state="windowQuery"
    size="panel"
    :error-title="`${metricKey} 加载失败`"
  >
    <template #skeleton>
      <div
        class="h-52 w-full animate-pulse rounded-xl border border-line bg-paper"
        aria-hidden="true"
      />
    </template>
    <BlockFrame
      v-if="outcome && seriesInput"
      as="figure"
      :outcome="outcome"
      :has-partial-data="hasValues"
      :inspectable="false"
    >
      <template #default>
        <SeriesBlock :block="seriesInput" framed />
      </template>
      <template #underlay>
        <SeriesBlock underlay />
      </template>
    </BlockFrame>
  </AsyncRegion>
</template>

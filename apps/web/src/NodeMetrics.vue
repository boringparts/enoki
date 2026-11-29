<script setup lang="ts">
import { metricWindowSurfaceSchema, type MetricDescriptor } from "@enoki/core";
import { computed, ref } from "vue";

import {
  displayObservationTime,
  parseDateTimeInput,
} from "./observation-time.ts";
import SeriesChart from "./SeriesChart.vue";
import SurfaceStatus from "./SurfaceStatus.vue";
import { useSurface } from "./use-surface.ts";

const props = defineProps<{
  nodeId: string;
  metrics: MetricDescriptor[];
  billingAvailable: boolean;
}>();
const expanded = ref(false);
const metricKey = ref(props.metrics[0]?.key);
const input = ref("");
const from = ref<number>();
const billing = ref(false);
const canUseBilling = computed(() => {
  const metric = props.metrics.find(({ key }) => key === metricKey.value);
  return metric?.kind === "counter" && props.billingAvailable;
});
const { data, failed, reload } = useSurface(
  () => {
    if (!expanded.value || metricKey.value === undefined) return undefined;
    const path =
      `/api/nodes/${encodeURIComponent(props.nodeId)}/metrics/${encodeURIComponent(metricKey.value)}` as const;
    if (from.value !== undefined)
      return `${path}?view=chart&from=${from.value}`;
    if (billing.value && canUseBilling.value)
      return `${path}?view=chart&window=billing`;
    return `${path}?view=chart`;
  },
  (value) => metricWindowSurfaceSchema.parse(value),
);

function apply(): void {
  from.value = input.value === "" ? undefined : parseDateTimeInput(input.value);
  billing.value = false;
}

function selectBilling(): void {
  input.value = "";
  from.value = undefined;
  billing.value = true;
}
</script>

<template>
  <details
    class="rounded-xl border border-line bg-panel px-4 py-3"
    @toggle="expanded = ($event.currentTarget as HTMLDetailsElement).open"
  >
    <summary class="cursor-pointer text-sm font-medium text-forest">
      查询指标窗口
    </summary>
    <form class="mt-3 flex flex-wrap items-end gap-2" @submit.prevent="apply">
      <label class="grid gap-1.5 text-sm text-muted">
        指标
        <select
          v-model="metricKey"
          class="max-w-full rounded-md border border-line bg-paper px-2 py-1.5 text-ink outline-none focus:border-forest"
        >
          <option
            v-for="metric in metrics"
            :key="metric.key"
            :value="metric.key"
          >
            {{ metric.key }}
          </option>
        </select>
      </label>
      <label class="grid gap-1.5 text-sm text-muted">
        窗口起点（UTC）
        <input
          v-model="input"
          type="datetime-local"
          step="0.001"
          class="min-w-0 rounded-md border border-line bg-paper px-2 py-1.5 text-ink outline-none focus:border-forest"
        />
      </label>
      <button
        type="submit"
        class="rounded-md bg-forest px-3 py-1.5 text-sm font-semibold text-white outline-none hover:bg-ink focus-visible:ring-2 focus-visible:ring-forest/50"
      >
        查询
      </button>
      <button
        v-if="canUseBilling"
        type="button"
        class="rounded-md border border-line px-3 py-1.5 text-sm text-forest outline-none hover:border-forest focus-visible:ring-2 focus-visible:ring-forest/50"
        @click="selectBilling"
      >
        本月账期
      </button>
    </form>
    <SurfaceStatus
      :failed="failed"
      :loading="data === undefined"
      @retry="reload"
    >
      <div v-if="data" class="mt-4 space-y-2">
        <SeriesChart :block="data.series" />
        <p class="text-xs tabular-nums text-muted">
          {{ displayObservationTime(data.from) }} 至
          {{ displayObservationTime(data.to) }}
        </p>
        <p
          v-if="data.status === 'insufficient'"
          class="mt-1 text-sm text-muted"
        >
          数据不足
        </p>
        <p
          v-else-if="data.delta !== undefined"
          class="mt-1 text-lg font-semibold tabular-nums"
        >
          {{ data.delta }} {{ data.unit }}
        </p>
        <div
          v-for="segment in data.segments"
          :key="segment.from"
          class="mt-3 border-t border-line pt-3"
        >
          <p class="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
            <span class="font-medium">{{
              segment.granularity === "raw" ? "原始采样" : "小时汇总"
            }}</span>
            <span class="text-xs tabular-nums text-muted"
              >{{ displayObservationTime(segment.from) }} 至
              {{ displayObservationTime(segment.to) }}</span
            >
          </p>
          <details class="mt-2 text-xs text-muted">
            <summary class="cursor-pointer">
              {{ segment.points.length }} 条记录
            </summary>
            <ul class="mt-2 max-h-60 space-y-1 overflow-y-auto tabular-nums">
              <template v-if="segment.granularity === 'raw'">
                <li v-for="(point, index) in segment.points" :key="index">
                  {{ displayObservationTime(point.observedAt) }} ·
                  {{ point.value }} {{ data.unit }}
                </li>
              </template>
              <template v-else>
                <li v-for="point in segment.points" :key="point.from">
                  {{ displayObservationTime(point.from) }}
                  <template v-if="point.delta !== undefined">
                    · 增量 {{ point.delta }} {{ data.unit }}</template
                  >
                  <template v-else-if="point.avg !== undefined">
                    · 最小 {{ point.min }} · 平均 {{ point.avg }} · 最大
                    {{ point.max }} {{ data.unit }}</template
                  >
                </li>
              </template>
            </ul>
          </details>
        </div>
        <ul
          v-if="data.gaps.length"
          class="mt-3 space-y-1 text-xs tabular-nums text-muted"
        >
          <li v-for="gap in data.gaps" :key="gap.from">
            未覆盖 {{ displayObservationTime(gap.from) }} 至
            {{ displayObservationTime(gap.to) }}
          </li>
        </ul>
      </div>
    </SurfaceStatus>
  </details>
</template>

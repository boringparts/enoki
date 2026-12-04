<script setup lang="ts">
import { metricUnitFormat, type MetricUnit } from "@enoki/core";
import { ChevronDown } from "@lucide/vue";
import { ref, watch } from "vue";

import { provideCursorSyncScope } from "../charts/index.ts";
import { readNodeMetrics } from "../state/api.ts";
import { displayObservationTime } from "../state/observation-time.ts";
import { useScreenQuery } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import RawMetricWindow from "./RawMetricWindow.vue";
import { formatBlockUnit } from "./unit-format.ts";

const props = defineProps<{ nodeId: string }>();

provideCursorSyncScope();

const expandedKeys = ref(new Set<string>());
watch(
  () => props.nodeId,
  () => {
    expandedKeys.value = new Set();
  },
);

const metricsQuery = useScreenQuery(() => props.nodeId, readNodeMetrics, {
  sourceKey: "node:raw-metrics",
  refreshErrorTitle: "原始指标刷新失败",
});

function toggleExpanded(key: string): void {
  const next = new Set(expandedKeys.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  expandedKeys.value = next;
}

function kindLabel(kind: "gauge" | "counter"): string {
  return kind === "counter" ? "累计值" : "瞬时值";
}

function unitLabel(unit: MetricUnit): string {
  const resolved = metricUnitFormat(unit);
  if (typeof resolved === "string") {
    return resolved.length > 0 ? resolved : "计数";
  }
  if ("base" in resolved) return resolved.units[0];
  return resolved.steps[0][1];
}
</script>

<template>
  <section class="space-y-2">
    <h2 class="font-semibold">原始连续指标</h2>
    <AsyncRegion
      :state="metricsQuery"
      size="panel"
      error-title="原始指标加载失败"
    >
      <template #skeleton>
        <div
          class="divide-y divide-line rounded-lg border border-line bg-panel px-3"
          aria-hidden="true"
        >
          <div v-for="row in 2" :key="row" class="space-y-2 py-3">
            <div class="flex items-center justify-between gap-3">
              <div class="h-4 w-40 animate-pulse rounded bg-line/60" />
              <div class="h-4 w-20 animate-pulse rounded bg-line/50" />
            </div>
            <div class="h-3 w-56 animate-pulse rounded bg-line/40" />
          </div>
        </div>
      </template>

      <template v-if="metricsQuery.data.value">
        <p
          v-if="metricsQuery.data.value.metrics.length === 0"
          class="rounded-lg border border-line bg-panel px-3 py-3 text-sm text-muted"
        >
          当前观测时刻暂无原始连续指标。
        </p>
        <ul
          v-else
          class="divide-y divide-line rounded-lg border border-line bg-panel px-3 text-sm"
        >
          <li
            v-for="entry in metricsQuery.data.value.metrics"
            :key="entry.key"
            class="py-3"
          >
            <button
              type="button"
              :aria-expanded="expandedKeys.has(entry.key)"
              class="flex w-full cursor-pointer items-start justify-between gap-3 rounded text-left outline-none hover:text-action focus-visible:ring-2 focus-visible:ring-action/50"
              @click="toggleExpanded(entry.key)"
            >
              <span class="min-w-0 space-y-1">
                <span class="flex flex-wrap items-center gap-2">
                  <span
                    class="font-mono text-xs font-medium wrap-anywhere sm:text-sm"
                  >
                    {{ entry.key }}
                  </span>
                  <span
                    class="rounded border border-line bg-paper px-1.5 py-0.5 text-xs font-normal text-muted"
                  >
                    {{ kindLabel(entry.kind) }}
                  </span>
                  <span
                    class="rounded border border-line bg-paper px-1.5 py-0.5 text-xs font-normal text-muted"
                  >
                    {{ unitLabel(entry.unit) }}
                  </span>
                </span>
                <span
                  v-if="entry.latest"
                  class="block text-xs wrap-anywhere text-muted"
                >
                  {{ entry.latest.provenance.observerId }} ·
                  {{ entry.latest.provenance.collectorId }} ·
                  {{ entry.latest.provenance.collectorVersion }} ·
                  {{
                    displayObservationTime(entry.latest.provenance.observedAt)
                  }}
                </span>
              </span>
              <span class="inline-flex shrink-0 items-center gap-2">
                <span
                  v-if="entry.latest"
                  class="font-medium text-ink tabular-nums"
                >
                  {{
                    formatBlockUnit(
                      entry.latest.value,
                      metricUnitFormat(entry.unit),
                    )
                  }}
                </span>
                <span v-else class="text-xs text-muted">暂无近期读数</span>
                <ChevronDown
                  :size="16"
                  aria-hidden="true"
                  class="text-muted transition-transform duration-150"
                  :class="expandedKeys.has(entry.key) ? 'rotate-180' : ''"
                />
              </span>
            </button>
            <div v-if="expandedKeys.has(entry.key)" class="mt-3">
              <RawMetricWindow :node-id="nodeId" :metric-key="entry.key" />
            </div>
          </li>
        </ul>
      </template>
    </AsyncRegion>
  </section>
</template>

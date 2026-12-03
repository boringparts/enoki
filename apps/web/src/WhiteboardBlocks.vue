<script setup lang="ts">
import type {
  FallbackMetricGroup,
  SeriesSurface,
  ViewBlock,
} from "@enoki/core";
import { computed } from "vue";

import type { CheckRowItem } from "./check-row.ts";
import CheckUptime from "./CheckUptime.vue";
import CompactBlocks from "./CompactBlocks.vue";
import LensInspector from "./LensInspector.vue";
import SeriesChart from "./SeriesChart.vue";

const props = defineProps<{
  blocks: ViewBlock[];
  checks?: CheckRowItem[] | undefined;
  uptime?: CheckRowItem[] | undefined;
  series?: SeriesSurface[] | undefined;
  fallbackMetrics?: FallbackMetricGroup[] | undefined;
}>();

const checkRows = computed(() => props.checks ?? props.uptime);
</script>

<template>
  <CompactBlocks :blocks="blocks" inspectable />
  <CheckUptime v-if="checkRows?.length" :checks="checkRows" />
  <SeriesChart v-for="chart in series" :key="chart.blockId" :block="chart" />
  <template v-for="block in blocks" :key="block.blockId">
    <div
      v-if="block.kind === 'table' && block.rows.length"
      class="overflow-x-auto rounded-xl border border-line bg-panel"
      :class="block.stale ? 'text-muted' : ''"
    >
      <table class="w-full border-collapse text-left text-sm">
        <caption class="px-4 py-3 text-left font-semibold">
          <LensInspector
            v-if="block.lensId"
            :lens-id="block.lensId"
            :title="block.title"
            trigger-class="text-left font-semibold hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
          />
          <template v-else>{{ block.title }}</template>
          <span v-if="block.stale" class="sr-only">数据过期</span>
        </caption>
        <thead class="border-y border-line bg-paper text-xs text-muted">
          <tr>
            <th
              v-for="column in block.columns"
              :key="column.key"
              scope="col"
              class="px-4 py-2 font-medium"
              :class="column.align === 'right' ? 'text-right' : ''"
            >
              {{ column.label }}
            </th>
          </tr>
        </thead>
        <tbody class="divide-y divide-line">
          <tr v-for="(row, index) in block.rows" :key="index">
            <td
              v-for="column in block.columns"
              :key="column.key"
              class="px-4 py-2 tabular-nums"
              :class="column.align === 'right' ? 'text-right' : ''"
            >
              {{ row[column.key] }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </template>
  <section
    v-for="group in fallbackMetrics"
    :key="group.groupId"
    class="space-y-2"
  >
    <h2 class="text-sm font-semibold">{{ group.title }}</h2>
    <div class="grid min-w-0 gap-3 xl:grid-cols-2">
      <SeriesChart
        v-for="chart in group.series"
        :key="chart.blockId"
        :block="chart"
      />
    </div>
  </section>
</template>

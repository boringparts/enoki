<script setup lang="ts">
import {
  observedAtSchema,
  type FallbackMetricGroup,
  type LensCardOutcome,
  type SeriesSurface,
  type ViewBlock,
} from "@enoki/core";
import { computed, inject } from "vue";
import { routeLocationKey } from "vue-router";

import type { CheckRowItem } from "./check-row.ts";
import CheckUptime from "./CheckUptime.vue";
import CompactBlocks from "./CompactBlocks.vue";
import LensInspector from "./LensInspector.vue";
import SeriesChart from "./SeriesChart.vue";
import { useLensCardRetries } from "./use-lens-retries.ts";

const props = defineProps<{
  blocks: ViewBlock[];
  outcomes?: LensCardOutcome[] | undefined;
  checks?: CheckRowItem[] | undefined;
  series?: SeriesSurface[] | undefined;
  fallbackMetrics?: FallbackMetricGroup[] | undefined;
  observationAt?: number | undefined;
}>();

const route = inject(routeLocationKey, undefined);
const replayAt = computed(() => {
  const query = route?.query.at;
  if (typeof query !== "string" || !/^-?\d+$/u.test(query)) return undefined;
  const parsed = observedAtSchema.safeParse(Number(query));
  return parsed.success ? parsed.data : undefined;
});

const { overrides, retrying, retryOutcome } = useLensCardRetries(
  [() => props.outcomes, () => props.blocks],
  () => props.observationAt ?? replayAt.value,
);

const effectiveOutcomes = computed<LensCardOutcome[]>(() => {
  const base: LensCardOutcome[] =
    props.outcomes !== undefined
      ? props.outcomes
      : props.blocks.map((block) => ({
          status: "available",
          lensId: block.lensId ?? block.blockId,
          blockId: block.blockId,
          scope: "node",
          kind: block.kind,
          title: block.title,
          block,
          inputs: [],
          presentedMetrics: [],
        }));
  return base
    .map((item) => overrides.value.get(item.blockId)?.item ?? item)
    .filter((item) => item.status !== "not_applicable");
});

const effectiveBlocks = computed(() =>
  effectiveOutcomes.value.flatMap((item) =>
    item.status === "available" ? [item.block] : [],
  ),
);

const seriesByBlockId = computed(() => {
  const map = new Map<string, SeriesSurface>();
  for (const chart of props.series ?? []) map.set(chart.blockId, chart);
  for (const [blockId, override] of overrides.value) {
    if (override.series !== undefined) map.set(blockId, override.series);
  }
  return map;
});

const seriesOutcomes = computed(() =>
  effectiveOutcomes.value.filter((item) => item.kind === "series"),
);
const extraSeries = computed(() => {
  const known = new Set(seriesOutcomes.value.map((item) => item.blockId));
  return (props.series ?? []).filter((chart) => !known.has(chart.blockId));
});
const tableOutcomes = computed(() =>
  effectiveOutcomes.value.filter((item) => item.kind === "table"),
);

const visibleFallbackMetrics = computed(() => {
  const groups = props.fallbackMetrics ?? [];
  if (groups.length === 0 || overrides.value.size === 0) return groups;
  const coveredMetrics = new Set<string>();
  for (const { item } of overrides.value.values()) {
    if (item.status !== "available" && item.status !== "insufficient") continue;
    for (const metric of item.presentedMetrics ?? []) {
      coveredMetrics.add(JSON.stringify([metric.nodeId, metric.key]));
    }
  }
  if (coveredMetrics.size === 0) return groups;
  return groups.flatMap((group) => {
    const series = group.series.filter(
      (chart) =>
        !(
          chart.lines.length > 0 &&
          chart.lines.every((line) =>
            coveredMetrics.has(JSON.stringify([line.nodeId, line.metricKey])),
          )
        ),
    );
    return series.length > 0 ? [{ ...group, series }] : [];
  });
});
</script>

<template>
  <CompactBlocks
    :blocks="effectiveBlocks"
    :outcomes="effectiveOutcomes"
    :retrying="retrying"
    inspectable
    @retry="retryOutcome"
  />
  <CheckUptime v-if="checks?.length" :checks="checks" />
  <SeriesChart
    v-for="outcome in seriesOutcomes"
    :key="outcome.blockId"
    :block="seriesByBlockId.get(outcome.blockId)"
    :outcome="outcome"
    :retrying="retrying.has(outcome.blockId)"
    @retry="retryOutcome(outcome)"
  />
  <SeriesChart
    v-for="chart in extraSeries"
    :key="chart.blockId"
    :block="chart"
  />
  <template v-for="outcome in tableOutcomes" :key="outcome.blockId">
    <div
      v-if="outcome.status === 'failed'"
      :data-block-id="outcome.blockId"
      role="status"
      class="rounded-xl border border-rose-200 bg-rose-50/40 p-4 text-sm"
    >
      <div class="flex flex-wrap items-center justify-between gap-4">
        <span class="font-semibold">
          <LensInspector
            v-if="outcome.lensId"
            :lens-id="outcome.lensId"
            :title="outcome.title"
            trigger-class="text-left font-semibold hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
          />
          <template v-else>{{ outcome.title }}</template>
        </span>
        <div class="flex items-center gap-3">
          <span class="text-rose-800">暂时无法计算此表格。</span>
          <button
            type="button"
            :disabled="retrying.has(outcome.blockId)"
            class="font-medium text-action underline underline-offset-4 disabled:opacity-50"
            @click="retryOutcome(outcome)"
          >
            重试
          </button>
        </div>
      </div>
    </div>
    <div
      v-else-if="
        outcome.status === 'available' && outcome.block.kind === 'table'
      "
      :data-block-id="outcome.blockId"
      class="overflow-x-auto rounded-xl border border-line bg-panel"
      :class="outcome.block.stale ? 'text-muted' : ''"
    >
      <table class="w-full border-collapse text-left text-sm">
        <caption class="px-4 py-3 text-left font-semibold">
          <span class="inline-flex flex-wrap items-center gap-2">
            <LensInspector
              v-if="outcome.block.lensId"
              :lens-id="outcome.block.lensId"
              :title="outcome.block.title"
              trigger-class="text-left font-semibold hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
            />
            <template v-else>{{ outcome.block.title }}</template>
            <span
              v-if="outcome.block.stale"
              class="rounded border border-line bg-paper px-1.5 py-0.5 text-xs font-normal text-muted"
              >数据过期</span
            >
          </span>
        </caption>
        <thead class="border-y border-line bg-paper text-xs text-muted">
          <tr>
            <th
              v-for="column in outcome.block.columns"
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
          <tr v-if="outcome.block.rows.length === 0">
            <td
              :colspan="outcome.block.columns.length"
              class="px-4 py-6 text-center text-muted"
            >
              暂无记录
            </td>
          </tr>
          <tr v-for="(row, index) in outcome.block.rows" v-else :key="index">
            <td
              v-for="column in outcome.block.columns"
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
    <div
      v-else-if="outcome.status === 'insufficient'"
      :data-block-id="outcome.blockId"
      class="relative overflow-x-auto rounded-xl border border-line bg-panel"
      :class="outcome.stale ? 'text-muted' : ''"
    >
      <table
        v-if="outcome.partial?.columns?.length"
        class="w-full border-collapse text-left text-sm"
      >
        <caption class="px-4 py-3 text-left font-semibold">
          <span class="inline-flex flex-wrap items-center gap-2">
            <LensInspector
              v-if="outcome.lensId"
              :lens-id="outcome.lensId"
              :title="outcome.title"
              trigger-class="text-left font-semibold hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
            />
            <template v-else>{{ outcome.title }}</template>
            <span
              v-if="outcome.stale"
              class="rounded border border-line bg-paper px-1.5 py-0.5 text-xs font-normal text-muted"
              >数据过期</span
            >
          </span>
        </caption>
        <thead class="border-y border-line bg-paper text-xs text-muted">
          <tr>
            <th
              v-for="column in outcome.partial.columns"
              :key="column.key"
              scope="col"
              class="px-4 py-2 font-medium"
              :class="column.align === 'right' ? 'text-right' : ''"
            >
              {{ column.label }}
            </th>
          </tr>
        </thead>
        <tbody class="relative divide-y divide-line">
          <tr v-for="(row, index) in outcome.partial.rows ?? []" :key="index">
            <td
              v-for="column in outcome.partial.columns"
              :key="column.key"
              class="px-4 py-2 tabular-nums"
              :class="column.align === 'right' ? 'text-right' : ''"
            >
              {{ row[column.key] }}
            </td>
          </tr>
          <tr v-if="!outcome.partial.rows?.length">
            <td :colspan="outcome.partial.columns.length" class="h-16" />
          </tr>
        </tbody>
      </table>
      <div v-else class="px-4 py-3 font-semibold">
        <span class="inline-flex flex-wrap items-center gap-2">
          <LensInspector
            v-if="outcome.lensId"
            :lens-id="outcome.lensId"
            :title="outcome.title"
            trigger-class="text-left font-semibold hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
          />
          <template v-else>{{ outcome.title }}</template>
          <span
            v-if="outcome.stale"
            class="rounded border border-line bg-paper px-1.5 py-0.5 text-xs font-normal text-muted"
            >数据过期</span
          >
        </span>
      </div>
      <div
        class="pointer-events-none flex items-center justify-center bg-slate-200/65 px-4 py-3 text-xs font-medium text-muted"
        :class="
          outcome.partial?.columns?.length
            ? 'border-t border-line'
            : 'min-h-16 border-t border-line'
        "
      >
        数据不足
      </div>
    </div>
  </template>
  <section
    v-for="group in visibleFallbackMetrics"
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

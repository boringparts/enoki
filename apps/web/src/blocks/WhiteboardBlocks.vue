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

import type { CheckRowItem } from "../check-row.ts";
import CheckUptime from "../CheckUptime.vue";
import SeriesChart from "../SeriesChart.vue";
import { toSyntheticAvailableOutcome } from "../ui/block-frame.ts";
import BlockFrame from "../ui/BlockFrame.vue";
import { useLensCardRetries } from "../use-lens-retries.ts";
import CompactBlocks from "./CompactBlocks.vue";
import TableBlock from "./TableBlock.vue";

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
      : props.blocks.map((block) => toSyntheticAvailableOutcome(block));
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
const comparisonOutcomes = computed(() =>
  effectiveOutcomes.value.filter((item) => item.kind === "comparison"),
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
  <BlockFrame
    v-for="outcome in tableOutcomes"
    :key="outcome.blockId"
    :outcome="outcome"
    :retrying="retrying.has(outcome.blockId)"
    inspectable
    @retry="retryOutcome(outcome)"
  >
    <template #default="{ title, block, partial }">
      <TableBlock
        :title="title"
        :columns="
          block?.kind === 'table' ? block.columns : (partial?.columns ?? [])
        "
        :rows="block?.kind === 'table' ? block.rows : (partial?.rows ?? [])"
      />
    </template>
    <template #underlay="{ partial }">
      <TableBlock underlay :columns="partial?.columns" />
    </template>
  </BlockFrame>
  <BlockFrame
    v-for="outcome in comparisonOutcomes"
    :key="outcome.blockId"
    as="figure"
    :outcome="outcome"
    :retrying="retrying.has(outcome.blockId)"
    inspectable
    @retry="retryOutcome(outcome)"
  >
    <template #default="{ block, partial }">
      <div class="px-4 pb-4 text-xs text-muted">
        <p
          v-if="
            (block?.kind === 'comparison'
              ? block.items.length
              : (partial?.items?.length ?? 0)) === 0
          "
          class="py-4 text-center"
        >
          暂无记录
        </p>
        <ul v-else class="space-y-1.5">
          <li
            v-for="item in block?.kind === 'comparison'
              ? block.items
              : (partial?.items ?? [])"
            :key="item.label"
            class="flex items-center justify-between gap-2"
          >
            <span>{{ item.label }}</span>
          </li>
        </ul>
      </div>
    </template>
    <template #underlay>
      <div
        aria-hidden="true"
        class="flex h-44 w-full flex-col justify-between px-4 py-4"
      >
        <div class="h-3.5 w-3/4 rounded bg-line/60" />
        <div class="h-3.5 w-1/2 rounded bg-line/60" />
        <div class="h-3.5 w-5/6 rounded bg-line/60" />
        <div class="h-3.5 w-2/3 rounded bg-line/60" />
      </div>
    </template>
  </BlockFrame>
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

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

import {
  hasComparisonValues,
  isSeriesLineAvailable,
  provideCursorSyncScope,
  resolveComparisonMode,
  type ComparisonChartInput,
  type SeriesChartInput,
} from "../charts/index.ts";
import type { CheckRowItem } from "../check-row.ts";
import CheckUptime from "../CheckUptime.vue";
import { toSyntheticAvailableOutcome } from "../ui/block-frame.ts";
import BlockFrame from "../ui/BlockFrame.vue";
import { useLensCardRetries } from "../use-lens-retries.ts";
import CompactBlocks from "./CompactBlocks.vue";
import ComparisonBlock from "./ComparisonBlock.vue";
import SeriesBlock from "./SeriesBlock.vue";
import TableBlock from "./TableBlock.vue";

const props = defineProps<{
  blocks: ViewBlock[];
  outcomes?: LensCardOutcome[] | undefined;
  checks?: CheckRowItem[] | undefined;
  series?: SeriesSurface[] | undefined;
  fallbackMetrics?: FallbackMetricGroup[] | undefined;
  observationAt?: number | undefined;
}>();

provideCursorSyncScope();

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

function hasHydratedLinePayloads(
  lines: ReadonlyArray<{ points?: unknown; buckets?: unknown }> | undefined,
): boolean {
  return (
    lines?.some(
      (line) => line.points !== undefined || line.buckets !== undefined,
    ) ?? false
  );
}

function resolveSeriesInput(
  outcome: LensCardOutcome,
): SeriesChartInput | undefined {
  if (
    outcome.status === "available" &&
    outcome.block.kind === "series" &&
    hasHydratedLinePayloads(outcome.block.lines)
  ) {
    return outcome.block;
  }
  if (
    outcome.status === "insufficient" &&
    outcome.partial?.lines !== undefined &&
    hasHydratedLinePayloads(outcome.partial.lines)
  ) {
    return {
      blockId: outcome.blockId,
      title: outcome.title,
      unit: outcome.partial.unit ?? "count",
      stale: outcome.stale ?? false,
      windowSeconds: outcome.partial.windowSeconds,
      bucketSeconds: outcome.partial.bucketSeconds,
      relation: outcome.partial.relation,
      capacity: outcome.partial.capacity,
      from: outcome.partial.from,
      to: outcome.partial.to,
      lines: outcome.partial.lines,
    };
  }
  return seriesByBlockId.value.get(outcome.blockId);
}

function seriesHasData(outcome: LensCardOutcome): boolean {
  const resolved = resolveSeriesInput(outcome);
  if (resolved === undefined) return false;
  return resolved.lines.some(isSeriesLineAvailable);
}

function seriesPartialDetailFromInput(
  input: SeriesChartInput | undefined,
): string | undefined {
  if (input === undefined) return undefined;
  const available = input.lines.some(isSeriesLineAvailable);
  if (!available) return undefined;
  const missing = input.lines.filter((line) => !isSeriesLineAvailable(line));
  return missing.length > 0
    ? `缺 ${missing.map((line) => line.label).join("、")}`
    : undefined;
}

function seriesPartialDetail(outcome: LensCardOutcome): string | undefined {
  return seriesPartialDetailFromInput(resolveSeriesInput(outcome));
}

function resolveComparisonInput(
  outcome: LensCardOutcome,
): ComparisonChartInput | undefined {
  if (outcome.status === "available" && outcome.block.kind === "comparison") {
    return outcome.block;
  }
  if (outcome.status === "insufficient" && outcome.partial !== undefined) {
    return {
      blockId: outcome.blockId,
      title: outcome.title,
      unit: outcome.partial.unit ?? "",
      stale: outcome.stale ?? false,
      composition: outcome.partial.composition,
      total: outcome.partial.total,
      fields: outcome.partial.fields,
      items: outcome.partial.items ?? [],
    };
  }
  return undefined;
}

function comparisonHasData(outcome: LensCardOutcome): boolean | undefined {
  if (outcome.status === "available") return undefined;
  const resolved = resolveComparisonInput(outcome);
  if (resolved === undefined) return false;
  return hasComparisonValues(resolved);
}

function comparisonPartialDetail(outcome: LensCardOutcome): string | undefined {
  if (outcome.status !== "insufficient") return undefined;
  const resolved = resolveComparisonInput(outcome);
  if (resolved === undefined || !hasComparisonValues(resolved))
    return undefined;
  const missing: string[] = [];
  for (const item of resolved.items) {
    if ("values" in item) {
      const missingFields = (resolved.fields ?? [])
        .filter(
          (f) =>
            item.values[f.key] === null || item.values[f.key] === undefined,
        )
        .map((f) => `${item.label}:${f.label}`);
      missing.push(...missingFields);
    } else if (item.value === undefined) {
      missing.push(item.label);
    }
  }
  return missing.length > 0 ? `缺 ${missing.join("、")}` : undefined;
}

function isDonutComparisonUnderlay(outcome: LensCardOutcome): boolean {
  const resolved = resolveComparisonInput(outcome);
  if (resolved === undefined) return false;
  return resolveComparisonMode(resolved) === "parts-donut";
}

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
  <BlockFrame
    v-for="outcome in seriesOutcomes"
    :key="outcome.blockId"
    as="figure"
    :outcome="outcome"
    :has-partial-data="seriesHasData(outcome)"
    :partial-detail="seriesPartialDetail(outcome)"
    :retrying="retrying.has(outcome.blockId)"
    inspectable
    @retry="retryOutcome(outcome)"
  >
    <template #default>
      <SeriesBlock :block="resolveSeriesInput(outcome)" framed />
    </template>
    <template #underlay>
      <SeriesBlock underlay />
    </template>
  </BlockFrame>
  <BlockFrame
    v-for="chart in extraSeries"
    :key="chart.blockId"
    as="figure"
    :outcome="toSyntheticAvailableOutcome(chart, 'global')"
    :has-partial-data="chart.lines.some(isSeriesLineAvailable)"
    :partial-detail="seriesPartialDetailFromInput(chart)"
    :inspectable="Boolean(chart.lensId)"
  >
    <template #default>
      <SeriesBlock :block="chart" framed />
    </template>
    <template #underlay>
      <SeriesBlock underlay />
    </template>
  </BlockFrame>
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
    :has-partial-data="comparisonHasData(outcome)"
    :partial-detail="comparisonPartialDetail(outcome)"
    :retrying="retrying.has(outcome.blockId)"
    inspectable
    @retry="retryOutcome(outcome)"
  >
    <template #default>
      <ComparisonBlock :block="resolveComparisonInput(outcome)" framed />
    </template>
    <template #underlay>
      <ComparisonBlock
        underlay
        :underlay-donut="isDonutComparisonUnderlay(outcome)"
      />
    </template>
  </BlockFrame>
  <section
    v-for="group in visibleFallbackMetrics"
    :key="group.groupId"
    class="space-y-2"
  >
    <h2 class="text-sm font-semibold">{{ group.title }}</h2>
    <div class="grid min-w-0 gap-3 xl:grid-cols-2">
      <BlockFrame
        v-for="chart in group.series"
        :key="chart.blockId"
        as="figure"
        :outcome="toSyntheticAvailableOutcome(chart, 'global')"
        :has-partial-data="chart.lines.some(isSeriesLineAvailable)"
        :partial-detail="seriesPartialDetailFromInput(chart)"
        :inspectable="Boolean(chart.lensId)"
      >
        <template #default>
          <SeriesBlock :block="chart" framed />
        </template>
        <template #underlay>
          <SeriesBlock underlay />
        </template>
      </BlockFrame>
    </div>
  </section>
</template>

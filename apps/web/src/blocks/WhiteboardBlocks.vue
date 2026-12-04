<script setup lang="ts">
import { observedAtSchema, type LensCardOutcome } from "@enoki/core";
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
import type { CheckRowItem } from "../checks/check-row.ts";
import CheckUptime from "../checks/CheckUptime.vue";
import { useLensCardRetries } from "../state/use-lens-retries.ts";
import BlockFrame from "../ui/BlockFrame.vue";
import CompactBlocks from "./CompactBlocks.vue";
import ComparisonBlock from "./ComparisonBlock.vue";
import SeriesBlock from "./SeriesBlock.vue";
import TableBlock from "./TableBlock.vue";

const props = defineProps<{
  outcomes?: readonly LensCardOutcome[] | undefined;
  checks?: CheckRowItem[] | undefined;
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
  [() => props.outcomes],
  () => props.observationAt ?? replayAt.value,
);

function assertNever(value: never): never {
  throw new Error(`Unhandled case: ${String(value)}`);
}

const effectiveOutcomes = computed<LensCardOutcome[]>(() =>
  (props.outcomes ?? [])
    .map((item) => overrides.value.get(item.blockId)?.item ?? item)
    .filter((item) => item.status !== "not_applicable"),
);

const partitionedOutcomes = computed(() => {
  const series: LensCardOutcome[] = [];
  const tables: LensCardOutcome[] = [];
  const comparisons: LensCardOutcome[] = [];
  for (const outcome of effectiveOutcomes.value) {
    switch (outcome.kind) {
      case "stat":
      case "meter":
        break;
      case "series":
        series.push(outcome);
        break;
      case "table":
        tables.push(outcome);
        break;
      case "comparison":
        comparisons.push(outcome);
        break;
      default:
        assertNever(outcome.kind);
    }
  }
  return { series, tables, comparisons };
});

const seriesOutcomes = computed(() => partitionedOutcomes.value.series);
const tableOutcomes = computed(() => partitionedOutcomes.value.tables);
const comparisonOutcomes = computed(
  () => partitionedOutcomes.value.comparisons,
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
      unit: outcome.partial.unit ?? "",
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
  return undefined;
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
      partial: true,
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
    } else if (item.value === undefined || item.value === null) {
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
</script>

<template>
  <CompactBlocks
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
</template>

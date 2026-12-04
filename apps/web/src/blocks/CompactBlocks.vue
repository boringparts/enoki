<script setup lang="ts">
import type { LensCardOutcome, LensPartial, ViewBlock } from "@enoki/core";
import { computed } from "vue";

import CompactBlockFrame from "../ui/CompactBlockFrame.vue";
import MeterBlock from "./MeterBlock.vue";
import StatBlock from "./StatBlock.vue";
import { formatMeterReading } from "./unit-format.ts";

const props = defineProps<{
  outcomes?: readonly LensCardOutcome[] | undefined;
  inspectable?: boolean;
  retrying?: ReadonlySet<string> | undefined;
  statLayout?: "wrap" | "grid";
}>();
const emit = defineEmits<{
  retry: [outcome: LensCardOutcome];
}>();

function assertNever(value: never): never {
  throw new Error(`Unhandled case: ${String(value)}`);
}

const partitioned = computed(() => {
  const meters: LensCardOutcome[] = [];
  const stats: LensCardOutcome[] = [];
  for (const outcome of props.outcomes ?? []) {
    switch (outcome.status) {
      case "not_applicable":
        continue;
      case "available":
      case "insufficient":
      case "failed":
        break;
      default:
        assertNever(outcome);
    }
    switch (outcome.kind) {
      case "meter":
        meters.push(outcome);
        break;
      case "stat":
        stats.push(outcome);
        break;
      case "table":
      case "series":
      case "comparison":
        break;
      default:
        assertNever(outcome.kind);
    }
  }
  return {
    items: [...meters, ...stats],
    meters,
    stats,
  };
});

const items = computed(() => partitioned.value.items);
const meters = computed(() => partitioned.value.meters);
const stats = computed(() => partitioned.value.stats);

function meterSummary(
  block: ViewBlock | undefined,
  partial: LensPartial | undefined,
): string {
  if (block?.kind === "meter") return formatMeterReading(block);
  if (partial?.current !== undefined && partial.max !== undefined) {
    return formatMeterReading(partial);
  }
  return "";
}
</script>

<template>
  <div v-if="items.length" class="space-y-3">
    <ul v-if="meters.length" class="space-y-3">
      <CompactBlockFrame
        v-for="item in meters"
        :key="item.blockId"
        :outcome="item"
        variant="meter"
        :inspectable="inspectable"
        :retrying="retrying?.has(item.blockId)"
        @retry="emit('retry', item)"
      >
        <template #header-extra="{ block, partial }">
          <span class="text-muted tabular-nums">{{
            meterSummary(block, partial)
          }}</span>
        </template>
        <template #default="{ title, block, partial, stale }">
          <MeterBlock
            :title="title"
            :current="
              block?.kind === 'meter' ? block.current : partial?.current
            "
            :max="block?.kind === 'meter' ? block.max : partial?.max"
            :ratio="block?.kind === 'meter' ? block.ratio : partial?.ratio"
            :unit="block?.kind === 'meter' ? block.unit : partial?.unit"
            :detail="block?.kind === 'meter' ? block.detail : partial?.detail"
            :stale="stale"
          />
        </template>
        <template #underlay>
          <MeterBlock underlay />
        </template>
      </CompactBlockFrame>
    </ul>
    <ul
      v-if="stats.length"
      :class="
        statLayout === 'grid'
          ? 'grid grid-cols-2 gap-2'
          : 'flex flex-wrap gap-2'
      "
    >
      <CompactBlockFrame
        v-for="item in stats"
        :key="item.blockId"
        :outcome="item"
        variant="stat"
        :fill="statLayout === 'grid'"
        :inspectable="inspectable"
        :retrying="retrying?.has(item.blockId)"
        @retry="emit('retry', item)"
      >
        <template #default="{ block, partial }">
          <StatBlock
            :value="block?.kind === 'stat' ? block.value : partial?.value"
            :subtitle="
              block?.kind === 'stat' ? block.subtitle : partial?.subtitle
            "
          />
        </template>
        <template #underlay>
          <StatBlock underlay />
        </template>
      </CompactBlockFrame>
    </ul>
  </div>
</template>

<script setup lang="ts">
import type { LensCardOutcome, LensPartial, ViewBlock } from "@enoki/core";
import { computed } from "vue";

import { toSyntheticAvailableOutcome } from "../ui/block-frame.ts";
import CompactBlockFrame from "../ui/CompactBlockFrame.vue";
import MeterBlock from "./MeterBlock.vue";
import StatBlock from "./StatBlock.vue";
import { formatMeterReading } from "./unit-format.ts";

const props = defineProps<{
  blocks: ViewBlock[];
  outcomes?: LensCardOutcome[] | undefined;
  inspectable?: boolean;
  retrying?: ReadonlySet<string> | undefined;
}>();
const emit = defineEmits<{
  retry: [outcome: LensCardOutcome];
}>();

const items = computed(() => {
  if (props.outcomes !== undefined) {
    return props.outcomes.filter(
      (outcome) =>
        outcome.status !== "not_applicable" &&
        (outcome.kind === "meter" || outcome.kind === "stat"),
    );
  }
  return props.blocks
    .filter(
      (block): block is Extract<ViewBlock, { kind: "meter" | "stat" }> =>
        block.kind === "meter" || block.kind === "stat",
    )
    .map((block) => toSyntheticAvailableOutcome(block));
});
const meters = computed(() =>
  items.value.filter((item) => item.kind === "meter"),
);
const stats = computed(() =>
  items.value.filter((item) => item.kind === "stat"),
);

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
    <ul v-if="stats.length" class="flex flex-wrap gap-2">
      <CompactBlockFrame
        v-for="item in stats"
        :key="item.blockId"
        :outcome="item"
        variant="stat"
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

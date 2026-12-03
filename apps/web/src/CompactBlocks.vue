<script setup lang="ts">
import type { ViewBlock } from "@enoki/core";
import { computed } from "vue";

import LensInspector from "./LensInspector.vue";
import { compactBlocks, meterCurrent, metricValue } from "./view-blocks.ts";

const props = defineProps<{
  blocks: ViewBlock[];
  inspectable?: boolean;
}>();
const compact = computed(() => compactBlocks(props.blocks));
const meters = computed(() =>
  compact.value.filter((block) => block.kind === "meter"),
);
const stats = computed(() =>
  compact.value.filter((block) => block.kind === "stat"),
);
</script>

<template>
  <div v-if="compact.length" class="space-y-3">
    <ul v-if="meters.length" class="space-y-3">
      <li
        v-for="block in meters"
        :key="block.blockId"
        :class="block.stale ? 'text-muted' : ''"
      >
        <div
          class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs"
        >
          <LensInspector
            v-if="inspectable && block.lensId"
            :lens-id="block.lensId"
            :title="block.title"
            trigger-class="text-left font-medium hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
          />
          <span v-else class="font-medium">{{ block.title }}</span>
          <span class="text-muted tabular-nums">
            {{ meterCurrent(block) }} /
            {{ block.displayMax ?? metricValue(block.max, block.unit) }}
          </span>
        </div>
        <div
          role="progressbar"
          :aria-label="block.title"
          :aria-valuenow="Math.round(block.ratio * 100)"
          :aria-valuetext="`${meterCurrent(block)} / ${block.displayMax ?? metricValue(block.max, block.unit)}${block.stale ? '，数据过期' : ''}`"
          class="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-line"
        >
          <div
            class="h-full rounded-full"
            :class="block.stale ? 'bg-slate-400' : 'bg-action'"
            :style="{ width: `${block.ratio * 100}%` }"
          />
        </div>
      </li>
    </ul>
    <ul v-if="stats.length" class="flex flex-wrap gap-2">
      <li
        v-for="block in stats"
        :key="block.blockId"
        class="inline-flex flex-wrap items-baseline gap-x-2 rounded-md border border-line px-2 py-1 text-xs"
        :class="block.stale ? 'bg-paper text-muted' : 'bg-panel text-ink'"
      >
        <LensInspector
          v-if="inspectable && block.lensId"
          :lens-id="block.lensId"
          :title="block.title"
          trigger-class="text-left text-muted hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
        />
        <span v-else class="text-muted">{{ block.title }}</span>
        <strong class="font-semibold tabular-nums">{{ block.value }}</strong>
        <span v-if="block.subtitle" class="text-muted">{{
          block.subtitle
        }}</span>
        <span v-if="block.stale" class="sr-only">数据过期</span>
      </li>
    </ul>
  </div>
</template>

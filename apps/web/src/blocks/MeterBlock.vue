<script setup lang="ts">
import type { UnitFormat } from "@enoki/core";
import { computed } from "vue";

import { formatMeterReading } from "./unit-format.ts";

const props = defineProps<{
  title?: string | undefined;
  current?: number | undefined;
  max?: number | undefined;
  ratio?: number | undefined;
  unit?: UnitFormat | undefined;
  observationAt?: number | undefined;
  detail?: string | undefined;
  stale?: boolean | undefined;
  underlay?: boolean | undefined;
}>();

const effectiveRatio = computed(() => {
  if (props.ratio !== undefined) return Math.min(1, Math.max(0, props.ratio));
  if (props.current !== undefined && props.max !== undefined && props.max > 0) {
    return Math.min(1, Math.max(0, props.current / props.max));
  }
  return 0;
});

const valueText = computed(() => {
  const { text: summary } = formatMeterReading(props, props.observationAt);
  return props.stale ? `${summary}，数据过期` : summary;
});
</script>

<template>
  <div
    v-if="underlay"
    aria-hidden="true"
    class="flex h-7 w-full items-center rounded bg-paper px-1.5"
  >
    <div class="h-1.5 w-full rounded-full bg-line/80" />
  </div>
  <div
    v-else
    role="progressbar"
    :aria-label="title"
    :aria-valuenow="Math.round(effectiveRatio * 100)"
    :aria-valuetext="valueText"
    class="h-1.5 w-full overflow-hidden rounded-full bg-line"
  >
    <div
      class="h-full rounded-full"
      :class="stale ? 'bg-slate-400' : 'bg-action'"
      :style="{ width: `${effectiveRatio * 100}%` }"
    />
  </div>
</template>

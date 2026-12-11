<script setup lang="ts">
import type { UnitFormat } from "@enoki/core";
import { ProgressIndicator, ProgressRoot } from "reka-ui";
import { computed } from "vue";

import { formatMeterReading } from "./unit-format.ts";

const props = defineProps<{
  title?: string | undefined;
  current?: number | undefined;
  max?: number | undefined;
  ratio?: number | undefined;
  unit?: UnitFormat | undefined;
  observationAt?: number | undefined;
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

/** Percentage points on the 0-100 track exposed to assistive technology. */
const percentage = computed(() => Math.round(effectiveRatio.value * 100));

const valueText = computed(() => {
  const { text: summary } = formatMeterReading(props, props.observationAt);
  return props.stale ? `${summary}，数据过期` : summary;
});
</script>

<template>
  <div
    v-if="underlay"
    aria-hidden="true"
    class="h-1.5 w-full overflow-hidden rounded-full bg-placeholder"
  />
  <ProgressRoot
    v-else
    :model-value="percentage"
    :max="100"
    :get-value-label="() => title ?? '计量条'"
    :get-value-text="() => valueText"
    class="h-1.5 w-full overflow-hidden rounded-full bg-line"
  >
    <ProgressIndicator
      class="h-full rounded-full"
      :class="stale ? 'bg-slate-400' : 'bg-action'"
      :style="{ width: `${percentage}%` }"
    />
  </ProgressRoot>
</template>

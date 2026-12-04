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
    :role="underlay ? undefined : 'progressbar'"
    :aria-hidden="underlay ? true : undefined"
    :aria-label="underlay ? undefined : title"
    :aria-valuenow="underlay ? undefined : Math.round(effectiveRatio * 100)"
    :aria-valuetext="underlay ? undefined : valueText"
    class="h-1.5 w-full overflow-hidden rounded-full"
    :class="underlay ? 'bg-[#a8b7c4]' : 'bg-line'"
  >
    <div
      v-if="!underlay"
      class="h-full rounded-full"
      :class="stale ? 'bg-slate-400' : 'bg-action'"
      :style="{ width: `${effectiveRatio * 100}%` }"
    />
  </div>
</template>

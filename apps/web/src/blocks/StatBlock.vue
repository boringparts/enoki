<script setup lang="ts">
import type { UnitFormat } from "@enoki/core";
import { computed } from "vue";

import { formatReading } from "./unit-format.ts";

const props = defineProps<{
  value?: string | number | boolean | undefined;
  unit?: UnitFormat | undefined;
  observationAt?: number | undefined;
  underlay?: boolean | undefined;
}>();

const reading = computed(() =>
  formatReading(props.value, props.unit, props.observationAt),
);
</script>

<template>
  <div
    :aria-hidden="underlay ? true : undefined"
    class="flex min-h-[1lh] min-w-0 items-center"
  >
    <span
      v-if="underlay"
      class="h-[0.55em] w-13 max-w-full rounded bg-[#a7b7c5]"
    />
    <strong
      v-else
      :title="reading.title"
      class="min-w-0 font-semibold wrap-anywhere tabular-nums text-ink"
      >{{ reading.text }}</strong
    >
  </div>
</template>

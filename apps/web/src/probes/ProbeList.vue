<script setup lang="ts">
import type { ProbeRowItem } from "./probe-row.ts";
import ProbeRow from "./ProbeRow.vue";

defineProps<{
  probes: readonly ProbeRowItem[];
  observationAt?: number | undefined;
}>();
</script>

<template>
  <section
    v-if="probes.length > 0"
    aria-label="探针"
    class="@container rounded-xl border border-line bg-panel px-4 sm:px-5"
  >
    <ul class="divide-y divide-line">
      <ProbeRow
        v-for="probe in probes"
        :key="probe.probeId"
        :probe="probe"
        :observation-at="observationAt"
      />
    </ul>
  </section>
</template>

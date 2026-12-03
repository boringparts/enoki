<script setup lang="ts">
import type { CheckRowItem } from "./check-row.ts";
import CheckRow from "./CheckRow.vue";

defineProps<{ checks: CheckRowItem[] }>();
</script>

<template>
  <section
    v-if="checks.length"
    aria-label="检查"
    class="@container rounded-xl border border-line bg-panel px-4 py-1 sm:px-5"
  >
    <ul class="divide-y divide-line">
      <CheckRow v-for="check in checks" :key="check.checkId" :check="check" />
    </ul>
  </section>
</template>

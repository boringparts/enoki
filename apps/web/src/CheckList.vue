<script setup lang="ts">
import type { CheckSurface } from "@enoki/core";

import CheckInspector from "./CheckInspector.vue";
import { checkLabels } from "./node-indicator.ts";

defineProps<{ checks: CheckSurface[] }>();
</script>

<template>
  <section
    v-if="checks.length"
    class="rounded-xl border border-line bg-panel p-5"
  >
    <h2 class="font-semibold">检查</h2>
    <ul class="mt-2 divide-y divide-line">
      <li
        v-for="check in checks"
        :key="check.checkId"
        class="grid gap-1 py-2.5 text-sm"
      >
        <div class="flex items-baseline justify-between gap-3">
          <CheckInspector :check-id="check.checkId" :name="check.name" />
          <span class="shrink-0 text-xs text-muted">{{
            checkLabels[check.verdict.state]
          }}</span>
        </div>
        <p v-if="check.verdict.detail" class="text-muted wrap-anywhere">
          {{ check.verdict.detail }}
        </p>
      </li>
    </ul>
  </section>
</template>

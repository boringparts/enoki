<script setup lang="ts">
import { computed } from "vue";

import { readCheckResults, readLensResults } from "./api.ts";
import SurfaceStatus from "./SurfaceStatus.vue";
import { useScreenGroup } from "./use-surface.ts";
import WhiteboardBlocks from "./WhiteboardBlocks.vue";

const screen = useScreenGroup({ syncLiveClock: true });
const checks = screen.query(
  () => true,
  (_, at, signal) =>
    readCheckResults({ include: ["recent", "uptime"] }, at, signal),
);
const lenses = screen.query(
  () => true,
  (_, at, signal) =>
    readLensResults(
      { scope: "global", at, include: ["series", "fallback"] },
      signal,
    ),
);

const ready = computed(
  () => checks.data.value !== undefined && lenses.data.value !== undefined,
);
const loading = computed(
  () => !ready.value && (checks.loading.value || lenses.loading.value),
);
const failed = computed(() =>
  ready.value
    ? screen.failed.value
    : checks.failed.value || lenses.failed.value,
);
</script>

<template>
  <SurfaceStatus
    :failed="failed"
    :loading="loading || !ready"
    :last-success-at="screen.lastSuccessAt.value"
    @retry="screen.reload"
  >
    <div v-if="checks.data.value && lenses.data.value" class="space-y-5">
      <WhiteboardBlocks
        :blocks="[]"
        :outcomes="lenses.data.value.items"
        :checks="checks.data.value.items"
        :series="lenses.data.value.series"
        :fallback-metrics="lenses.data.value.fallbackMetrics"
        :observation-at="lenses.data.value.at"
      />
    </div>
  </SurfaceStatus>
</template>

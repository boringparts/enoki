<script setup lang="ts">
import { readGlobal } from "./api.ts";
import SurfaceStatus from "./SurfaceStatus.vue";
import { useSurfaceData } from "./use-surface.ts";
import WhiteboardBlocks from "./WhiteboardBlocks.vue";

const {
  data: fleet,
  failed,
  reload,
} = useSurfaceData(
  () => true,
  (_, at, signal) => readGlobal(at, signal),
);
</script>

<template>
  <SurfaceStatus
    :failed="failed"
    :loading="fleet === undefined"
    @retry="reload"
  >
    <div v-if="fleet" class="space-y-5">
      <WhiteboardBlocks
        :blocks="fleet.blocks"
        :outcomes="fleet.lensOutcomes"
        :uptime="fleet.uptime"
        :series="fleet.series"
        :fallback-metrics="fleet.fallbackMetrics"
      />
    </div>
  </SurfaceStatus>
</template>

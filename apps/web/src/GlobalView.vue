<script setup lang="ts">
import { globalSurfaceSchema } from "@enoki/core";

import SurfaceStatus from "./SurfaceStatus.vue";
import { useSurface } from "./use-surface.ts";
import WhiteboardBlocks from "./WhiteboardBlocks.vue";

const {
  data: fleet,
  failed,
  reload,
} = useSurface(
  () => "/api/global",
  (value) => globalSurfaceSchema.parse(value),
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
        :uptime="fleet.uptime"
        :series="fleet.series"
        :fallback-metrics="fleet.fallbackMetrics"
      />
    </div>
  </SurfaceStatus>
</template>

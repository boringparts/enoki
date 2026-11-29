<script setup lang="ts">
import { globalSurfaceSchema } from "@enoki/core";
import { RouterLink } from "vue-router";

import CaseBadge from "./CaseBadge.vue";
import { indicatorLabels } from "./node-indicator.ts";
import { useObservationTime } from "./observation-time.ts";
import SectionView from "./SectionView.vue";
import SurfaceStatus from "./SurfaceStatus.vue";
import { useSurface } from "./use-surface.ts";
import WhiteboardBlocks from "./WhiteboardBlocks.vue";

const { replayLink } = useObservationTime();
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
  <SectionView title="全局">
    <CaseBadge v-if="fleet?.openCaseCount" :count="fleet.openCaseCount" />
  </SectionView>
  <SurfaceStatus
    :failed="failed"
    :loading="fleet === undefined"
    @retry="reload"
  >
    <div v-if="fleet" class="mt-5 space-y-5">
      <ul
        v-if="fleet.nodes.length"
        class="divide-y divide-line rounded-xl border border-line bg-panel px-4"
      >
        <li v-for="node in fleet.nodes" :key="node.nodeId">
          <RouterLink
            :to="replayLink({ path: node.href })"
            class="flex justify-between gap-3 rounded-md py-3 text-sm outline-none hover:text-forest focus-visible:ring-2 focus-visible:ring-forest/50"
          >
            <span class="font-medium wrap-anywhere">{{ node.title }}</span>
            <span class="shrink-0 text-muted">{{
              indicatorLabels[node.nodeIndicator]
            }}</span>
          </RouterLink>
        </li>
      </ul>
      <WhiteboardBlocks
        :blocks="fleet.blocks"
        :uptime="fleet.uptime"
        :series="fleet.series"
        :fallback-metrics="fleet.fallbackMetrics"
      />
    </div>
  </SurfaceStatus>
</template>

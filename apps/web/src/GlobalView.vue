<script setup lang="ts">
import { fleetSurfaceSchema } from "@enoki/core";
import { RouterLink } from "vue-router";

import CheckUptime from "./CheckUptime.vue";
import { indicatorLabels } from "./node-indicator.ts";
import { useObservationTime } from "./observation-time.ts";
import SectionView from "./SectionView.vue";
import SurfaceStatus from "./SurfaceStatus.vue";
import { useSurface } from "./use-surface.ts";

const { replayLink } = useObservationTime();
const {
  data: fleet,
  failed,
  reload,
} = useSurface(
  () => "/api/global",
  (value) => fleetSurfaceSchema.parse(value),
);
</script>

<template>
  <SectionView title="全局" />
  <SurfaceStatus
    :failed="failed"
    :loading="fleet === undefined"
    @retry="reload"
  >
    <CheckUptime v-if="fleet?.uptime?.length" :checks="fleet.uptime" />
    <p v-if="fleet?.nodes.length === 0" class="py-8 text-sm text-muted">
      暂无节点。
    </p>
    <ul
      v-else
      class="mt-6 divide-y divide-line rounded-xl border border-line bg-panel px-4"
    >
      <li v-for="node in fleet?.nodes" :key="node.nodeId">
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
  </SurfaceStatus>
</template>

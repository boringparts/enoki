<script setup lang="ts">
import { topologySurfaceSchema } from "@enoki/core";

import SectionView from "./SectionView.vue";
import SurfaceStatus from "./SurfaceStatus.vue";
import TopologyCanvas from "./TopologyCanvas.vue";
import { useSurface } from "./use-surface.ts";

const {
  data: topology,
  failed,
  reload,
} = useSurface(
  () => "/api/topology",
  (value) => topologySurfaceSchema.parse(value),
);
</script>

<template>
  <SectionView title="拓扑" />
  <SurfaceStatus
    :failed="failed"
    :loading="topology === undefined"
    @retry="reload"
  >
    <TopologyCanvas v-if="topology?.nodes.length" :topology="topology" />
    <p v-else class="py-8 text-sm text-muted">暂无节点。</p>
  </SurfaceStatus>
</template>

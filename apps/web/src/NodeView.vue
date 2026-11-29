<script setup lang="ts">
import { nodeSurfaceSchema } from "@enoki/core";
import { RouterLink } from "vue-router";

import NodeOverview from "./NodeOverview.vue";
import { useObservationTime } from "./observation-time.ts";
import SurfaceStatus from "./SurfaceStatus.vue";
import { useSurface } from "./use-surface.ts";

const props = defineProps<{ nodeId: string }>();
const { replayLink } = useObservationTime();
const {
  data: node,
  failed,
  reload,
} = useSurface(
  () => `/api/nodes/${encodeURIComponent(props.nodeId)}`,
  (value) => nodeSurfaceSchema.parse(value),
);
</script>

<template>
  <RouterLink
    :to="replayLink({ path: '/nodes' })"
    class="text-sm font-medium text-forest hover:underline"
    >返回节点</RouterLink
  >
  <SurfaceStatus :failed="failed" :loading="node === undefined" @retry="reload">
    <NodeOverview v-if="node" :node="node" class="mt-4 max-w-5xl" />
  </SurfaceStatus>
</template>

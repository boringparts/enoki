<script setup lang="ts">
import { ArrowLeft } from "@lucide/vue";
import { RouterLink } from "vue-router";

import { readNode } from "./api.ts";
import NodeOverview from "./NodeOverview.vue";
import { useObservationTime } from "./observation-time.ts";
import SurfaceStatus from "./SurfaceStatus.vue";
import { useScreenQuery } from "./use-surface.ts";

const props = defineProps<{ nodeId: string }>();
const { replayLink } = useObservationTime();
const {
  data: node,
  loading,
  failed,
  lastSuccessAt,
  reload,
} = useScreenQuery(() => props.nodeId, readNode, { syncLiveClock: true });
</script>

<template>
  <RouterLink
    :to="replayLink({ path: '/nodes' })"
    aria-label="返回节点"
    title="返回节点"
    class="icon-button"
  >
    <ArrowLeft :size="18" />
  </RouterLink>
  <SurfaceStatus
    :failed="failed"
    :loading="loading || node === undefined"
    :last-success-at="lastSuccessAt"
    @retry="reload"
  >
    <NodeOverview v-if="node" :node="node" class="mt-4" />
  </SurfaceStatus>
</template>

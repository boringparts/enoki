<script setup lang="ts">
import { ArrowLeft } from "@lucide/vue";
import { RouterLink } from "vue-router";

import { readNode } from "./api.ts";
import NodeOverview from "./NodeOverview.vue";
import { useObservationTime } from "./observation-time.ts";
import AsyncRegion from "./ui/AsyncRegion.vue";
import NodeSkeleton from "./ui/skeletons/NodeSkeleton.vue";
import { useScreenQuery } from "./use-surface.ts";

const props = defineProps<{ nodeId: string }>();
const { replayLink } = useObservationTime();
const nodeQuery = useScreenQuery(() => props.nodeId, readNode, {
  syncLiveClock: true,
  sourceKey: "screen:node",
});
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
  <AsyncRegion :state="nodeQuery" class="mt-4">
    <template #skeleton>
      <NodeSkeleton />
    </template>
    <NodeOverview v-if="nodeQuery.data.value" :node="nodeQuery.data.value" />
  </AsyncRegion>
</template>

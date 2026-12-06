<script setup lang="ts">
import { ArrowLeft } from "@lucide/vue";
import { RouterLink } from "vue-router";

import { readNode } from "../state/api.ts";
import { useObservationTime } from "../state/observation-time.ts";
import { useScreenQuery } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import IconTooltip from "../ui/IconTooltip.vue";
import NodeSkeleton from "../ui/skeletons/NodeSkeleton.vue";
import NodeOverview from "./NodeOverview.vue";

const props = defineProps<{ nodeId: string }>();
const { replayLink } = useObservationTime();
const nodeQuery = useScreenQuery(() => props.nodeId, readNode, {
  syncLiveClock: true,
  sourceKey: "screen:node",
});
</script>

<template>
  <IconTooltip label="返回节点">
    <RouterLink
      :to="replayLink({ path: '/nodes' })"
      aria-label="返回节点"
      class="icon-button"
    >
      <ArrowLeft :size="18" />
    </RouterLink>
  </IconTooltip>
  <AsyncRegion :state="nodeQuery" class="mt-4">
    <template #skeleton>
      <NodeSkeleton />
    </template>
    <NodeOverview v-if="nodeQuery.data.value" :node="nodeQuery.data.value" />
  </AsyncRegion>
</template>

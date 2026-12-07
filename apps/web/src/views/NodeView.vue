<script setup lang="ts">
import { ArrowLeft } from "@lucide/vue";
import { RouterLink } from "vue-router";

import { readNode, readProbeResults } from "../state/api.ts";
import { useObservationTime } from "../state/observation-time.ts";
import { useScreenGroup } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import NodeSkeleton from "../ui/skeletons/NodeSkeleton.vue";
import NodeOverview from "./NodeOverview.vue";

const props = defineProps<{ nodeId: string }>();
const { replayLink } = useObservationTime();
const screen = useScreenGroup({
  syncLiveClock: true,
  sourceKey: "screen:node",
});
const nodeQuery = screen.query(() => props.nodeId, readNode);
const probesQuery = screen.query(
  () => props.nodeId,
  (nodeId, at, signal) =>
    readProbeResults(
      { node: nodeId, include: ["recent", "availability"] },
      at,
      signal,
    ),
);
</script>

<template>
  <div>
    <RouterLink
      :to="replayLink({ path: '/nodes' })"
      class="inline-flex items-center gap-1.5 text-sm font-medium text-muted hover:text-action focus-visible:outline-2 focus-visible:outline-action"
    >
      <ArrowLeft :size="16" />
      <span>节点</span>
    </RouterLink>

    <AsyncRegion :state="screen" class="mt-4">
      <template #skeleton>
        <NodeSkeleton />
      </template>
      <NodeOverview
        v-if="nodeQuery.data.value && probesQuery.data.value"
        :node="nodeQuery.data.value"
        :probes="probesQuery.data.value.items"
      />
    </AsyncRegion>
  </div>
</template>

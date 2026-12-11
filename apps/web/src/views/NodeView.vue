<script setup lang="ts">
import { readNode, readProbeResults } from "../state/api.ts";
import { useScreenGroup } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import NodeSkeleton from "../ui/skeletons/NodeSkeleton.vue";
import NodeOverview from "./NodeOverview.vue";

const props = defineProps<{ nodeId: string }>();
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
  <AsyncRegion :state="screen">
    <template #skeleton>
      <NodeSkeleton />
    </template>
    <NodeOverview
      v-if="nodeQuery.data.value && probesQuery.data.value"
      :node="nodeQuery.data.value"
      :probes="probesQuery.data.value.items"
    />
  </AsyncRegion>
</template>

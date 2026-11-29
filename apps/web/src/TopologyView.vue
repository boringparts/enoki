<script setup lang="ts">
import {
  nodeSurfaceSchema,
  topologySurfaceSchema,
  type NodeSurface,
} from "@enoki/core";
import { DialogClose, DialogContent, DialogRoot, DialogTitle } from "reka-ui";
import { ref } from "vue";
import { RouterLink } from "vue-router";

import NodeOverview from "./NodeOverview.vue";
import { useObservationTime } from "./observation-time.ts";
import SectionView from "./SectionView.vue";
import SurfaceStatus from "./SurfaceStatus.vue";
import TopologyCanvas from "./TopologyCanvas.vue";
import { useSurface } from "./use-surface.ts";

const { replayLink } = useObservationTime();
const selection = ref<NodeSurface>();
const {
  data: topology,
  failed,
  reload,
} = useSurface(
  () => "/api/topology",
  (value) => topologySurfaceSchema.parse(value),
);
const {
  data: node,
  failed: nodeFailed,
  reload: reloadNode,
} = useSurface(
  () =>
    selection.value === undefined
      ? undefined
      : `/api/nodes/${encodeURIComponent(selection.value.nodeId)}`,
  (value) => nodeSurfaceSchema.parse(value),
);
</script>

<template>
  <SectionView title="拓扑" />
  <SurfaceStatus
    :failed="failed"
    :loading="topology === undefined"
    @retry="reload"
  >
    <DialogRoot
      :open="selection !== undefined"
      :modal="false"
      @update:open="
        (open) => {
          if (!open) selection = undefined;
        }
      "
    >
      <div
        class="mt-6 grid items-start gap-4"
        :class="
          selection ? 'lg:grid-cols-[minmax(0,1fr)_minmax(0,1.16fr)]' : ''
        "
      >
        <TopologyCanvas
          v-if="topology?.nodes.length"
          :topology="topology"
          :selected="selection?.nodeId"
          @select="selection = $event"
        />
        <p v-else class="py-8 text-sm text-muted">暂无节点。</p>
        <DialogContent
          v-if="selection"
          :aria-describedby="undefined"
          class="fixed inset-0 z-10 overflow-y-auto border-line bg-paper p-4 shadow-xl shadow-forest/10 outline-none motion-safe:animate-drawer-in sm:p-5 lg:sticky lg:inset-auto lg:top-18 lg:max-h-[calc(100dvh-5.5rem)] lg:min-w-0 lg:rounded-xl lg:border lg:bg-panel"
          @interact-outside.prevent
        >
          <DialogTitle as="span" class="sr-only">{{
            selection.title
          }}</DialogTitle>
          <div class="mb-4 flex items-center justify-end gap-3">
            <RouterLink
              :to="replayLink({ path: selection.href })"
              class="rounded-md px-2 py-1 text-sm font-medium text-forest outline-none hover:underline focus-visible:ring-2 focus-visible:ring-forest/50"
              >打开完整白板</RouterLink
            >
            <DialogClose
              class="rounded-md border border-line px-2.5 py-1 text-sm text-muted outline-none hover:text-forest focus-visible:ring-2 focus-visible:ring-forest/50"
              >关闭</DialogClose
            >
          </div>
          <SurfaceStatus
            :failed="nodeFailed"
            :loading="node === undefined"
            @retry="reloadNode"
          >
            <NodeOverview v-if="node" :node="node" />
          </SurfaceStatus>
        </DialogContent>
      </div>
    </DialogRoot>
  </SurfaceStatus>
</template>

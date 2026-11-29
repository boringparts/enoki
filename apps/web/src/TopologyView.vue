<script setup lang="ts">
import {
  nodeSurfaceSchema,
  topologySurfaceSchema,
  type NodeSurface,
} from "@enoki/core";
import { Maximize2, X } from "@lucide/vue";
import { DialogClose, DialogContent, DialogRoot, DialogTitle } from "reka-ui";
import { shallowRef } from "vue";
import { RouterLink } from "vue-router";

import NodeOverview from "./NodeOverview.vue";
import { useObservationTime } from "./observation-time.ts";
import SurfaceStatus from "./SurfaceStatus.vue";
import TopologyCanvas from "./TopologyCanvas.vue";
import { useSurface } from "./use-surface.ts";

const { replayLink } = useObservationTime();
const selection = shallowRef<NodeSurface>();
// The open drawer can switch nodes, so restore focus to the latest trigger.
let selectionTrigger: HTMLAnchorElement | undefined;

function selectNode(node: NodeSurface, trigger: HTMLAnchorElement): void {
  selection.value = node;
  selectionTrigger = trigger;
}

function restoreSelectionFocus(): void {
  selectionTrigger?.focus();
}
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
  <div class="px-4 sm:px-8">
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
        <TopologyCanvas
          v-if="topology?.nodes.length"
          :topology="topology"
          :selected="selection?.nodeId"
          @select="selectNode"
        />
        <p v-else class="py-8 text-sm text-muted">暂无节点。</p>
        <!-- Leave the upper canvas available for touch selection. -->
        <DialogContent
          v-if="selection"
          :aria-describedby="undefined"
          class="absolute top-1/2 right-3 bottom-3 z-2 flex w-[min(22rem,calc(100%-3.5rem))] flex-col overflow-hidden rounded-xl border border-line bg-panel shadow-xl shadow-ink/15 outline-none motion-safe:animate-drawer-in sm:top-3 sm:w-[min(33rem,48%)]"
          @interact-outside.prevent
          @close-auto-focus.prevent="restoreSelectionFocus"
        >
          <DialogTitle as="span" class="sr-only">{{
            selection.title
          }}</DialogTitle>
          <div class="flex shrink-0 items-center justify-end gap-2 px-3 pt-3">
            <RouterLink
              :to="replayLink({ path: selection.href })"
              aria-label="打开完整白板"
              title="打开完整白板"
              class="icon-button"
            >
              <Maximize2 :size="18" />
            </RouterLink>
            <DialogClose aria-label="关闭" title="关闭" class="icon-button">
              <X :size="18" />
            </DialogClose>
          </div>
          <div
            :key="selection.nodeId"
            class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-2 pb-4 sm:px-5 sm:pb-5"
          >
            <SurfaceStatus
              :failed="nodeFailed"
              :loading="node === undefined"
              @retry="reloadNode"
            >
              <NodeOverview v-if="node" :node="node" />
            </SurfaceStatus>
          </div>
        </DialogContent>
      </DialogRoot>
    </SurfaceStatus>
  </div>
</template>

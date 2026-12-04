<script setup lang="ts">
import type {
  NodeSurface,
  TopologyNodeWithStatus,
  ViewBlock,
} from "@enoki/core";
import { Maximize2, X } from "@lucide/vue";
import { DialogClose, DialogContent, DialogRoot, DialogTitle } from "reka-ui";
import {
  computed,
  onUnmounted,
  ref,
  shallowRef,
  useTemplateRef,
  watch,
} from "vue";
import { RouterLink } from "vue-router";

import { readLensResults, readNode, readTopology } from "./api.ts";
import { groupNodeCompactCards } from "./node-compact-cards.ts";
import NodeOverview from "./NodeOverview.vue";
import {
  displayObservationTime,
  useObservationTime,
} from "./observation-time.ts";
import SurfaceStatus from "./SurfaceStatus.vue";
import TopologyCanvas from "./TopologyCanvas.vue";
import { useScreenGroup } from "./use-surface.ts";

const { replayLink } = useObservationTime();
const root = useTemplateRef<HTMLDivElement>("root");
const selectedNodeId = ref<string>();
const fallbackSelection = shallowRef<TopologyNodeWithStatus | NodeSurface>();
// The open drawer can switch nodes, so restore focus to the latest trigger.
let selectionTrigger: HTMLAnchorElement | undefined;

const screen = useScreenGroup({ syncLiveClock: true });
const {
  data: topology,
  loading: topologyLoading,
  failed: topologyFailed,
} = screen.query(
  () => true,
  (_sel, at, signal) => readTopology(at, signal),
);
const {
  data: lensResults,
  loading: lensesLoading,
  failed: lensesFailed,
} = screen.query(
  () => true,
  (_sel, at, signal) =>
    readLensResults({ scope: "node", kinds: ["meter", "stat"], at }, signal),
);
const {
  data: node,
  loading: nodeLoading,
  failed: nodeFailed,
  reload: reloadNode,
} = screen.query(
  () => selectedNodeId.value,
  (nodeId, at, signal) => readNode(nodeId, at, signal),
  { role: "detail" },
);

const compactBlocksByNode = computed(() => {
  const blocks = new Map<string, ViewBlock[]>();
  for (const [nodeId, group] of groupNodeCompactCards(
    lensResults.value?.items,
  )) {
    blocks.set(nodeId, group.blocks);
  }
  return blocks;
});

const selection = computed(() => {
  if (selectedNodeId.value === undefined) return undefined;
  return (
    topology.value?.nodes.find(
      ({ nodeId }) => nodeId === selectedNodeId.value,
    ) ??
    node.value ??
    fallbackSelection.value
  );
});

function selectNode(
  selectedNode: TopologyNodeWithStatus | NodeSurface,
  trigger: HTMLAnchorElement,
): void {
  selectedNodeId.value = selectedNode.nodeId;
  fallbackSelection.value = selectedNode;
  selectionTrigger = trigger;
}

function restoreSelectionFocus(): void {
  selectionTrigger?.focus();
}

const exposedInset = ref({ right: 0, bottom: 0 });
let layoutObserver: ResizeObserver | undefined;

function updateExposedInset(): void {
  const host = root.value;
  if (host === null || selection.value === undefined) {
    exposedInset.value = { right: 0, bottom: 0 };
    return;
  }
  const canvas = host.querySelector<HTMLElement>("[data-topology-canvas]");
  const dialog = host.querySelector<HTMLElement>('[role="dialog"]');
  if (canvas === null || dialog === null) {
    exposedInset.value = { right: 0, bottom: 0 };
    return;
  }
  const canvasWidth = canvas.clientWidth;
  const canvasHeight = canvas.clientHeight;
  if (canvasWidth === 0 || canvasHeight === 0) {
    exposedInset.value = { right: 0, bottom: 0 };
    return;
  }
  // Use layout offsets instead of transformed bounding rects so drawer slide-in
  // animation does not shift the resting exposed canvas calculation.
  if (dialog.offsetTop < canvasHeight * 0.25) {
    exposedInset.value = {
      right: Math.max(0, canvasWidth - dialog.offsetLeft),
      bottom: 0,
    };
  } else {
    exposedInset.value = {
      right: 0,
      bottom: Math.max(0, canvasHeight - dialog.offsetTop),
    };
  }
}

watch(
  [() => selection.value?.nodeId, () => topology.value?.nodes.length],
  () => {
    layoutObserver?.disconnect();
    layoutObserver = undefined;
    updateExposedInset();
    const host = root.value;
    if (host === null) return;
    const canvas = host.querySelector<HTMLElement>("[data-topology-canvas]");
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]');
    if (canvas === null && dialog === null) return;
    layoutObserver = new ResizeObserver(updateExposedInset);
    if (canvas !== null) layoutObserver.observe(canvas);
    if (dialog !== null) layoutObserver.observe(dialog);
  },
  { flush: "post", immediate: true },
);

onUnmounted(() => layoutObserver?.disconnect());
</script>

<template>
  <div ref="root" class="absolute inset-0 overflow-hidden px-4 sm:px-8">
    <SurfaceStatus
      :failed="(topologyFailed || lensesFailed) && topology === undefined"
      :loading="
        topologyLoading ||
        lensesLoading ||
        topology === undefined ||
        lensResults === undefined
      "
      @retry="screen.reload()"
    >
      <DialogRoot
        :open="selection !== undefined"
        :modal="false"
        @update:open="
          (open) => {
            if (!open) {
              selectedNodeId = undefined;
              fallbackSelection = undefined;
            }
          }
        "
      >
        <TopologyCanvas
          v-if="topology?.nodes.length"
          :topology="topology"
          :compact-blocks="compactBlocksByNode"
          :selected="selection?.nodeId"
          :exposed-inset="exposedInset"
          @select="selectNode"
        />
        <p v-else class="py-8 text-sm text-muted">暂无节点。</p>
        <div
          v-if="
            screen.failed.value &&
            topology !== undefined &&
            screen.lastSuccessAt.value !== undefined
          "
          role="status"
          class="pointer-events-auto absolute top-15 left-3 z-2 flex flex-wrap items-center gap-3 rounded-lg border border-line bg-panel/95 px-3 py-1.5 text-xs text-muted shadow-sm"
        >
          <span
            >刷新失败，当前显示上次成功更新于
            <time
              :datetime="new Date(screen.lastSuccessAt.value).toISOString()"
              class="tabular-nums"
              >{{ displayObservationTime(screen.lastSuccessAt.value) }}</time
            ></span
          >
          <button
            type="button"
            class="font-medium text-action underline underline-offset-4"
            @click="screen.reload()"
          >
            重试
          </button>
        </div>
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
              :failed="nodeFailed && node === undefined"
              :loading="nodeLoading || node === undefined"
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

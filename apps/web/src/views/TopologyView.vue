<script setup lang="ts">
import type {
  CheckLink,
  NodeSurface,
  TopologyNodeWithStatus,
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

import CheckInspector from "../checks/CheckInspector.vue";
import { readNode, readTopology } from "../state/api.ts";
import { useObservationTime } from "../state/observation-time.ts";
import { useScreenGroup } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import IconTooltip from "../ui/IconTooltip.vue";
import NodeSkeleton from "../ui/skeletons/NodeSkeleton.vue";
import NodeOverview from "./NodeOverview.vue";
import TopologyCanvas from "./TopologyCanvas.vue";

const { replayLink } = useObservationTime();
const root = useTemplateRef<HTMLDivElement>("root");
const selectedNodeId = ref<string>();
const fallbackSelection = shallowRef<TopologyNodeWithStatus | NodeSurface>();
// The open drawer can switch nodes, so restore focus to the latest trigger.
let selectionTrigger: HTMLAnchorElement | undefined;

const screen = useScreenGroup({
  syncLiveClock: true,
  sourceKey: "group:topology",
});
const { data: topology } = screen.query(
  () => true,
  (_sel, at, signal) => readTopology(at, signal),
);
const nodeQuery = screen.query(
  () => selectedNodeId.value,
  (nodeId, at, signal) => readNode(nodeId, at, signal),
  { role: "detail", sourceKey: "topology:node-drawer" },
);
const node = nodeQuery.data;
// Keep the clicked check's identity stable while deriving its outcome from the
// latest topology surface, so live refreshes and ?at= changes update the pill.
const inspectedCheck = shallowRef<Pick<CheckLink, "checkId" | "name">>();
const inspectedOutcome = computed(() => {
  const inspected = inspectedCheck.value;
  if (inspected === undefined) return undefined;
  return topology.value?.checkLinks.find(
    ({ checkId }) => checkId === inspected.checkId,
  );
});
const inspectorOpen = computed({
  get: () => inspectedCheck.value !== undefined,
  set: (open) => {
    if (!open) inspectedCheck.value = undefined;
  },
});

function inspectCheck(link: CheckLink): void {
  inspectedCheck.value = {
    checkId: link.checkId,
    name: link.name,
  };
}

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
        :topology="topology"
        :network-loading="screen.initialLoading.value"
        :network-error="
          screen.blockingError.value
            ? (screen.errorMessage.value ?? '暂时无法加载拓扑，请重试。')
            : undefined
        "
        :slow-time-switch="screen.slowTimeSwitch.value"
        :selected="selection?.nodeId"
        :exposed-inset="exposedInset"
        @select="selectNode"
        @inspect-check="inspectCheck"
        @retry-network="screen.reload()"
      />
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
          <IconTooltip label="打开完整节点详情">
            <RouterLink
              :to="replayLink({ path: selection.href })"
              aria-label="打开完整节点详情"
              class="icon-button"
            >
              <Maximize2 :size="18" />
            </RouterLink>
          </IconTooltip>
          <IconTooltip label="关闭">
            <DialogClose aria-label="关闭" class="icon-button">
              <X :size="18" />
            </DialogClose>
          </IconTooltip>
        </div>
        <div
          :key="selection.nodeId"
          class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-2 pb-4 sm:px-5 sm:pb-5"
        >
          <AsyncRegion :state="nodeQuery" size="panel">
            <template #skeleton>
              <NodeSkeleton compact />
            </template>
            <NodeOverview v-if="node" :node="node" />
          </AsyncRegion>
        </div>
      </DialogContent>
    </DialogRoot>
    <CheckInspector
      v-if="inspectedCheck"
      :key="inspectedCheck.checkId"
      v-model:open="inspectorOpen"
      :check-id="inspectedCheck.checkId"
      :name="inspectedCheck.name"
      :outcome="inspectedOutcome"
      hide-trigger
    />
  </div>
</template>

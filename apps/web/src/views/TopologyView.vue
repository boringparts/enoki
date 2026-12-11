<script setup lang="ts">
import type {
  NodeSurface,
  ProbeLink,
  TopologyNodeWithStatus,
} from "@enoki/core";
import { Maximize2, X } from "@lucide/vue";
import { DialogClose, DialogContent, DialogRoot, DialogTitle } from "reka-ui";
import {
  computed,
  nextTick,
  onUnmounted,
  ref,
  shallowRef,
  useTemplateRef,
  watch,
} from "vue";
import { RouterLink } from "vue-router";

import ProbeInspector from "../probes/ProbeInspector.vue";
import { readNode, readProbeResults, readTopology } from "../state/api.ts";
import { useObservationTime } from "../state/observation-time.ts";
import { useScreenGroup } from "../state/use-surface.ts";
import AsyncRegion from "../ui/AsyncRegion.vue";
import IconTooltip from "../ui/IconTooltip.vue";
import NodeSkeleton from "../ui/skeletons/NodeSkeleton.vue";
import NodeOverview from "./NodeOverview.vue";
import type {
  TopologyRenderNode,
  TopologyRenderSurface,
} from "./topology-layout.ts";
import TopologyCanvas from "./TopologyCanvas.vue";

const { at: replayAt, replayLink } = useObservationTime();
const root = useTemplateRef<HTMLDivElement>("root");
const drawerTitle = useTemplateRef<HTMLSpanElement>("drawerTitle");
const selectedNodeId = ref<string>();
const fallbackSelection = shallowRef<TopologyNodeWithStatus | NodeSurface>();
// The drawer can switch peers without moving the return point on the canvas.
let selectionTrigger: HTMLAnchorElement | undefined;
let neighborSelectionAt: number | undefined;

const drawnTopology = shallowRef<TopologyRenderSurface>();
const screen = useScreenGroup({
  syncLiveClock: true,
  sourceKey: "group:topology",
  refreshToastAt: () => drawnTopology.value?.at,
});
const {
  data: topology,
  observationAt: topologyAt,
  refreshing: topologyRefreshing,
} = screen.query(
  () => true,
  (_sel, at, signal) => readTopology(at, signal),
);
const topologySelectionAt = ref<number>();
watch(topology, () => (topologySelectionAt.value = replayAt.value), {
  flush: "sync",
});
const nodeQuery = screen.query(
  () => selectedNodeId.value,
  async (nodeId, at, signal) => {
    const [surface, probes] = await Promise.all([
      readNode(nodeId, at, signal),
      readProbeResults(
        { node: nodeId, include: ["recent", "availability"] },
        at,
        signal,
      ),
    ]);
    return { surface, probes };
  },
  {
    role: "detail",
    sourceKey: "topology:node-drawer",
    independentAt: () =>
      replayAt.value === undefined &&
      !topologyRefreshing.value &&
      neighborSelectionAt === topologyAt.value
        ? neighborSelectionAt
        : undefined,
  },
);
const detail = nodeQuery.data;
const canSelectObservedNeighbor = computed(
  () =>
    drawnTopology.value === topology.value &&
    topologyAt.value !== undefined &&
    nodeQuery.observationAt.value === topologyAt.value &&
    (replayAt.value === undefined || replayAt.value === topologyAt.value) &&
    !topologyRefreshing.value &&
    !nodeQuery.refreshing.value,
);
const observedNeighbors = computed(() => {
  const graph = drawnTopology.value;
  const selected = selectedNodeId.value;
  if (graph === undefined || selected === undefined) return [];

  const nodes = new Map(graph.nodes.map((node) => [node.nodeId, node]));
  const neighbors = new Map<
    string,
    { node: TopologyRenderNode; incoming: boolean; outgoing: boolean }
  >();
  for (const link of graph.links) {
    if (link.kind !== "neighbor") continue;
    const incoming = link.targetId === selected;
    const outgoing = link.sourceId === selected;
    if (incoming === outgoing) continue;

    const peer = incoming ? link.sourceId : link.targetId;
    const node = nodes.get(peer);
    if (node === undefined) continue;
    const neighbor = neighbors.get(peer) ?? {
      node,
      incoming: false,
      outgoing: false,
    };
    neighbor.incoming ||= incoming;
    neighbor.outgoing ||= outgoing;
    neighbors.set(peer, neighbor);
  }
  return [...neighbors.values()].sort((a, b) =>
    a.node.title.localeCompare(b.node.title),
  );
});
const inspectedProbe = shallowRef<Pick<ProbeLink, "probeId" | "name">>();
const inspectorOpen = computed({
  get: () => inspectedProbe.value !== undefined,
  set: (open) => {
    if (!open) inspectedProbe.value = undefined;
  },
});

function inspectProbe(link: ProbeLink): void {
  inspectedProbe.value = {
    probeId: link.probeId,
    name: link.name,
  };
}

const selection = computed(() => {
  if (selectedNodeId.value === undefined) return undefined;
  return (
    topology.value?.nodes.find(
      ({ nodeId }) => nodeId === selectedNodeId.value,
    ) ??
    detail.value?.surface ??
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
  neighborSelectionAt = undefined;
}

function selectObservedNeighbor(node: TopologyRenderNode): void {
  if (!canSelectObservedNeighbor.value) return;
  neighborSelectionAt = topologyAt.value;
  selectedNodeId.value = node.nodeId;
  fallbackSelection.value = node;
  void nextTick(() => drawerTitle.value?.focus({ preventScroll: true }));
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
        :topology-selection-at="topologySelectionAt"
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
        @inspect-probe="inspectProbe"
        @drawn="drawnTopology = $event"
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
        <DialogTitle as-child>
          <span ref="drawerTitle" tabindex="-1" class="sr-only">{{
            selection.title
          }}</span>
        </DialogTitle>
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
          class="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-4 pt-2 pb-4 sm:px-5 sm:pb-5"
        >
          <AsyncRegion :state="nodeQuery" size="panel">
            <template #skeleton>
              <NodeSkeleton compact />
            </template>
            <NodeOverview
              v-if="detail"
              :node="detail.surface"
              :probes="detail.probes.items"
              :has-neighbor-observations="observedNeighbors.length > 0"
            >
              <template #neighbor-observations>
                <section v-if="observedNeighbors.length">
                  <h2 class="font-semibold">
                    邻居观测（{{ observedNeighbors.length }}）
                  </h2>
                  <div class="mt-2 rounded-lg border border-line bg-panel px-3">
                    <table class="w-full table-fixed text-left text-sm">
                      <thead class="text-xs text-muted">
                        <tr>
                          <th scope="col" class="py-2 pr-2 font-medium">
                            节点
                          </th>
                          <th scope="col" class="w-24 py-2 font-medium">
                            上报方
                          </th>
                        </tr>
                      </thead>
                      <tbody class="divide-y divide-line border-t border-line">
                        <tr
                          v-for="peer in observedNeighbors"
                          :key="peer.node.nodeId"
                        >
                          <td class="py-2 pr-2">
                            <button
                              type="button"
                              class="cursor-pointer text-left wrap-anywhere text-action hover:underline focus-visible:underline disabled:cursor-default disabled:text-muted disabled:no-underline"
                              :disabled="!canSelectObservedNeighbor"
                              @click="selectObservedNeighbor(peer.node)"
                            >
                              {{ peer.node.title }}
                            </button>
                          </td>
                          <td class="py-2 text-muted">
                            {{
                              peer.outgoing && peer.incoming
                                ? "双方上报"
                                : peer.outgoing
                                  ? "本节点上报"
                                  : "对端上报"
                            }}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </section>
              </template>
            </NodeOverview>
          </AsyncRegion>
        </div>
      </DialogContent>
    </DialogRoot>
    <ProbeInspector
      v-if="inspectedProbe"
      :key="inspectedProbe.probeId"
      v-model:open="inspectorOpen"
      :probe-id="inspectedProbe.probeId"
      :name="inspectedProbe.name"
      hide-trigger
    />
  </div>
</template>

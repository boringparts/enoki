<script setup lang="ts">
import type { ProbeLink } from "@enoki/core";
import { LocateFixed, ShieldCheck } from "@lucide/vue";
import { Toggle } from "reka-ui";
import {
  computed,
  onMounted,
  onUnmounted,
  ref,
  shallowRef,
  useTemplateRef,
  watch,
} from "vue";
import { RouterLink } from "vue-router";

import { formatProgrammaticReading } from "../blocks/unit-format.ts";
import {
  displayObservationTime,
  useObservationTime,
} from "../state/observation-time.ts";
import ContentState from "../ui/ContentState.vue";
import IconTooltip from "../ui/IconTooltip.vue";
import { dismissToast, upsertToast } from "../ui/toast.ts";
import { probeStateLabels } from "./node-indicator.ts";
import NodeIndicatorDot from "./NodeIndicatorDot.vue";
import {
  layoutTopology,
  type TopologyPath,
  type TopologyRenderNode,
  type TopologyRenderSurface,
} from "./topology-layout.ts";

const props = defineProps<{
  topology?: TopologyRenderSurface | undefined;
  topologySelectionAt?: number | undefined;
  networkLoading?: boolean;
  networkError?: string | undefined;
  slowTimeSwitch?: boolean;
  selected: string | undefined;
  exposedInset?: { right: number; bottom: number } | undefined;
}>();
const emit = defineEmits<{
  select: [node: TopologyRenderNode, trigger: HTMLAnchorElement];
  inspectProbe: [probe: ProbeLink];
  drawn: [surface: TopologyRenderSurface | undefined];
  retryNetwork: [];
}>();

const { at: selectedAt, replayLink } = useObservationTime();
const drawnSelection = ref<number>();
const isCurrentSelection = computed(
  () => drawnSelection.value === selectedAt.value,
);

function openNode(event: MouseEvent, node: TopologyRenderNode): void {
  if (
    !(event.currentTarget instanceof HTMLAnchorElement) ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  event.preventDefault();
  if (isCurrentSelection.value) emit("select", node, event.currentTarget);
}
const viewport = useTemplateRef<SVGSVGElement>("viewport");
const layout = shallowRef<Awaited<ReturnType<typeof layoutTopology>>>();
const layoutError = ref(false);
const layoutAttempt = ref(0);
const layoutToastKey = "topology:layout";
const layoutFailureMessage = "拓扑布局生成失败，请重试。";
let drawnAt: number | undefined;

function retryLayout() {
  layoutAttempt.value += 1;
}

const size = ref<{ width: number; height: number }>();
const aspectRatio = computed(() =>
  size.value ? size.value.width / size.value.height : undefined,
);
const camera = ref({ x: 0, y: 0, scale: 1 });
let hasFitted = false;
let userAdjustedCamera = false;
const hoveredNode = ref<string>();
const hoveredLink = ref<TopologyPath>();
const pinnedLink = ref<TopologyPath>();
const linkHint = ref<{ label: string; x: number; y: number }>();
const activeLink = computed(() => hoveredLink.value ?? pinnedLink.value);
const showProbes = ref(true);
const probeVisibilityKey = "enoki.topology.show-probes";
try {
  showProbes.value = localStorage.getItem(probeVisibilityKey) !== "false";
} catch {
  // Start with probe links visible when storage is unavailable.
}
const paths = computed(() => layout.value?.paths ?? []);
const switchingProbeLayout = computed(() => {
  const drawing = layout.value;
  return (
    drawing !== undefined &&
    drawing.includeProbes !== showProbes.value &&
    !layoutError.value
  );
});
function clearLinkHint(): void {
  hoveredLink.value = undefined;
  linkHint.value = undefined;
}
watch(showProbes, (visible) => {
  try {
    localStorage.setItem(probeVisibilityKey, String(visible));
  } catch {
    // The current drawing can still use the selected visibility.
  }
  clearLinkHint();
  pinnedLink.value = undefined;
});
const drag = shallowRef<{
  id: number;
  x: number;
  y: number;
  originX: number;
  originY: number;
}>();
const viewBox = computed(() => {
  if (size.value === undefined) return;
  const { x, y, scale } = camera.value;
  return `${x} ${y} ${size.value.width / scale} ${size.value.height / scale}`;
});

function fit(): void {
  if (layout.value === undefined || size.value === undefined) return;
  const { width, height } = size.value;
  const content = layout.value;
  // Keep the fitted graph below the controls that overlay the SVG.
  const toolbarInset = 56;
  const gutter = 12;
  const scale = Math.min(
    1.25,
    Math.max(1, width - gutter * 2) / Math.max(1, content.width),
    Math.max(1, height - toolbarInset - gutter) / Math.max(1, content.height),
  );
  camera.value = {
    scale,
    x: (content.width - width / scale) / 2,
    y: (content.height - (height + toolbarInset - gutter) / scale) / 2,
  };
}

function resetCamera(): void {
  userAdjustedCamera = false;
  fit();
}

function clearDrawing(): void {
  layout.value = undefined;
  hasFitted = false;
  hoveredNode.value = undefined;
  pinnedLink.value = undefined;
  clearLinkHint();
}

const isEmptyTopology = computed(
  () => props.topology !== undefined && props.topology.nodes.length === 0,
);
const hasNetworkError = computed(
  () => props.networkError !== undefined && props.topology === undefined,
);
const waitingForLayout = computed(
  () =>
    (props.topology === undefined && Boolean(props.networkLoading)) ||
    (props.topology !== undefined &&
      props.topology.nodes.length > 0 &&
      !layout.value),
);
const showStatusOverlay = computed(
  () =>
    hasNetworkError.value ||
    layoutError.value ||
    isEmptyTopology.value ||
    waitingForLayout.value,
);

watch(
  [
    () => props.topology,
    aspectRatio,
    layoutAttempt,
    showProbes,
    () => props.topologySelectionAt,
  ],
  async (
    [surface, ratio, , includeProbes, requestedSelection],
    previous,
    cleanup,
  ) => {
    if (surface === undefined || surface.nodes.length === 0) {
      clearDrawing();
      dismissToast(layoutToastKey);
      emit("drawn", surface);
      layoutError.value = false;
      return;
    }
    if (ratio === undefined || requestedSelection !== selectedAt.value) return;
    const controller = new AbortController();
    cleanup(() => controller.abort());
    const ratioChanged = previous?.[1] !== undefined && ratio !== previous[1];
    // Clear stale tiles across aspect-ratio changes so controls match the active viewport,
    // while keeping the existing drawing and camera across same-viewport data refreshes.
    if (ratioChanged) layout.value = undefined;
    const retained =
      layout.value?.includeProbes === includeProbes && isCurrentSelection.value;
    if (!retained) dismissToast(layoutToastKey);
    layoutError.value = false;
    try {
      const drawing = await layoutTopology(
        surface,
        ratio,
        includeProbes,
        controller.signal,
      );
      if (controller.signal.aborted || selectedAt.value !== requestedSelection)
        return;
      const previousDrawing = layout.value;
      const modeChanged =
        previousDrawing !== undefined &&
        previousDrawing.includeProbes !== includeProbes;
      const boundsChanged =
        previousDrawing !== undefined &&
        (previousDrawing.width !== drawing.width ||
          previousDrawing.height !== drawing.height);
      layout.value = drawing;
      drawnSelection.value = requestedSelection;
      drawnAt = surface.at;
      dismissToast(layoutToastKey);
      emit("drawn", surface);
      if (
        hoveredNode.value !== undefined &&
        !drawing.tiles.some((tile) => tile.node.nodeId === hoveredNode.value)
      ) {
        hoveredNode.value = undefined;
      }
      if (
        hoveredLink.value !== undefined &&
        !paths.value.some((path) => path.linkId === hoveredLink.value?.linkId)
      ) {
        clearLinkHint();
      }
      if (
        pinnedLink.value !== undefined &&
        !paths.value.some((path) => path.linkId === pinnedLink.value?.linkId)
      ) {
        pinnedLink.value = undefined;
      }
      if (
        !hasFitted ||
        ratioChanged ||
        modeChanged ||
        (!userAdjustedCamera && boundsChanged)
      ) {
        userAdjustedCamera = false;
        fit();
        hasFitted = true;
      }
    } catch (error) {
      if (controller.signal.aborted || selectedAt.value !== requestedSelection)
        return;
      console.error("Topology layout failed", error);
      if (retained) {
        upsertToast({
          sourceKey: layoutToastKey,
          kind: "persistent",
          title: "拓扑刷新失败",
          message: layoutFailureMessage,
          settledAt: drawnAt,
          onRetry: retryLayout,
        });
      } else {
        clearDrawing();
        emit("drawn", undefined);
        layoutError.value = true;
      }
    }
  },
  { immediate: true },
);

const resize = new ResizeObserver(([entry]) => {
  if (entry === undefined) return;
  const { width, height } = entry.contentRect;
  if (width === 0 || height === 0) return;
  size.value = { width, height };
  if (hasFitted && !userAdjustedCamera) fit();
});
onMounted(() => {
  if (viewport.value !== null) resize.observe(viewport.value);
});
onUnmounted(() => {
  resize.disconnect();
  dismissToast(layoutToastKey);
});

function zoom(event: WheelEvent): void {
  const rect = viewport.value?.getBoundingClientRect();
  if (layout.value === undefined || rect === undefined) return;
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  const current = camera.value;
  const delta =
    event.deltaY *
    (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1);
  const scale = Math.min(
    5,
    Math.max(0.04, current.scale * Math.exp(-delta * 0.0015)),
  );
  userAdjustedCamera = true;
  camera.value = {
    scale,
    x: current.x + x / current.scale - x / scale,
    y: current.y + y / current.scale - y / scale,
  };
}

function startPan(event: PointerEvent): void {
  if (
    event.button !== 0 ||
    (event.target instanceof Element &&
      event.target.closest("a,[data-topology-link]"))
  )
    return;
  drag.value = {
    id: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    originX: camera.value.x,
    originY: camera.value.y,
  };
  viewport.value?.setPointerCapture(event.pointerId);
}

function pan(event: PointerEvent): void {
  if (drag.value?.id !== event.pointerId) return;
  if (event.clientX !== drag.value.x || event.clientY !== drag.value.y) {
    userAdjustedCamera = true;
  }
  camera.value = {
    ...camera.value,
    x: drag.value.originX - (event.clientX - drag.value.x) / camera.value.scale,
    y: drag.value.originY - (event.clientY - drag.value.y) / camera.value.scale,
  };
}

function endPan(event: PointerEvent): void {
  if (drag.value?.id === event.pointerId) drag.value = undefined;
}

function enterLink(event: PointerEvent, link: TopologyPath): void {
  hoveredLink.value = link;
  if (event.pointerType === "touch") return;
  const host =
    event.currentTarget instanceof Element
      ? event.currentTarget.closest("[data-topology-canvas]")
      : null;
  const bounds = host?.getBoundingClientRect();
  linkHint.value = {
    label: linkTooltip(link),
    x: event.clientX - (bounds?.left ?? 0),
    y: event.clientY - (bounds?.top ?? 0),
  };
}

function activateLink(link: TopologyPath): void {
  if (!isCurrentSelection.value) return;
  if ("probeId" in link) {
    clearLinkHint();
    emit("inspectProbe", link);
    return;
  }
  pinnedLink.value =
    pinnedLink.value?.linkId === link.linkId ? undefined : link;
}

function linkOpacity(link: TopologyPath): number {
  if (hoveredNode.value !== undefined)
    return link.sourceId === hoveredNode.value ||
      link.targetId === hoveredNode.value
      ? 1
      : 0.2;
  if (activeLink.value !== undefined)
    return link.linkId === activeLink.value.linkId ? 1 : 0.2;
  return 0.8;
}

function tileOpacity(nodeId: string): number {
  if (hoveredNode.value !== undefined) {
    const nearby = paths.value.some(
      ({ sourceId, targetId }) =>
        (sourceId === nodeId && targetId === hoveredNode.value) ||
        (targetId === nodeId && sourceId === hoveredNode.value),
    );
    return hoveredNode.value === nodeId || nearby ? 1 : 0.32;
  }
  if (activeLink.value !== undefined)
    return activeLink.value.sourceId === nodeId ||
      activeLink.value.targetId === nodeId
      ? 1
      : 0.32;
  return 1;
}

function linkTooltip(link: TopologyPath): string {
  if (!("probeId" in link)) {
    return `默认网关（${link.sourceTitle} → ${link.targetTitle}）`;
  }
  if (link.status === "evaluated") {
    const reading =
      "reading" in link.verdict
        ? formatProgrammaticReading(link.verdict.reading, props.topology?.at)
        : undefined;
    return [
      link.name,
      probeStateLabels[link.verdict.state],
      ...(reading ? [reading.text] : []),
    ].join("，");
  }
  if (link.status === "insufficient") {
    return `${link.name}，数据不足（保留起点 ${displayObservationTime(link.coverage.retainedFrom)}）`;
  }
  return `${link.name}，${probeStateLabels.failed}（${link.error}）`;
}

function linkStrokeClass(link: TopologyPath): string {
  if ("probeId" in link && link.status === "evaluated") {
    if (link.verdict.state === "down") return "stroke-rose-700";
  }
  if ("probeId" in link && link.status === "failed") {
    return "stroke-violet-700";
  }
  if (
    activeLink.value?.linkId === link.linkId ||
    (hoveredNode.value !== undefined && linkOpacity(link) === 1)
  ) {
    return "stroke-action stroke-2";
  }
  return "stroke-muted/75";
}
</script>

<template>
  <div data-topology-canvas class="absolute inset-0 overflow-hidden bg-panel">
    <div v-if="layout" class="absolute top-3 left-3 z-1 flex gap-2">
      <IconTooltip label="适应画布">
        <button
          type="button"
          aria-label="适应画布"
          class="icon-button bg-panel shadow-sm"
          @click="resetCamera"
        >
          <LocateFixed :size="18" />
        </button>
      </IconTooltip>
      <IconTooltip v-if="layout.hasProbes" label="显示探针连线">
        <Toggle
          v-model="showProbes"
          aria-label="显示探针连线"
          class="icon-button shadow-sm"
          :class="
            showProbes ? 'border-action bg-action/10 text-action' : 'bg-panel'
          "
        >
          <ShieldCheck :size="18" />
        </Toggle>
      </IconTooltip>
    </div>
    <div
      v-else-if="waitingForLayout && !hasNetworkError && !layoutError"
      aria-hidden="true"
      class="absolute top-3 left-3 z-1 size-10 animate-pulse rounded-lg border border-line bg-paper"
    />
    <div
      v-if="showStatusOverlay"
      data-topology-status-overlay
      class="pointer-events-none absolute top-0 left-0 z-1 flex items-center justify-center"
      :style="{
        right: `${exposedInset?.right ?? 0}px`,
        bottom: `${exposedInset?.bottom ?? 0}px`,
      }"
    >
      <ContentState
        v-if="hasNetworkError || layoutError"
        kind="error"
        :title="hasNetworkError ? '暂时无法加载拓扑' : '暂时无法绘制拓扑'"
        :message="hasNetworkError ? props.networkError : layoutFailureMessage"
        :retry="hasNetworkError ? () => emit('retryNetwork') : retryLayout"
      />
      <ContentState
        v-else-if="isEmptyTopology"
        kind="empty"
        title="暂无节点。"
      />
      <div
        v-else
        role="status"
        aria-busy="true"
        class="inline-flex items-center gap-2.5 rounded-xl border border-line bg-panel/95 px-5 py-3 text-sm text-muted shadow-sm"
      >
        <span
          aria-hidden="true"
          class="size-2 animate-pulse rounded-full bg-action"
        />
        <span>正在准备拓扑…</span>
      </div>
    </div>
    <svg
      ref="viewport"
      role="group"
      aria-label="网络拓扑"
      class="block size-full touch-none select-none transition-opacity duration-150"
      :class="[
        drag ? 'cursor-grabbing' : 'cursor-grab',
        (props.slowTimeSwitch || switchingProbeLayout) && layout
          ? 'pointer-events-none opacity-60'
          : '',
      ]"
      :aria-busy="
        (props.slowTimeSwitch || switchingProbeLayout) && layout
          ? 'true'
          : undefined
      "
      :viewBox="viewBox"
      @wheel.prevent="zoom"
      @pointerdown="startPan"
      @pointermove="pan"
      @pointerup="endPan"
      @pointercancel="endPan"
      @lostpointercapture="endPan"
    >
      <g
        v-for="frame in layout?.frames"
        :key="frame.id"
        role="group"
        :aria-label="
          frame.kind === 'host' ? `${frame.title} 宿生框` : frame.title
        "
        class="pointer-events-none"
      >
        <rect
          :x="frame.x"
          :y="frame.y"
          :width="frame.width"
          :height="frame.height"
          rx="13"
          class="stroke-line"
          :class="
            frame.kind === 'lan'
              ? 'fill-paper'
              : 'fill-panel [stroke-dasharray:4_4]'
          "
          vector-effect="non-scaling-stroke"
        />
        <text
          :x="frame.x + 14"
          :y="frame.y + 22"
          class="fill-muted text-xs font-medium"
        >
          {{ frame.title }}
        </text>
      </g>
      <g
        v-for="link in paths"
        :key="link.linkId"
        role="img"
        :aria-label="link.label"
        :opacity="linkOpacity(link)"
        :data-topology-link="link.linkId"
        @pointerenter="enterLink($event, link)"
        @pointerleave="clearLinkHint()"
        @click="activateLink(link)"
      >
        <path
          :d="link.d"
          vector-effect="non-scaling-stroke"
          class="pointer-events-none fill-none stroke-1"
          :class="[
            'probeId' in link ? '[stroke-dasharray:5_4]' : '',
            linkStrokeClass(link),
          ]"
        />
        <path
          :d="link.d"
          vector-effect="non-scaling-stroke"
          class="pointer-events-stroke fill-none stroke-transparent stroke-14"
        />
      </g>
      <g v-if="layout?.includeProbes && layout.hasProbes" aria-hidden="true">
        <!-- Keep each centerline reachable where expanded hit areas overlap. -->
        <path
          v-for="link in paths"
          :key="link.linkId"
          :d="link.d"
          vector-effect="non-scaling-stroke"
          class="pointer-events-stroke fill-none stroke-transparent stroke-2"
          :data-topology-link="link.linkId"
          @pointerenter="enterLink($event, link)"
          @pointerleave="clearLinkHint()"
          @click="activateLink(link)"
        />
      </g>
      <foreignObject
        v-for="tile in layout?.tiles"
        :key="tile.id"
        :x="tile.x"
        :y="tile.y"
        :width="tile.width"
        :height="tile.height"
        :opacity="tileOpacity(tile.node.nodeId)"
      >
        <RouterLink
          v-slot="{ href }"
          :to="replayLink({ path: tile.node.href })"
          custom
        >
          <a
            :href="isCurrentSelection ? href : undefined"
            :aria-label="tile.node.title"
            :aria-expanded="selected === tile.node.nodeId"
            class="flex h-full w-full items-center gap-2 rounded-lg border bg-panel px-3 text-ink outline-none hover:border-action focus-visible:border-action focus-visible:ring-2 focus-visible:ring-action/50 focus-visible:ring-inset"
            :class="
              selected === tile.node.nodeId ? 'border-action' : 'border-line'
            "
            @click="openNode($event, tile.node)"
            @pointerenter="hoveredNode = tile.node.nodeId"
            @pointerleave="hoveredNode = undefined"
            @focus="hoveredNode = tile.node.nodeId"
            @blur="hoveredNode = undefined"
          >
            <NodeIndicatorDot :indicator="tile.node.nodeIndicator" />
            <span
              class="min-w-0 truncate text-sm font-semibold"
              :title="tile.node.title"
            >
              {{ tile.node.title }}
            </span>
          </a>
        </RouterLink>
      </foreignObject>
    </svg>
    <IconTooltip v-if="linkHint" :label="linkHint.label" open>
      <span
        aria-hidden="true"
        class="pointer-events-none absolute z-1 size-px"
        :style="{ left: `${linkHint.x}px`, top: `${linkHint.y}px` }"
      />
    </IconTooltip>
  </div>
</template>

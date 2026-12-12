<script setup lang="ts">
import {
  highestAlertSeverity,
  type AlertSeverity,
  type NodeSurface,
  type ProbeResultCollectionItem,
} from "@enoki/core";
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from "reka-ui";
import { computed, ref, watch } from "vue";

import AlertList from "../alerts/AlertList.vue";
import SurfaceBlocks from "../blocks/SurfaceBlocks.vue";
import ProbeList from "../probes/ProbeList.vue";
import { formatLocalTimestamp } from "../state/local-time.ts";
import NodeCollectionPanel from "./NodeCollectionPanel.vue";
import NodeGuardrailPanel from "./NodeGuardrailPanel.vue";
import NodeNetworkPanel from "./NodeNetworkPanel.vue";

type NodeDetailTab = "overview" | "network" | "collection" | "guardrail";

const {
  node,
  probes = [],
  hasAdjacentNodes,
} = defineProps<{
  node: NodeSurface;
  probes?: readonly ProbeResultCollectionItem[] | undefined;
  /** True when the hosting topology drawer provides adjacent-node rows for this node. */
  hasAdjacentNodes?: boolean;
}>();

const showNetwork = computed(() =>
  Boolean(node.addresses.length || hasAdjacentNodes),
);
const showCollection = computed(() =>
  Boolean(
    node.disconnectionRecords?.length ||
    Object.keys(node.attributes).length ||
    node.metrics?.length,
  ),
);
const showGuardrail = computed(() =>
  Boolean(node.guardrail?.pointer.length || node.guardrail?.taboo.length),
);
const visibleTabs = computed(() => {
  const tabs: Array<{ value: NodeDetailTab; label: string }> = [
    { value: "overview", label: "概览" },
  ];
  if (showNetwork.value) tabs.push({ value: "network", label: "网络" });
  if (showCollection.value) tabs.push({ value: "collection", label: "采集" });
  if (showGuardrail.value) tabs.push({ value: "guardrail", label: "护栏" });
  return tabs;
});

const activeTab = ref<NodeDetailTab>("overview");
watch([() => node.nodeId, visibleTabs], ([nodeId, tabs], [prevId]) => {
  if (nodeId !== prevId || !tabs.some((tab) => tab.value === activeTab.value)) {
    activeTab.value = "overview";
  }
});
const onlineStates = {
  up: {
    label: "在线",
    tone: "border-emerald-200 bg-emerald-50 text-emerald-800",
    dot: "bg-emerald-700",
  },
  asleep: {
    label: "预期休眠",
    tone: "border-sky-200 bg-sky-50 text-sky-800",
    dot: "bg-sky-700",
  },
  unmanaged: {
    label: "无代理",
    tone: "border-line bg-paper text-muted",
    dot: "bg-slate-500",
  },
  offline: {
    label: "失联",
    tone: "border-line bg-paper text-muted",
    dot: "bg-slate-500",
  },
  retired: {
    label: "已退役",
    tone: "border-line bg-paper text-muted",
    dot: "bg-slate-500",
  },
};
const online = computed(
  () =>
    onlineStates[node.lifecycle === "retired" ? "retired" : node.onlineState],
);
const severityLabels: Record<AlertSeverity, string> = {
  critical: "严重",
  warning: "预警",
};
const severityClasses: Record<AlertSeverity, string> = {
  critical: "border-rose-200 bg-rose-50 text-rose-800",
  warning: "border-amber-200 bg-amber-50 text-amber-800",
};
const worstAlertSeverity = computed(
  () => node.highestAlertSeverity ?? highestAlertSeverity(node.activeAlerts),
);
</script>

<template>
  <article class="min-w-0 space-y-5">
    <header class="space-y-2 border-b border-line pb-5">
      <h1
        class="text-2xl font-semibold tracking-tight wrap-anywhere sm:text-3xl"
      >
        {{ node.title }}
      </h1>
      <p v-if="node.role" class="text-sm text-muted">{{ node.role }}</p>
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span
          role="group"
          :aria-label="
            node.lifecycle === 'retired' ? '节点生命周期' : '节点在线态'
          "
          class="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-semibold"
          :class="online.tone"
        >
          <span
            class="size-1.5 rounded-full"
            :class="online.dot"
            aria-hidden="true"
          />
          {{ online.label }}
        </span>
        <template v-if="node.lifecycle === 'retired'">
          <span v-if="node.retiredAt !== undefined" class="text-xs text-muted">
            退役于
            <time
              :datetime="new Date(node.retiredAt).toISOString()"
              class="tabular-nums"
              >{{ formatLocalTimestamp(node.retiredAt) }}</time
            >
          </span>
          <span v-if="node.snapshotAt !== undefined" class="text-xs text-muted">
            快照截至
            <time
              :datetime="new Date(node.snapshotAt).toISOString()"
              class="tabular-nums"
              >{{ formatLocalTimestamp(node.snapshotAt) }}</time
            >
          </span>
        </template>
        <span
          v-else-if="worstAlertSeverity !== undefined"
          class="rounded-full border px-2 py-0.5 text-xs font-semibold"
          :class="severityClasses[worstAlertSeverity]"
          >{{ severityLabels[worstAlertSeverity] }}</span
        >
      </div>
    </header>
    <TabsRoot :key="node.nodeId" v-model="activeTab">
      <TabsList
        v-if="visibleTabs.length > 1"
        aria-label="节点概览"
        class="mb-4 flex gap-4 border-b border-line text-sm"
      >
        <TabsTrigger
          v-for="tab in visibleTabs"
          :key="tab.value"
          :value="tab.value"
          class="border-b-2 border-transparent px-1.5 pb-2 text-muted outline-none hover:text-action focus-visible:ring-2 focus-visible:ring-action/50 data-[state=active]:border-action data-[state=active]:font-semibold data-[state=active]:text-action"
        >
          {{ tab.label }}
        </TabsTrigger>
      </TabsList>
      <TabsContent value="overview" class="space-y-5">
        <AlertList :alerts="node.activeAlerts" :observation-at="node.at" />
        <ProbeList :probes="probes" :observation-at="node.at" />
        <SurfaceBlocks
          :outcomes="node.lensOutcomes"
          :observation-at="node.at"
        />
      </TabsContent>
      <TabsContent v-if="showNetwork" value="network">
        <NodeNetworkPanel :addresses="node.addresses">
          <template #adjacent-nodes>
            <slot name="adjacent-nodes" />
          </template>
        </NodeNetworkPanel>
      </TabsContent>
      <TabsContent v-if="showCollection" value="collection">
        <NodeCollectionPanel :node="node" />
      </TabsContent>
      <TabsContent v-if="showGuardrail" value="guardrail">
        <NodeGuardrailPanel :guardrail="node.guardrail" />
      </TabsContent>
    </TabsRoot>
  </article>
</template>

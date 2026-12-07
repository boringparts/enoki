<script setup lang="ts">
import type { NodeSurface } from "@enoki/core";
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from "reka-ui";
import { computed, ref, watch } from "vue";

import SurfaceBlocks from "../blocks/SurfaceBlocks.vue";
import CheckList from "../checks/CheckList.vue";
import { displayObservationTime } from "../state/observation-time.ts";
import NodeKnowledge from "./NodeKnowledge.vue";

const { node } = defineProps<{ node: NodeSurface }>();
const checks = computed(() => node.checks);
const showKnowledge = computed(() =>
  Boolean(
    node.guardrail?.pointer.length ||
    node.guardrail?.taboo.length ||
    node.disconnectionRecords?.length ||
    Object.keys(node.attributes).length ||
    node.metrics?.length,
  ),
);
const activeTab = ref<"overview" | "knowledge">("overview");
watch([showKnowledge, () => node.nodeId], ([visible], [, previousNodeId]) => {
  if (!visible || node.nodeId !== previousNodeId) {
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
const indicatorBadges: Record<
  NodeSurface["nodeIndicator"],
  { label: string; tone: string }
> = {
  healthy: {
    label: "全部通过",
    tone: "border-emerald-200 bg-emerald-50 text-emerald-800",
  },
  warning: {
    label: "降级",
    tone: "border-amber-200 bg-amber-50 text-amber-800",
  },
  critical: {
    label: "故障",
    tone: "border-rose-200 bg-rose-50 text-rose-800",
  },
  asleep: {
    label: "预期休眠",
    tone: "border-sky-200 bg-sky-50 text-sky-800",
  },
  unmanaged: {
    label: "未纳管",
    tone: "border-line bg-paper text-muted",
  },
};
const parentReasons = {
  multipleMacOwners: "来宾 MAC 有多个持有者",
  multipleHosts: "多个宿主机声明同一来宾",
  cycle: "宿生关系形成环路",
};
const scopeLabels = { global: "全局", lan: "局域网", host: "本机内部" };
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
              >{{ displayObservationTime(node.retiredAt) }}</time
            >
          </span>
          <span v-if="node.snapshotAt !== undefined" class="text-xs text-muted">
            快照截至
            <time
              :datetime="new Date(node.snapshotAt).toISOString()"
              class="tabular-nums"
              >{{ displayObservationTime(node.snapshotAt) }}</time
            >
          </span>
        </template>
        <template v-else>
          <span
            role="group"
            aria-label="节点健康态"
            class="rounded-full border px-2 py-0.5 text-xs font-semibold"
            :class="indicatorBadges[node.nodeIndicator].tone"
            >{{ indicatorBadges[node.nodeIndicator].label }}</span
          >
          <span
            v-if="node.topologyConflicts.length"
            class="rounded-full border border-rose-200 bg-rose-50 px-2 py-0.5 text-xs font-semibold text-rose-800"
            >拓扑冲突</span
          >
        </template>
      </div>
      <ul
        v-if="node.addresses.length"
        aria-label="地址"
        class="flex flex-wrap gap-2 pt-2 text-xs"
      >
        <li
          v-for="entry in node.addresses"
          :key="JSON.stringify(entry)"
          class="flex max-w-full items-center gap-2 rounded-md border border-line bg-panel px-2 py-1"
        >
          <span class="min-w-0 font-mono wrap-anywhere">{{
            entry.address
          }}</span>
          <span class="shrink-0 text-muted"
            >{{ scopeLabels[entry.scope]
            }}<template v-if="entry.addressRole === 'egress'"
              >出口</template
            ></span
          >
        </li>
      </ul>
    </header>
    <TabsRoot :key="node.nodeId" v-model="activeTab">
      <TabsList
        v-if="showKnowledge"
        aria-label="节点概览"
        class="mb-4 flex gap-4 border-b border-line text-sm"
      >
        <TabsTrigger
          value="overview"
          class="border-b-2 border-transparent px-1.5 pb-2 text-muted outline-none hover:text-action focus-visible:ring-2 focus-visible:ring-action/50 data-[state=active]:border-action data-[state=active]:font-semibold data-[state=active]:text-action"
          >概览</TabsTrigger
        >
        <TabsTrigger
          value="knowledge"
          class="border-b-2 border-transparent px-1.5 pb-2 text-muted outline-none hover:text-action focus-visible:ring-2 focus-visible:ring-action/50 data-[state=active]:border-action data-[state=active]:font-semibold data-[state=active]:text-action"
          >护栏与观测</TabsTrigger
        >
      </TabsList>
      <TabsContent value="overview" class="space-y-5">
        <section v-if="node.topologyConflicts.length">
          <h2 class="font-semibold">拓扑冲突明细</h2>
          <ul class="mt-2 space-y-1 text-sm wrap-anywhere">
            <li
              v-for="conflict in node.topologyConflicts"
              :key="JSON.stringify(conflict)"
            >
              <template v-if="conflict.kind === 'address'"
                >地址归属冲突 · {{ conflict.address }} ·
                {{ conflict.scopeKey }}</template
              >
              <template v-else-if="conflict.kind === 'anchor'"
                >身份锚点重复 · {{ conflict.anchor }}</template
              >
              <template v-else
                >{{ parentReasons[conflict.reason]
                }}<template v-if="conflict.mac">
                  · {{ conflict.mac }}</template
                ></template
              >
              · {{ conflict.nodeIds.join("、") }}
            </li>
          </ul>
        </section>
        <section v-if="node.collectorErrors">
          <h2 class="font-semibold">采集器故障</h2>
          <ul class="mt-2 space-y-2 text-sm wrap-anywhere">
            <li v-for="(detail, key) in node.collectorErrors" :key="key">
              <p>{{ key }} · {{ detail }}</p>
              <p v-if="node.attributeRevisions[key]" class="text-xs text-muted">
                {{ node.attributeRevisions[key].provenance.observerId }} ·
                {{ node.attributeRevisions[key].provenance.collectorId }} ·
                {{ node.attributeRevisions[key].provenance.collectorVersion }} ·
                {{
                  displayObservationTime(
                    node.attributeRevisions[key].provenance.observedAt,
                  )
                }}
              </p>
            </li>
          </ul>
        </section>
        <CheckList :checks="checks" />
        <SurfaceBlocks
          :outcomes="node.lensOutcomes"
          :observation-at="node.at"
        />
      </TabsContent>
      <TabsContent v-if="showKnowledge" value="knowledge">
        <NodeKnowledge :node="node" />
      </TabsContent>
    </TabsRoot>
  </article>
</template>

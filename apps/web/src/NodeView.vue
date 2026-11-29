<script setup lang="ts">
import { nodeSurfaceSchema } from "@enoki/core";
import { RouterLink } from "vue-router";

import CheckList from "./CheckList.vue";
import CheckUptime from "./CheckUptime.vue";
import { indicatorClasses, indicatorLabels } from "./node-indicator.ts";
import NodeMetrics from "./NodeMetrics.vue";
import { useObservationTime } from "./observation-time.ts";
import SurfaceStatus from "./SurfaceStatus.vue";
import { useSurface } from "./use-surface.ts";

const props = defineProps<{ nodeId: string }>();
const { replayLink } = useObservationTime();
const {
  data: node,
  failed,
  reload,
} = useSurface(
  () => `/api/nodes/${encodeURIComponent(props.nodeId)}`,
  (value) => nodeSurfaceSchema.parse(value),
);
const onlineLabels = { up: "在线", asleep: "预期休眠", unknown: "未知" };
const scopeLabels = { global: "全局", lan: "局域网", host: "本机内部" };
</script>

<template>
  <RouterLink
    :to="replayLink({ path: '/nodes' })"
    class="text-sm font-medium text-forest hover:underline"
    >返回节点</RouterLink
  >
  <SurfaceStatus :failed="failed" :loading="node === undefined" @retry="reload">
    <article v-if="node" class="mt-4 max-w-3xl space-y-6">
      <header class="space-y-2 border-b border-line pb-5">
        <h1 class="text-3xl font-semibold tracking-tight sm:text-4xl">
          {{ node.title }}
        </h1>
        <p v-if="node.role" class="text-sm text-muted">{{ node.role }}</p>
        <div class="flex flex-wrap items-center gap-5 text-sm">
          <p>在线状态 {{ onlineLabels[node.healthState] }}</p>
          <p class="flex items-center gap-2">
            <span
              class="size-2 rounded-full"
              :class="indicatorClasses[node.nodeIndicator]"
              aria-hidden="true"
            />
            {{ indicatorLabels[node.nodeIndicator] }}
          </p>
        </div>
      </header>
      <section
        v-if="node.addresses.length"
        class="rounded-xl border border-line bg-panel p-5"
      >
        <h2 class="font-semibold">地址</h2>
        <ul class="mt-3 space-y-2">
          <li
            v-for="entry in node.addresses"
            :key="JSON.stringify(entry)"
            class="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm"
          >
            <span class="font-mono wrap-anywhere">{{ entry.address }}</span>
            <span class="text-muted">{{ scopeLabels[entry.scope] }}</span>
            <span v-if="entry.addressRole === 'egress'" class="text-muted"
              >出口</span
            >
          </li>
        </ul>
      </section>
      <CheckList :checks="node.checks" />
      <CheckUptime v-if="node.uptime?.length" :checks="node.uptime" />
      <NodeMetrics
        v-if="node.metrics?.length"
        :key="node.nodeId"
        :node-id="node.nodeId"
        :metrics="node.metrics"
        :reset-day="node.attributes['billing.reset_day']"
      />
    </article>
  </SurfaceStatus>
</template>

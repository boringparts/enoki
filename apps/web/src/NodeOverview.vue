<script setup lang="ts">
import type { NodeSurface } from "@enoki/core";

import CheckList from "./CheckList.vue";
import { indicatorClasses, indicatorLabels } from "./node-indicator.ts";
import NodeMetrics from "./NodeMetrics.vue";
import WhiteboardBlocks from "./WhiteboardBlocks.vue";

defineProps<{ node: NodeSurface }>();
const onlineLabels = { up: "在线", asleep: "预期休眠", unknown: "未知" };
const scopeLabels = { global: "全局", lan: "局域网", host: "本机内部" };
</script>

<template>
  <article class="min-w-0 space-y-5">
    <header class="space-y-2 border-b border-line pb-5">
      <div class="flex items-start justify-between gap-4">
        <h1
          class="text-2xl font-semibold tracking-tight wrap-anywhere sm:text-3xl"
        >
          {{ node.title }}
        </h1>
        <slot name="identity-links" />
      </div>
      <p v-if="node.role" class="text-sm text-muted">{{ node.role }}</p>
      <div class="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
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
    <WhiteboardBlocks
      :blocks="node.blocks"
      :uptime="node.uptime"
      :series="node.series"
      :fallback-metrics="node.fallbackMetrics"
    >
      <template #checks><CheckList :checks="node.checks" /></template>
    </WhiteboardBlocks>
    <NodeMetrics
      v-if="node.metricWindows?.metrics.length"
      :key="node.nodeId"
      :node-id="node.nodeId"
      :metrics="node.metricWindows.metrics"
      :billing-available="node.metricWindows.billingAvailable"
    />
  </article>
</template>

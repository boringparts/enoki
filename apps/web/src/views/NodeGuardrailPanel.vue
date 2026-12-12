<script setup lang="ts">
import type { NodeSurface } from "@enoki/core";
import { computed, inject } from "vue";
import { routeLocationKey } from "vue-router";

import { parseReplayQueryAt } from "../state/observation-time.ts";

const props = defineProps<{ guardrail: NodeSurface["guardrail"] }>();

const route = inject(routeLocationKey, undefined);
const replayAt = computed(() => parseReplayQueryAt(route?.query.at));

const guardrailLabels = { pointer: "连接与配置", taboo: "操作禁忌" } as const;
const guardrailSections = computed(() =>
  (["pointer", "taboo"] as const).flatMap((kind) => {
    const entries = props.guardrail?.[kind];
    return entries?.length
      ? [{ kind, label: guardrailLabels[kind], entries }]
      : [];
  }),
);
</script>

<template>
  <div class="space-y-5">
    <section v-for="section in guardrailSections" :key="section.kind">
      <div class="flex flex-wrap items-center gap-2">
        <h2 class="font-semibold">{{ section.label }}</h2>
        <span
          v-if="replayAt !== undefined"
          class="rounded-full border border-line bg-paper px-2 py-0.5 text-xs font-medium text-muted"
          >当前保存护栏</span
        >
      </div>
      <ul
        class="mt-2 space-y-1 rounded-lg border border-line bg-panel p-3 text-sm"
      >
        <li
          v-for="(entry, index) in section.entries"
          :key="index"
          class="wrap-anywhere"
        >
          {{ entry }}
        </li>
      </ul>
    </section>
  </div>
</template>

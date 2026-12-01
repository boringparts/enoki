<script setup lang="ts">
import type { AttributeValue, NodeSurface } from "@enoki/core";

import { displayObservationTime } from "./observation-time.ts";

defineProps<{ node: NodeSurface }>();
const displayValue = (value: AttributeValue) =>
  value === null
    ? "空"
    : typeof value === "string"
      ? value
      : JSON.stringify(value);
const guardrailLabels = { pointer: "连接与配置", taboo: "操作禁忌" };
</script>

<template>
  <div class="space-y-5">
    <section
      v-for="(label, kind) in guardrailLabels"
      v-show="node.guardrail?.[kind].length"
      :key="kind"
    >
      <h2 class="font-semibold">{{ label }}</h2>
      <ul
        class="mt-2 space-y-1 rounded-lg border border-line bg-panel p-3 text-sm"
      >
        <li
          v-for="(entry, index) in node.guardrail?.[kind]"
          :key="index"
          class="wrap-anywhere"
        >
          {{ entry }}
        </li>
      </ul>
    </section>
    <section v-if="node.disconnectionRecords?.length">
      <h2 class="font-semibold">断联恢复</h2>
      <ul
        class="mt-2 divide-y divide-line rounded-lg border border-line bg-panel px-3 text-sm"
      >
        <li
          v-for="entry in node.disconnectionRecords"
          :key="`${entry.observerId}:${entry.startedAt}:${entry.recoveredAt}`"
          class="py-3"
        >
          <p class="tabular-nums text-muted">
            {{ displayObservationTime(entry.startedAt) }} →
            {{ displayObservationTime(entry.recoveredAt) }}
          </p>
          <details class="mt-1">
            <summary class="cursor-pointer">冻存快照</summary>
            <pre
              class="mt-2 overflow-x-auto rounded-md border border-line bg-paper p-3 text-xs"
              >{{ JSON.stringify(entry.frozenSnapshot, null, 2) }}</pre>
          </details>
        </li>
      </ul>
    </section>
    <section v-if="Object.keys(node.attributes).length">
      <h2 class="font-semibold">节点属性</h2>
      <dl
        class="mt-2 divide-y divide-line rounded-lg border border-line bg-panel px-3 text-sm"
      >
        <div
          v-for="(value, key) in node.attributes"
          :key="key"
          class="space-y-1 py-3"
        >
          <dt class="font-mono text-xs wrap-anywhere text-muted">{{ key }}</dt>
          <dd class="wrap-anywhere">{{ displayValue(value) }}</dd>
          <dd
            v-if="node.attributeRevisions[key]"
            class="text-xs wrap-anywhere text-muted"
          >
            <span>{{
              node.attributeRevisions[key].provenance.observerId
            }}</span>
            · {{ node.attributeRevisions[key].provenance.collectorId }} ·
            {{ node.attributeRevisions[key].provenance.collectorVersion }} ·
            {{
              displayObservationTime(
                node.attributeRevisions[key].provenance.observedAt,
              )
            }}
          </dd>
          <dd v-if="node.attributeHistory?.[key]?.length">
            <details>
              <summary class="cursor-pointer text-sm text-action">
                历史修订
              </summary>
              <ol class="mt-2 space-y-2 border-l border-line pl-3">
                <li
                  v-for="revision in node.attributeHistory[key]"
                  :key="`${revision.firstMs}:${revision.claimAuthority}`"
                  class="space-y-0.5"
                >
                  <p class="wrap-anywhere">
                    <template v-if="revision.previousValue !== undefined"
                      >{{ displayValue(revision.previousValue) }} →
                    </template>
                    <span>{{ displayValue(revision.value) }}</span>
                  </p>
                  <p class="text-xs tabular-nums text-muted">
                    {{ displayObservationTime(revision.firstMs)
                    }}<template
                      v-if="revision.firstMs !== revision.lastConfirmedMs"
                    >
                      →
                      {{
                        displayObservationTime(revision.lastConfirmedMs)
                      }}</template
                    >
                  </p>
                  <p class="text-xs wrap-anywhere text-muted">
                    {{ revision.provenance.observerId }} ·
                    {{ revision.provenance.collectorId }} ·
                    {{ revision.provenance.collectorVersion }}
                  </p>
                </li>
              </ol>
            </details>
          </dd>
        </div>
      </dl>
    </section>
  </div>
</template>

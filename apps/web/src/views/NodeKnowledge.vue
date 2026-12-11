<script setup lang="ts">
import {
  observedAtSchema,
  type AttributeValue,
  type NodeSurface,
} from "@enoki/core";
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from "reka-ui";
import { computed, inject } from "vue";
import { routeLocationKey } from "vue-router";

import RawMetricsSection from "../blocks/RawMetricsSection.vue";
import { displayObservationTime } from "../state/observation-time.ts";
import DisconnectionSnapshot from "../ui/DisconnectionSnapshot.vue";

const props = defineProps<{ node: NodeSurface }>();
const route = inject(routeLocationKey, undefined);
const replayAt = computed(() => {
  const query = route?.query.at;
  if (typeof query !== "string" || !/^-?\d+$/u.test(query)) return undefined;
  const parsed = observedAtSchema.safeParse(Number(query));
  return parsed.success ? parsed.data : undefined;
});
const displayValue = (value: AttributeValue) =>
  value === null
    ? "空"
    : typeof value === "string"
      ? value
      : JSON.stringify(value);
const guardrailLabels = { pointer: "连接与配置", taboo: "操作禁忌" } as const;
const guardrailSections = computed(() =>
  (["pointer", "taboo"] as const).flatMap((kind) => {
    const entries = props.node.guardrail?.[kind];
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
          <DisconnectionSnapshot
            :event-ref="entry.eventRef"
            :at="node.at"
            :snapshot-summary="entry.snapshotSummary"
          />
        </li>
      </ul>
    </section>
    <slot name="neighbor-observations" />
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
            <CollapsibleRoot unmount-on-hide>
              <CollapsibleTrigger
                class="cursor-pointer text-sm text-action outline-none hover:underline focus-visible:ring-2 focus-visible:ring-action/50"
              >
                历史修订
              </CollapsibleTrigger>
              <CollapsibleContent>
                <ol class="mt-2 space-y-2 border-l border-line pl-3">
                  <li
                    v-for="revision in node.attributeHistory[key]"
                    :key="`${revision.firstMs}`"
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
              </CollapsibleContent>
            </CollapsibleRoot>
          </dd>
        </div>
      </dl>
    </section>
    <RawMetricsSection v-if="node.metrics?.length" :node-id="node.nodeId" />
  </div>
</template>

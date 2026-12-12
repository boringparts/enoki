<script setup lang="ts">
import type { AttributeValue, NodeSurface } from "@enoki/core";
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from "reka-ui";

import RawMetricsSection from "../blocks/RawMetricsSection.vue";
import { formatLocalTimestamp } from "../state/local-time.ts";
import DisconnectionSnapshot from "../ui/DisconnectionSnapshot.vue";

defineProps<{ node: NodeSurface }>();

function displayValue(value: AttributeValue): string {
  return value === null
    ? "空"
    : typeof value === "string"
      ? value
      : JSON.stringify(value);
}
</script>

<template>
  <div class="space-y-5">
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
          <p class="text-muted tabular-nums">
            {{ formatLocalTimestamp(entry.startedAt) }} →
            {{ formatLocalTimestamp(entry.recoveredAt) }}
          </p>
          <DisconnectionSnapshot
            :event-ref="entry.eventRef"
            :at="node.at"
            :snapshot-summary="entry.snapshotSummary"
          />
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
            {{ node.attributeRevisions[key].provenance.observerId }}，{{
              node.attributeRevisions[key].provenance.collectorId
            }}
            {{ node.attributeRevisions[key].provenance.collectorVersion }}（{{
              formatLocalTimestamp(
                node.attributeRevisions[key].provenance.observedAt,
              )
            }}）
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
                    <p class="text-xs text-muted tabular-nums">
                      {{ formatLocalTimestamp(revision.firstMs)
                      }}<template
                        v-if="revision.firstMs !== revision.lastConfirmedMs"
                      >
                        →
                        {{
                          formatLocalTimestamp(revision.lastConfirmedMs)
                        }}</template
                      >
                    </p>
                    <p class="text-xs wrap-anywhere text-muted">
                      {{ revision.provenance.observerId }}，{{
                        revision.provenance.collectorId
                      }}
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

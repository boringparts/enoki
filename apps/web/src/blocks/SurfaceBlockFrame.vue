<script setup lang="ts">
import { computed } from "vue";

import BlockStateOverlay from "../ui/BlockStateOverlay.vue";
import LensInspector from "../views/LensInspector.vue";
import ComparisonBlock from "./ComparisonBlock.vue";
import type { LensBlockModel } from "./lens-block-model.ts";
import LensFailureStatus from "./LensFailureStatus.vue";
import MeterBlock from "./MeterBlock.vue";
import SeriesBlock from "./SeriesBlock.vue";
import StatBlock from "./StatBlock.vue";
import TableBlock from "./TableBlock.vue";
import { formatMeterReading } from "./unit-format.ts";

const props = defineProps<{
  block: LensBlockModel;
  observationAt?: number | undefined;
  retrying: boolean;
}>();
const emit = defineEmits<{ retry: [] }>();

const element = computed(() => {
  switch (props.block.kind) {
    case "series":
    case "comparison":
      return "figure";
    case "table":
      return "div";
    case "stat":
    case "meter":
      return "li";
  }
});
const underlay = computed(
  () => props.block.state === "insufficient" || props.block.state === "failed",
);
const meterReading = computed(() =>
  props.block.kind === "meter" && !underlay.value
    ? formatMeterReading(props.block.content, props.observationAt)
    : undefined,
);
</script>

<template>
  <component
    :is="element"
    :data-block-id="block.blockId"
    :aria-label="element === 'figure' ? block.title : undefined"
    class="flex min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-panel"
  >
    <component
      :is="element === 'figure' ? 'figcaption' : 'header'"
      class="flex min-w-0 shrink-0 flex-wrap items-center gap-2 px-4 py-3 text-sm font-semibold"
      :class="block.stale ? 'text-muted' : 'text-ink'"
    >
      <LensInspector
        :lens-id="block.lensId"
        :title="block.title"
        trigger-class="min-w-0 text-left font-semibold wrap-anywhere hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
      />
      <span
        v-if="block.stale"
        class="rounded border border-line bg-paper px-1.5 py-0.5 text-xs font-normal text-muted"
        >数据过期</span
      >
      <span
        v-if="block.state === 'partial'"
        class="inline-flex flex-wrap items-center rounded border border-line bg-paper px-1.5 py-0.5 text-xs font-normal text-muted"
        ><span>数据不足</span
        ><span v-if="block.missing">（{{ block.missing }}）</span></span
      >
    </component>
    <div
      class="relative isolate flex min-w-0 flex-1 flex-col justify-center"
      :class="{ 'bg-slate-50': underlay }"
    >
      <div
        data-block-content
        :class="block.stale ? 'saturate-[0.35] opacity-85 text-muted' : ''"
      >
        <div v-if="block.kind === 'stat'" class="px-4 py-4 text-2xl">
          <StatBlock
            v-bind="block.content"
            :observation-at="observationAt"
            :underlay="underlay"
          />
        </div>
        <div
          v-else-if="block.kind === 'meter'"
          class="space-y-2 px-4 py-4 text-sm"
        >
          <MeterBlock
            v-bind="block.content"
            :title="block.title"
            :stale="block.stale"
            :observation-at="observationAt"
            :underlay="underlay"
          />
          <p
            :title="meterReading?.title"
            :aria-hidden="underlay ? true : undefined"
            class="flex min-h-lh items-center text-muted tabular-nums"
          >
            <span
              v-if="underlay"
              class="h-2 w-16 max-w-full rounded bg-placeholder"
            />
            <template v-else>{{ meterReading?.text }}</template>
          </p>
        </div>
        <TableBlock
          v-else-if="block.kind === 'table'"
          v-bind="block.content"
          :title="block.title"
          :observation-at="observationAt"
          :underlay="underlay"
        />
        <SeriesBlock
          v-else-if="block.kind === 'series'"
          :block="block.content"
          :underlay="underlay"
        />
        <ComparisonBlock v-else :block="block.content" :underlay="underlay" />
      </div>
      <BlockStateOverlay
        v-if="block.state === 'insufficient'"
        tone="insufficient"
      >
        数据不足
      </BlockStateOverlay>
      <BlockStateOverlay v-else-if="block.state === 'failed'" tone="failed">
        <LensFailureStatus
          v-if="block.failureReason"
          :reason="block.failureReason"
        />
        <button
          type="button"
          :disabled="retrying"
          class="inline-retry"
          @click="emit('retry')"
        >
          重试
        </button>
      </BlockStateOverlay>
    </div>
  </component>
</template>

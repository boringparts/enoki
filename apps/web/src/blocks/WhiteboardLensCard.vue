<script setup lang="ts">
import { computed } from "vue";

import BlockStateOverlay from "../ui/BlockStateOverlay.vue";
import LensInspector from "../views/LensInspector.vue";
import ComparisonBlock from "./ComparisonBlock.vue";
import type { LensCardModel } from "./lens-card-model.ts";
import MeterBlock from "./MeterBlock.vue";
import SeriesBlock from "./SeriesBlock.vue";
import StatBlock from "./StatBlock.vue";
import TableBlock from "./TableBlock.vue";
import { formatMeterReading } from "./unit-format.ts";

const props = defineProps<{
  card: LensCardModel;
  observationAt?: number | undefined;
  retrying: boolean;
}>();
const emit = defineEmits<{ retry: [] }>();

const element = computed(() => {
  switch (props.card.kind) {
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
  () => props.card.state === "insufficient" || props.card.state === "failed",
);
const meterReading = computed(() =>
  props.card.kind === "meter" && !underlay.value
    ? formatMeterReading(props.card.content, props.observationAt)
    : undefined,
);
</script>

<template>
  <component
    :is="element"
    :data-block-id="card.blockId"
    :aria-label="element === 'figure' ? card.title : undefined"
    class="flex min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-panel"
  >
    <component
      :is="element === 'figure' ? 'figcaption' : 'header'"
      class="flex min-w-0 shrink-0 flex-wrap items-center gap-2 px-4 py-3 text-sm font-semibold"
      :class="card.stale ? 'text-muted' : 'text-ink'"
    >
      <LensInspector
        :lens-id="card.lensId"
        :title="card.title"
        trigger-class="min-w-0 text-left font-semibold wrap-anywhere hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
      />
      <span
        v-if="card.stale"
        class="rounded border border-line bg-paper px-1.5 py-0.5 text-xs font-normal text-muted"
        >数据过期</span
      >
      <span
        v-if="card.state === 'partial'"
        class="inline-flex flex-wrap items-center rounded border border-line bg-paper px-1.5 py-0.5 text-xs font-normal text-muted"
        ><span>数据不足</span
        ><span v-if="card.missing">（{{ card.missing }}）</span></span
      >
    </component>
    <div
      class="relative isolate flex min-w-0 flex-1 flex-col justify-center"
      :class="{ 'bg-slate-50': underlay }"
    >
      <div
        data-block-content
        :class="card.stale ? 'saturate-[0.35] opacity-85 text-muted' : ''"
      >
        <div v-if="card.kind === 'stat'" class="px-4 py-4 text-2xl">
          <StatBlock
            v-bind="card.content"
            :observation-at="observationAt"
            :underlay="underlay"
          />
        </div>
        <div
          v-else-if="card.kind === 'meter'"
          class="space-y-2 px-4 py-4 text-sm"
        >
          <MeterBlock
            v-bind="card.content"
            :title="card.title"
            :stale="card.stale"
            :observation-at="observationAt"
            :underlay="underlay"
          />
          <p
            :title="meterReading?.title"
            :aria-hidden="underlay ? true : undefined"
            class="flex min-h-[1lh] items-center text-muted tabular-nums"
          >
            <span
              v-if="underlay"
              class="h-2 w-16 max-w-full rounded bg-[#a7b7c5]"
            />
            <template v-else>{{ meterReading?.text }}</template>
          </p>
        </div>
        <TableBlock
          v-else-if="card.kind === 'table'"
          v-bind="card.content"
          :title="card.title"
          :observation-at="observationAt"
          :underlay="underlay"
        />
        <SeriesBlock
          v-else-if="card.kind === 'series'"
          :block="card.content"
          :underlay="underlay"
        />
        <ComparisonBlock v-else :block="card.content" :underlay="underlay" />
      </div>
      <BlockStateOverlay
        v-if="card.state === 'insufficient'"
        tone="insufficient"
      >
        数据不足
      </BlockStateOverlay>
      <BlockStateOverlay v-else-if="card.state === 'failed'" tone="failed">
        <span>计算失败</span>
        <button
          type="button"
          :disabled="retrying"
          class="pointer-events-auto cursor-pointer font-medium text-[#6c2b3c] underline underline-offset-3 disabled:opacity-50"
          @click="emit('retry')"
        >
          重试
        </button>
      </BlockStateOverlay>
    </div>
  </component>
</template>

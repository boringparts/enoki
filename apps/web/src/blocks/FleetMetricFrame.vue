<script setup lang="ts">
import { computed } from "vue";

import BlockStateOverlay from "../ui/BlockStateOverlay.vue";
import type { ScalarLensCard } from "./lens-card-model.ts";
import MeterBlock from "./MeterBlock.vue";
import StatBlock from "./StatBlock.vue";
import { formatMeterReading } from "./unit-format.ts";

const props = defineProps<{
  card: ScalarLensCard;
  observationAt?: number | undefined;
  retrying: boolean;
}>();
const emit = defineEmits<{ retry: [] }>();

const underlay = computed(
  () => props.card.state === "insufficient" || props.card.state === "failed",
);
const meterReading = computed(() =>
  props.card.kind === "meter" && props.card.state !== "failed"
    ? formatMeterReading(props.card.content, props.observationAt, "数据不足")
    : undefined,
);
</script>

<template>
  <li
    :data-block-id="card.blockId"
    class="text-xs"
    :class="
      card.kind === 'meter'
        ? 'space-y-1.5'
        : 'flex min-w-0 flex-col gap-1 rounded-md border border-line bg-panel px-2.5 py-1.5'
    "
  >
    <div
      class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5"
      :class="card.stale ? 'text-muted' : 'text-ink'"
    >
      <span class="inline-flex min-w-0 flex-wrap items-center gap-1.5">
        <span :class="card.kind === 'meter' ? 'font-medium' : 'text-muted'">
          {{ card.title }}
        </span>
        <span
          v-if="card.stale"
          class="rounded border border-line bg-paper px-1 py-0.5 text-[10px] font-normal text-muted"
          >数据过期</span
        >
        <span
          v-if="card.state === 'partial'"
          class="rounded border border-line bg-paper px-1 py-0.5 text-[10px] font-normal text-muted"
          >数据不足</span
        >
      </span>
      <span
        v-if="card.kind === 'meter' && card.state === 'failed'"
        role="status"
        class="inline-flex flex-wrap items-baseline gap-x-2 text-rose-900"
      >
        <span>计算失败</span>
        <button
          type="button"
          :disabled="retrying"
          class="relative z-10 cursor-pointer font-medium underline underline-offset-2 disabled:opacity-50"
          @click.prevent.stop="emit('retry')"
        >
          重试
        </button>
      </span>
      <span
        v-else-if="meterReading"
        :title="meterReading.title"
        :role="underlay ? 'status' : undefined"
        class="text-muted tabular-nums"
        :class="card.stale ? 'saturate-[0.35] opacity-85' : ''"
        >{{ meterReading.text }}</span
      >
    </div>
    <div
      data-block-content
      :class="
        card.kind === 'stat'
          ? 'relative grid min-h-7 min-w-0 content-center overflow-hidden rounded'
          : ''
      "
    >
      <MeterBlock
        v-if="card.kind === 'meter'"
        v-bind="card.content"
        :title="card.title"
        :stale="card.stale"
        :observation-at="observationAt"
        :underlay="underlay"
        :class="card.stale ? 'saturate-[0.35] opacity-85' : ''"
      />
      <StatBlock
        v-else
        v-bind="card.content"
        :observation-at="observationAt"
        :underlay="underlay"
        :class="card.stale ? 'saturate-[0.35] opacity-85 text-muted' : ''"
      />
      <BlockStateOverlay
        v-if="card.kind === 'stat' && underlay"
        :tone="card.state === 'failed' ? 'failed' : 'insufficient'"
        compact
      >
        <template v-if="card.state === 'failed'">
          <span class="font-medium">计算失败</span>
          <button
            type="button"
            :disabled="retrying"
            class="pointer-events-auto relative z-10 cursor-pointer font-medium text-action underline underline-offset-2 disabled:opacity-50"
            @click.prevent.stop="emit('retry')"
          >
            重试
          </button>
        </template>
        <template v-else>数据不足</template>
      </BlockStateOverlay>
    </div>
  </li>
</template>

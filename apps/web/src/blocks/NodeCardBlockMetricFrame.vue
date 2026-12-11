<script setup lang="ts">
import { computed } from "vue";

import BlockStateOverlay from "../ui/BlockStateOverlay.vue";
import type { ScalarLensBlock } from "./lens-block-model.ts";
import LensFailureStatus from "./LensFailureStatus.vue";
import MeterBlock from "./MeterBlock.vue";
import StatBlock from "./StatBlock.vue";
import { formatMeterReading } from "./unit-format.ts";

const props = defineProps<{
  block: ScalarLensBlock;
  observationAt?: number | undefined;
  retrying: boolean;
}>();
const emit = defineEmits<{ retry: [] }>();

const underlay = computed(
  () => props.block.state === "insufficient" || props.block.state === "failed",
);
const meterReading = computed(() =>
  props.block.kind === "meter" && props.block.state !== "failed"
    ? formatMeterReading(props.block.content, props.observationAt, "数据不足")
    : undefined,
);
</script>

<template>
  <li
    :data-block-id="block.blockId"
    class="text-xs"
    :class="
      block.kind === 'meter'
        ? 'space-y-1.5'
        : 'flex min-w-0 flex-col gap-1 rounded-md border border-line bg-panel px-2.5 py-1.5'
    "
  >
    <div
      class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5"
      :class="block.stale ? 'text-muted' : 'text-ink'"
    >
      <span class="inline-flex min-w-0 flex-wrap items-center gap-1.5">
        <span :class="block.kind === 'meter' ? 'font-medium' : 'text-muted'">
          {{ block.title }}
        </span>
        <span
          v-if="block.stale"
          class="rounded border border-line bg-paper px-1 py-0.5 text-[10px] font-normal text-muted"
          >数据过期</span
        >
        <span
          v-if="block.state === 'partial'"
          class="rounded border border-line bg-paper px-1 py-0.5 text-[10px] font-normal text-muted"
          >数据不足</span
        >
      </span>
      <span
        v-if="block.kind === 'meter' && block.state === 'failed'"
        role="status"
        class="inline-flex flex-wrap items-baseline gap-x-2 text-rose-900"
      >
        <LensFailureStatus
          v-if="block.failureReason"
          :reason="block.failureReason"
        />
        <button
          type="button"
          :disabled="retrying"
          class="inline-retry relative z-10"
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
        :class="block.stale ? 'saturate-[0.35] opacity-85' : ''"
        >{{ meterReading.text }}</span
      >
    </div>
    <div
      data-block-content
      :class="
        block.kind === 'stat'
          ? 'relative grid min-h-7 min-w-0 content-center overflow-hidden rounded'
          : ''
      "
    >
      <MeterBlock
        v-if="block.kind === 'meter'"
        v-bind="block.content"
        :title="block.title"
        :stale="block.stale"
        :observation-at="observationAt"
        :underlay="underlay"
        :class="block.stale ? 'saturate-[0.35] opacity-85' : ''"
      />
      <StatBlock
        v-else
        v-bind="block.content"
        :observation-at="observationAt"
        :underlay="underlay"
        :class="block.stale ? 'saturate-[0.35] opacity-85 text-muted' : ''"
      />
      <BlockStateOverlay
        v-if="block.kind === 'stat' && underlay"
        :tone="block.state === 'failed' ? 'failed' : 'insufficient'"
        compact
      >
        <template v-if="block.state === 'failed'">
          <LensFailureStatus
            v-if="block.failureReason"
            :reason="block.failureReason"
          />
          <button
            type="button"
            :disabled="retrying"
            class="inline-retry relative z-10"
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

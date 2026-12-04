<script setup lang="ts">
import type { LensCardOutcome } from "@enoki/core";
import { computed } from "vue";

import LensInspector from "../views/LensInspector.vue";
import {
  resolveOutcomePresentation,
  type OutcomePresentation,
} from "./block-frame.ts";

const props = defineProps<{
  outcome: LensCardOutcome;
  variant: "meter" | "stat";
  fill?: boolean | undefined;
  inspectable?: boolean | undefined;
  retrying?: boolean | undefined;
}>();

defineSlots<{
  default(props: {
    title: string;
    block: OutcomePresentation["block"];
    partial: OutcomePresentation["partial"];
    stale: boolean;
    isPartial: boolean;
  }): unknown;
  underlay(props: {
    title: string;
    partial: OutcomePresentation["partial"];
    stale: boolean;
  }): unknown;
  "header-extra"(props: {
    block: OutcomePresentation["block"];
    partial: OutcomePresentation["partial"];
    stale: boolean;
  }): unknown;
}>();

const emit = defineEmits<{ retry: [] }>();

const presentation = computed(() => resolveOutcomePresentation(props.outcome));
</script>

<template>
  <li
    v-if="presentation.state !== 'hidden'"
    :data-block-id="presentation.blockId"
    :class="
      variant === 'meter'
        ? 'space-y-1.5 text-xs'
        : fill
          ? 'flex min-w-0 flex-col gap-1 rounded-md border border-line bg-panel px-2.5 py-1.5 text-xs'
          : 'inline-flex min-w-32 flex-col gap-1 rounded-md border border-line bg-panel px-2.5 py-1.5 text-xs'
    "
  >
    <div
      class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5"
      :class="presentation.stale ? 'text-muted' : 'text-ink'"
    >
      <span class="inline-flex min-w-0 flex-wrap items-center gap-1.5">
        <LensInspector
          v-if="inspectable && presentation.lensId"
          :lens-id="presentation.lensId"
          :title="presentation.title"
          trigger-class="relative z-10 text-left font-medium hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
        />
        <span
          v-else
          :class="variant === 'meter' ? 'font-medium' : 'text-muted'"
        >
          {{ presentation.title }}
        </span>
        <span
          v-if="presentation.stale"
          class="rounded border border-line bg-paper px-1 py-0.5 text-[10px] font-normal text-muted"
          >数据过期</span
        >
        <span
          v-if="presentation.state === 'partial'"
          class="rounded border border-line bg-paper px-1 py-0.5 text-[10px] font-normal text-muted"
          >数据不足</span
        >
      </span>
      <span
        v-if="
          presentation.state === 'available' || presentation.state === 'partial'
        "
        :class="presentation.stale ? 'saturate-[0.35] opacity-85' : ''"
      >
        <slot
          name="header-extra"
          :block="presentation.block"
          :partial="presentation.partial"
          :stale="presentation.stale"
        />
      </span>
    </div>

    <div class="relative min-w-0 overflow-hidden rounded">
      <div
        v-if="
          presentation.state === 'available' || presentation.state === 'partial'
        "
        data-block-content
        :class="
          presentation.stale ? 'saturate-[0.35] opacity-85 text-muted' : ''
        "
      >
        <slot
          :title="presentation.title"
          :block="presentation.block"
          :partial="presentation.partial"
          :stale="presentation.stale"
          :is-partial="presentation.state === 'partial'"
        />
      </div>

      <template v-else-if="presentation.state === 'insufficient'">
        <div
          data-block-content
          :class="
            presentation.stale ? 'saturate-[0.35] opacity-85 text-muted' : ''
          "
        >
          <slot
            name="underlay"
            :title="presentation.title"
            :partial="presentation.partial"
            :stale="presentation.stale"
          />
        </div>
        <div
          data-block-overlay
          class="pointer-events-none absolute inset-0 flex items-center justify-center bg-slate-200/65 px-2 text-[11px] font-medium text-muted backdrop-blur-[2px]"
        >
          数据不足
        </div>
      </template>

      <template v-else-if="presentation.state === 'failed'">
        <div data-block-content>
          <slot
            name="underlay"
            :title="presentation.title"
            :partial="undefined"
            :stale="false"
          />
        </div>
        <div
          data-block-overlay
          role="status"
          class="pointer-events-none absolute inset-0 z-10 flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 bg-rose-50/80 px-1.5 text-[11px] ring-1 ring-inset ring-rose-200/80 backdrop-blur-[2px]"
        >
          <span class="font-medium text-rose-800">计算失败</span>
          <button
            type="button"
            :disabled="retrying"
            class="pointer-events-auto relative z-10 cursor-pointer font-medium text-action underline underline-offset-2 disabled:opacity-50"
            @click.prevent.stop="emit('retry')"
          >
            重试
          </button>
        </div>
      </template>
    </div>
  </li>
</template>

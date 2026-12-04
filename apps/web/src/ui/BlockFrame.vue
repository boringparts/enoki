<script setup lang="ts">
import type { LensCardOutcome } from "@enoki/core";
import { computed } from "vue";

import LensInspector from "../views/LensInspector.vue";
import {
  resolveOutcomePresentation,
  type OutcomePresentation,
} from "./block-frame.ts";

const props = withDefaults(
  defineProps<{
    outcome: LensCardOutcome;
    /** Overrides whether an `insufficient` outcome still carries usable primary data. */
    hasPartialData?: boolean | undefined;
    /** Optional detail text appended inside parentheses on the partial insufficiency badge. */
    partialDetail?: string | undefined;
    /** Semantic wrapper element: `"figure"` for charts, `"div"` or `"section"` for tables/cards. */
    as?: "div" | "figure" | "section" | undefined;
    retrying?: boolean | undefined;
    inspectable?: boolean | undefined;
  }>(),
  {
    hasPartialData: undefined,
    as: "div",
    inspectable: true,
  },
);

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
  "header-extra"(): unknown;
}>();

const emit = defineEmits<{ retry: [] }>();

const presentation = computed(() =>
  resolveOutcomePresentation(props.outcome, {
    hasPartialData: props.hasPartialData,
  }),
);
</script>

<template>
  <component
    :is="as"
    v-if="presentation.state !== 'hidden'"
    :data-block-id="presentation.blockId"
    :aria-label="as === 'figure' ? presentation.title : undefined"
    class="min-w-0 overflow-hidden rounded-xl border border-line bg-panel"
  >
    <component
      :is="as === 'figure' ? 'figcaption' : 'header'"
      class="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm font-semibold"
      :class="presentation.stale ? 'text-muted' : 'text-ink'"
    >
      <span class="inline-flex min-w-0 flex-wrap items-center gap-2">
        <LensInspector
          v-if="inspectable && presentation.lensId"
          :lens-id="presentation.lensId"
          :title="presentation.title"
          trigger-class="text-left font-semibold hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
        />
        <span v-else class="wrap-anywhere">{{ presentation.title }}</span>
        <span
          v-if="presentation.stale"
          class="rounded border border-line bg-paper px-1.5 py-0.5 text-xs font-normal text-muted"
          >数据过期</span
        >
        <span
          v-if="presentation.state === 'partial'"
          class="inline-flex items-center rounded border border-line bg-paper px-1.5 py-0.5 text-xs font-normal text-muted"
          ><span>数据不足</span
          ><span v-if="partialDetail">（{{ partialDetail }}）</span></span
        >
      </span>
      <slot name="header-extra" />
    </component>

    <div class="relative min-w-0">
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
          class="pointer-events-none absolute inset-0 flex items-center justify-center bg-slate-200/65 px-4 py-3 text-xs font-medium text-muted backdrop-blur-[2px]"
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
          class="absolute inset-0 flex flex-wrap items-center justify-center gap-3 bg-rose-50/80 px-4 py-3 text-xs ring-1 ring-inset ring-rose-200/80 backdrop-blur-[2px]"
        >
          <span class="font-medium text-rose-800">计算失败</span>
          <button
            type="button"
            :disabled="retrying"
            class="cursor-pointer font-medium text-action underline underline-offset-4 disabled:opacity-50"
            @click="emit('retry')"
          >
            重试
          </button>
        </div>
      </template>
    </div>
  </component>
</template>

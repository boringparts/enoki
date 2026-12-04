<script setup lang="ts">
import type { LensCardOutcome, ViewBlock } from "@enoki/core";
import { computed } from "vue";

import LensInspector from "./LensInspector.vue";
import { compactBlocks, metricValue } from "./view-blocks.ts";

const props = defineProps<{
  blocks: ViewBlock[];
  outcomes?: LensCardOutcome[] | undefined;
  inspectable?: boolean;
  retrying?: ReadonlySet<string> | undefined;
}>();
const emit = defineEmits<{
  retry: [outcome: LensCardOutcome];
}>();

function syntheticOutcomes(blocks: ViewBlock[]): LensCardOutcome[] {
  return compactBlocks(blocks).map((block) => ({
    status: "available",
    lensId: block.lensId ?? block.blockId,
    blockId: block.blockId,
    scope: "node",
    kind: block.kind,
    title: block.title,
    block,
    inputs: [],
    presentedMetrics: [],
  }));
}

const items = computed(() => {
  if (props.outcomes !== undefined) {
    return props.outcomes.filter(
      (outcome) =>
        outcome.status !== "not_applicable" &&
        (outcome.kind === "meter" || outcome.kind === "stat"),
    );
  }
  return syntheticOutcomes(props.blocks);
});
const meters = computed(() =>
  items.value.filter((item) => item.kind === "meter"),
);
const stats = computed(() =>
  items.value.filter((item) => item.kind === "stat"),
);

function partialMeterValues(
  outcome: Extract<LensCardOutcome, { status: "insufficient" }>,
): string | undefined {
  const partial = outcome.partial;
  if (partial === undefined) return undefined;
  const current =
    partial.current !== undefined
      ? metricValue(partial.current, partial.unit)
      : undefined;
  const max =
    partial.max !== undefined
      ? metricValue(partial.max, partial.unit)
      : undefined;
  if (current === undefined && max === undefined) return partial.detail;
  const ratioText = `${current ?? "—"} / ${max ?? "—"}`;
  return partial.detail ? `${ratioText} · ${partial.detail}` : ratioText;
}
</script>

<template>
  <div v-if="items.length" class="space-y-3">
    <ul v-if="meters.length" class="space-y-3">
      <li
        v-for="item in meters"
        :key="item.blockId"
        :data-block-id="item.blockId"
        :class="
          item.status === 'failed'
            ? 'rounded-lg border border-rose-200 bg-rose-50/40 px-2.5 py-2'
            : (item.status === 'available' && item.block.stale) ||
                (item.status === 'insufficient' && item.stale)
              ? 'text-muted'
              : ''
        "
      >
        <div
          class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs"
        >
          <span class="flex flex-wrap items-center gap-1.5">
            <LensInspector
              v-if="
                inspectable &&
                (item.status === 'available' ? item.block.lensId : item.lensId)
              "
              :lens-id="
                (item.status === 'available' ? item.block.lensId : item.lensId)!
              "
              :title="item.title"
              trigger-class="relative z-10 text-left font-medium hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
            />
            <span v-else class="font-medium">{{ item.title }}</span>
            <span
              v-if="
                (item.status === 'available' && item.block.stale) ||
                (item.status === 'insufficient' && item.stale)
              "
              class="rounded border border-line bg-paper px-1 py-0.5 text-[10px] font-normal text-muted"
              >数据过期</span
            >
          </span>
          <span
            v-if="item.status === 'available' && item.block.kind === 'meter'"
            class="text-muted tabular-nums"
          >
            {{ metricValue(item.block.current, item.block.unit) }} /
            {{ metricValue(item.block.max, item.block.unit)
            }}<template v-if="item.block.detail">
              · {{ item.block.detail }}</template
            >
          </span>
          <span
            v-else-if="
              item.status === 'insufficient' && partialMeterValues(item)
            "
            class="text-muted tabular-nums"
          >
            {{ partialMeterValues(item) }}
          </span>
          <span
            v-else-if="item.status === 'failed'"
            class="flex items-center gap-2 text-rose-800"
          >
            <span>暂时无法计算</span>
            <button
              type="button"
              :disabled="retrying?.has(item.blockId)"
              class="relative z-10 cursor-pointer font-medium text-action underline underline-offset-2 disabled:opacity-50"
              @click.prevent.stop="emit('retry', item)"
            >
              重试
            </button>
          </span>
        </div>
        <div
          v-if="item.status === 'available' && item.block.kind === 'meter'"
          role="progressbar"
          :aria-label="item.block.title"
          :aria-valuenow="Math.round(item.block.ratio * 100)"
          :aria-valuetext="`${metricValue(item.block.current, item.block.unit)} / ${metricValue(item.block.max, item.block.unit)}${item.block.detail ? ` · ${item.block.detail}` : ''}${item.block.stale ? '，数据过期' : ''}`"
          class="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-line"
        >
          <div
            class="h-full rounded-full"
            :class="item.block.stale ? 'bg-slate-400' : 'bg-action'"
            :style="{ width: `${item.block.ratio * 100}%` }"
          />
        </div>
        <div
          v-else-if="item.status === 'insufficient'"
          class="relative mt-1.5 overflow-hidden rounded-md bg-line/70"
        >
          <div
            v-if="item.partial?.ratio !== undefined"
            class="h-5 bg-action/25"
            :style="{ width: `${item.partial.ratio * 100}%` }"
          />
          <div v-else class="h-5" />
          <div
            class="pointer-events-none absolute inset-0 flex items-center justify-center bg-slate-200/70 text-[11px] font-medium text-muted"
          >
            数据不足
          </div>
        </div>
      </li>
    </ul>
    <ul v-if="stats.length" class="flex flex-wrap gap-2">
      <li
        v-for="item in stats"
        :key="item.blockId"
        :data-block-id="item.blockId"
        class="inline-flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border px-2 py-1 text-xs"
        :class="
          item.status === 'failed'
            ? 'border-rose-200 bg-rose-50/60 text-ink'
            : item.status === 'insufficient'
              ? 'border-line bg-slate-200/70 text-ink'
              : item.status === 'available' && item.block.stale
                ? 'border-line bg-paper text-muted'
                : 'border-line bg-panel text-ink'
        "
      >
        <LensInspector
          v-if="
            inspectable &&
            (item.status === 'available' ? item.block.lensId : item.lensId)
          "
          :lens-id="
            (item.status === 'available' ? item.block.lensId : item.lensId)!
          "
          :title="item.title"
          trigger-class="relative z-10 text-left text-muted hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
        />
        <span v-else class="text-muted">{{ item.title }}</span>
        <template
          v-if="item.status === 'available' && item.block.kind === 'stat'"
        >
          <strong class="font-semibold tabular-nums">{{
            item.block.value
          }}</strong>
          <span v-if="item.block.subtitle" class="text-muted">{{
            item.block.subtitle
          }}</span>
          <span
            v-if="item.block.stale"
            class="rounded border border-line bg-panel px-1 py-0.5 text-[10px] font-normal text-muted"
            >数据过期</span
          >
        </template>
        <template v-else-if="item.status === 'insufficient'">
          <strong
            v-if="item.partial?.value !== undefined"
            class="font-semibold tabular-nums"
            >{{ item.partial.value }}</strong
          >
          <span v-if="item.partial?.subtitle" class="text-muted">{{
            item.partial.subtitle
          }}</span>
          <span
            v-if="item.stale"
            class="rounded border border-line bg-panel px-1 py-0.5 text-[10px] font-normal text-muted"
            >数据过期</span
          >
          <span
            class="rounded bg-panel/80 px-1.5 py-0.5 text-[11px] font-medium text-muted"
            >数据不足</span
          >
        </template>
        <template v-else-if="item.status === 'failed'">
          <span class="text-rose-800">暂时无法计算</span>
          <button
            type="button"
            :disabled="retrying?.has(item.blockId)"
            class="relative z-10 cursor-pointer font-medium text-action underline underline-offset-2 disabled:opacity-50"
            @click.prevent.stop="emit('retry', item)"
          >
            重试
          </button>
        </template>
      </li>
    </ul>
  </div>
</template>

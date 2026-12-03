<script setup lang="ts">
import type { LensCardOutcome, SeriesSurface } from "@enoki/core";
import uPlot from "uplot";

import "uplot/dist/uPlot.min.css";
import { computed, onUnmounted, useTemplateRef, watch } from "vue";

import LensInspector from "./LensInspector.vue";
import { metricValue } from "./view-blocks.ts";

const props = defineProps<{
  block?: SeriesSurface | undefined;
  outcome?: LensCardOutcome | undefined;
  retrying?: boolean | undefined;
}>();
const emit = defineEmits<{ retry: [] }>();
const target = useTemplateRef<HTMLDivElement>("target");
const blockId = computed(
  () => props.outcome?.blockId ?? props.block?.blockId ?? "",
);
const title = computed(() => props.outcome?.title ?? props.block?.title ?? "");
const lensId = computed(
  () =>
    (props.outcome?.status === "available"
      ? props.outcome.block.lensId
      : props.outcome?.lensId) ?? props.block?.lensId,
);
const stale = computed(() => {
  if (props.outcome?.status === "available") return props.outcome.block.stale;
  if (props.outcome?.status === "insufficient")
    return props.outcome.stale ?? props.block?.stale ?? false;
  return props.block?.stale ?? false;
});
const isFailed = computed(() => props.outcome?.status === "failed");
const hasData = computed(
  () =>
    props.block?.lines.some(({ points }) =>
      points.some(([, value]) => value !== null),
    ) ?? false,
);
const missingLines = computed(
  () =>
    props.block?.lines.filter(
      ({ points }) => !points.some(([, value]) => value !== null),
    ) ?? [],
);
const isInsufficient = computed(
  () =>
    !isFailed.value &&
    (props.outcome?.status === "insufficient" ||
      !hasData.value ||
      missingLines.value.length > 0),
);
const colors = ["#26633f", "#245d91", "#9a4c33", "#76568d", "#705700"];
const date = "{YYYY}-{MM}-{DD}";
const minutes = "{HH}:{mm}";
const seconds = `${minutes}:{ss}`;
const day = 86_400;
const dateLine = `\n${date}`;
const timeTicks: uPlot.Axis.TimeValuesConfig = [
  [365 * day, "{YYYY}"],
  [28 * day, "{YYYY}-{MM}"],
  [day, date],
  [60, minutes, dateLine, null, dateLine, null, null, null, 1],
  [1, seconds, dateLine, null, dateLine, null, null, null, 1],
  [0.001, `${seconds}.{fff}`, dateLine, null, dateLine, null, null, null, 1],
];
let plot: uPlot | undefined;

function draw(): void {
  plot?.destroy();
  plot = undefined;
  if (
    !target.value ||
    props.block === undefined ||
    !hasData.value ||
    isFailed.value
  )
    return;
  const { lines, mode, unit } = props.block;
  const axisColor = getComputedStyle(target.value).color;
  const values = lines.map(({ points }) => new Map(points));
  const timestamps = [
    ...new Set(lines.flatMap(({ points }) => points.map(([at]) => at))),
  ];
  // uPlot needs a nonzero x range even when only one sample exists.
  if (timestamps.length === 1) {
    const only = timestamps[0]!;
    timestamps.push(only - 1_000, only + 1_000);
  }
  timestamps.sort((left, right) => left - right);
  const data: uPlot.AlignedData = [
    timestamps.map((at) => at / 1000),
    ...values.map((values) => timestamps.map((at) => values.get(at))),
  ];
  plot = new uPlot(
    {
      width: Math.max(1, target.value.clientWidth),
      height: 190,
      tzDate: (timestamp) => uPlot.tzDate(new Date(timestamp * 1000), "UTC"),
      axes: [
        {
          stroke: axisColor,
          grid: { show: false },
          // Leave enough room for the date when ticks cross midnight.
          space: 88,
          values: timeTicks,
        },
        {
          stroke: axisColor,
          size: 64,
          grid: { stroke: "#e5e5e5" },
          values: (_plot, ticks) =>
            ticks.map((tick) => metricValue(tick, unit)),
        },
      ],
      series: [
        { label: "时间（UTC）", value: `${date} ${seconds}` },
        ...lines.map(({ label, points }, index): uPlot.Series => {
          const color = stale.value
            ? "#64748b"
            : colors[index % colors.length]!;
          return {
            label,
            stroke: color,
            width: 1.75,
            ...(mode === "area" ? { fill: `${color}1f` } : {}),
            points: {
              show: points.filter(([, value]) => value !== null).length < 3,
            },
            value: (_plot, value) =>
              value == null ? "—" : metricValue(value, unit),
          };
        }),
      ],
    },
    data,
    target.value,
  );
}

const resize = new ResizeObserver(([entry]) => {
  if (plot && entry && entry.contentRect.width > 0)
    plot.setSize({ width: Math.floor(entry.contentRect.width), height: 190 });
});
watch(
  target,
  (element) => {
    resize.disconnect();
    if (element !== null) resize.observe(element);
    draw();
  },
  { flush: "post" },
);
watch([() => props.block, stale, isFailed, hasData], draw, { flush: "post" });
onUnmounted(() => {
  resize.disconnect();
  plot?.destroy();
});
</script>

<template>
  <figure
    :aria-label="title"
    :data-block-id="blockId"
    class="min-w-0 overflow-hidden rounded-xl border border-line bg-panel px-2 pt-3 pb-2 sm:px-4"
  >
    <figcaption
      class="flex flex-wrap items-center justify-between gap-2 px-2 pb-2 text-sm font-semibold"
      :class="stale ? 'text-muted' : ''"
    >
      <LensInspector
        v-if="lensId"
        :lens-id="lensId"
        :title="title"
        trigger-class="text-left font-semibold hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
      />
      <template v-else>{{ title }}</template>
      <span
        v-if="stale"
        class="rounded border border-line bg-paper px-1.5 py-0.5 text-xs font-normal text-muted"
        >数据过期</span
      >
    </figcaption>
    <div
      v-if="isFailed"
      role="status"
      class="mx-2 mb-2 flex items-center justify-between gap-4 rounded-lg border border-rose-200 bg-rose-50/40 px-4 py-6 text-sm"
    >
      <p class="text-rose-800">暂时无法计算此图表。</p>
      <button
        type="button"
        :disabled="retrying"
        class="font-medium text-action underline underline-offset-4 disabled:opacity-50"
        @click="emit('retry')"
      >
        重试
      </button>
    </div>
    <div v-else class="relative min-h-48">
      <div
        v-if="hasData"
        ref="target"
        class="w-full min-w-0 overflow-x-auto text-xs text-muted"
      />
      <div
        v-if="isInsufficient"
        class="pointer-events-none rounded-lg bg-slate-200/65 text-xs font-medium text-muted"
        :class="
          hasData
            ? 'absolute inset-0 flex items-end justify-end p-3'
            : 'flex min-h-48 items-center justify-center px-4'
        "
      >
        <span class="rounded border border-line bg-panel/90 px-2.5 py-1">
          <span>数据不足</span
          ><span v-if="missingLines.length && hasData"
            >（缺 {{ missingLines.map((l) => l.label).join("、") }}）</span
          >
        </span>
      </div>
    </div>
  </figure>
</template>

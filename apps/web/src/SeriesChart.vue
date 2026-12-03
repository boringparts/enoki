<script setup lang="ts">
import type { SeriesSurface } from "@enoki/core";
import uPlot from "uplot";

import "uplot/dist/uPlot.min.css";
import { computed, onUnmounted, useTemplateRef, watch } from "vue";

import LensInspector from "./LensInspector.vue";
import { metricValue } from "./view-blocks.ts";

const props = defineProps<{ block: SeriesSurface }>();
const target = useTemplateRef<HTMLDivElement>("target");
const hasData = computed(() =>
  props.block.lines.some(({ points }) =>
    points.some(([, value]) => value !== null),
  ),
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
  if (!target.value || !hasData.value) return;
  const { lines, mode, unit, stale } = props.block;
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
          const color = stale ? "#64748b" : colors[index % colors.length]!;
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
watch(() => props.block, draw, { flush: "post" });
onUnmounted(() => {
  resize.disconnect();
  plot?.destroy();
});
</script>

<template>
  <figure
    v-if="hasData"
    :aria-label="block.title"
    class="min-w-0 overflow-hidden rounded-xl border border-line bg-panel px-2 pt-3 pb-2 sm:px-4"
  >
    <figcaption
      class="px-2 pb-2 text-sm font-semibold"
      :class="block.stale ? 'text-muted' : ''"
    >
      <LensInspector
        v-if="block.lensId"
        :lens-id="block.lensId"
        :title="block.title"
        trigger-class="text-left font-semibold hover:text-action hover:underline focus-visible:outline-2 focus-visible:outline-action"
      />
      <template v-else>{{ block.title }}</template>
      <span v-if="block.stale" class="sr-only">数据过期</span>
    </figcaption>
    <div
      ref="target"
      class="w-full min-w-0 overflow-x-auto text-xs text-muted"
    />
  </figure>
</template>

<script setup lang="ts">
import type { LensCardOutcome, SeriesSurface } from "@enoki/core";
import uPlot from "uplot";

import "uplot/dist/uPlot.min.css";
import { computed, onUnmounted, useTemplateRef, watch } from "vue";

import { formatBlockUnit } from "./blocks/unit-format.ts";
import { toSyntheticAvailableOutcome } from "./ui/block-frame.ts";
import BlockFrame from "./ui/BlockFrame.vue";

const props = defineProps<{
  block?: SeriesSurface | undefined;
  outcome?: LensCardOutcome | undefined;
  retrying?: boolean | undefined;
}>();
const emit = defineEmits<{ retry: [] }>();
const target = useTemplateRef<HTMLDivElement>("target");

const effectiveOutcome = computed<LensCardOutcome | undefined>(() => {
  if (props.outcome !== undefined) return props.outcome;
  if (props.block === undefined) return undefined;
  return toSyntheticAvailableOutcome(props.block, "global");
});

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
const partialDetail = computed(() =>
  hasData.value && missingLines.value.length > 0
    ? `缺 ${missingLines.value.map((line) => line.label).join("、")}`
    : undefined,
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
  const { lines, unit } = props.block;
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
            ticks.map((tick) => formatBlockUnit(tick, unit)),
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
            points: {
              show: points.filter(([, value]) => value !== null).length < 3,
            },
            value: (_plot, value) =>
              value == null ? "—" : formatBlockUnit(value, unit),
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
  <BlockFrame
    v-if="effectiveOutcome"
    as="figure"
    :outcome="effectiveOutcome"
    :has-partial-data="hasData"
    :partial-detail="partialDetail"
    :retrying="retrying"
    :inspectable="
      Boolean(
        effectiveOutcome.lensId &&
        (props.outcome !== undefined || props.block?.lensId !== undefined),
      )
    "
    @retry="emit('retry')"
  >
    <div class="px-2 pb-2 sm:px-4">
      <div
        ref="target"
        class="w-full min-w-0 overflow-x-auto text-xs text-muted"
      />
    </div>
    <template #underlay>
      <div
        aria-hidden="true"
        class="flex h-48 w-full flex-col justify-between px-4 py-4"
      >
        <div
          class="flex flex-1 flex-col justify-between border-b border-l border-line/80 pb-2 pl-2"
        >
          <div class="border-t border-dashed border-line/60" />
          <div class="border-t border-dashed border-line/60" />
          <div class="border-t border-dashed border-line/60" />
          <div class="border-t border-dashed border-line/60" />
        </div>
        <div class="mt-2 flex justify-between px-2">
          <span class="h-2.5 w-10 rounded bg-line/60" />
          <span class="h-2.5 w-10 rounded bg-line/60" />
          <span class="h-2.5 w-10 rounded bg-line/60" />
        </div>
      </div>
    </template>
  </BlockFrame>
</template>

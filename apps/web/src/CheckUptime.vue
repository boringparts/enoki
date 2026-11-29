<script setup lang="ts">
import type { CheckCounts, CheckUptime } from "@enoki/core";

import CheckInspector from "./CheckInspector.vue";

defineProps<{ checks: CheckUptime[] }>();

const percent = new Intl.NumberFormat("zh-CN", {
  style: "percent",
  maximumFractionDigits: 1,
});
const dateLabel = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "UTC",
  dateStyle: "medium",
});

function availability({ up, degraded, down }: CheckCounts): string {
  const known = up + degraded + down;
  return known === 0 ? "—" : percent.format(up / known);
}

function cellColor({ up, degraded, down, unknown }: CheckCounts): string {
  if (down > 0) return "bg-rose-700";
  if (degraded > 0) return "bg-amber-600";
  if (up > 0) return "bg-emerald-600";
  if (unknown > 0) return "bg-slate-400";
  return "bg-line";
}
</script>

<template>
  <section
    v-if="checks.length"
    aria-label="90 天可用率"
    class="mt-6 rounded-xl border border-line bg-panel p-4 sm:p-5"
  >
    <h2 class="font-semibold">90 天可用率</h2>
    <ul class="mt-2 divide-y divide-line">
      <li
        v-for="check in checks"
        :key="check.checkId"
        class="flex flex-col gap-2 py-3 text-sm sm:flex-row sm:items-center"
      >
        <div class="shrink-0 sm:w-40">
          <CheckInspector :check-id="check.checkId" :name="check.name" />
        </div>
        <div class="min-w-0 grow overflow-x-auto py-1">
          <div
            aria-label="90 天求值记录"
            role="group"
            class="grid min-w-84 grid-cols-[repeat(90,minmax(0,1fr))] gap-px"
          >
            <span
              v-for="{ from, counts } in check.days"
              :key="from"
              class="h-5 rounded-xs"
              :class="cellColor(counts)"
              :title="`${dateLabel.format(from)} · 通过 ${counts.up} · 降级 ${counts.degraded} · 故障 ${counts.down} · 未知 ${counts.unknown}`"
            />
          </div>
        </div>
        <span
          class="shrink-0 text-right text-xs tabular-nums text-muted sm:w-14"
          :aria-label="`可用率 ${availability(check.counts)}`"
          >{{ availability(check.counts) }}</span
        >
      </li>
    </ul>
  </section>
</template>

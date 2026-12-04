<script setup lang="ts">
import type { UnitFormat } from "@enoki/core";
import { computed } from "vue";

import { formatReading } from "./unit-format.ts";

export type TableColumn = {
  readonly key: string;
  readonly label: string;
  readonly unit?: UnitFormat | undefined;
};

export type TableRow = Readonly<
  Record<string, string | number | boolean | null>
>;

const props = defineProps<{
  title?: string | undefined;
  columns?: readonly TableColumn[] | undefined;
  rows?: readonly TableRow[] | undefined;
  observationAt?: number | undefined;
  underlay?: boolean | undefined;
}>();

const placeholderSlots = [1, 2, 3] as const;
const columns = computed(() => {
  if (props.underlay && !props.columns?.length) {
    return placeholderSlots.map((slot) => ({
      key: `placeholder-${slot}`,
      label: undefined,
      unit: undefined,
      numeric: false,
    }));
  }

  return (props.columns ?? []).map((column) => ({
    ...column,
    numeric:
      column.unit !== undefined ||
      (props.rows?.some((row) => typeof row[column.key] === "number") ?? false),
  }));
});
const rows = computed(() =>
  props.underlay
    ? placeholderSlots.map(() => undefined)
    : (props.rows ?? []).map((row) =>
        columns.value.map(({ key, unit }) =>
          formatReading(row[key], unit, props.observationAt),
        ),
      ),
);
</script>

<template>
  <div :aria-hidden="underlay ? true : undefined" class="overflow-x-auto">
    <table :aria-label="title" class="w-full border-collapse text-left text-sm">
      <thead class="border-y border-line bg-paper text-xs text-muted">
        <tr>
          <th
            v-for="column in columns"
            :key="column.key"
            scope="col"
            class="px-4 py-2 font-medium"
            :class="column.numeric ? 'text-right tabular-nums' : ''"
          >
            <span class="relative block min-h-[1lh]">
              <span
                v-if="column.label === undefined"
                class="absolute top-1/2 left-0 h-2 w-16 max-w-full -translate-y-1/2 rounded bg-[#a7b7c5]"
              />
              <template v-else>{{ column.label }}</template>
            </span>
          </th>
        </tr>
      </thead>
      <tbody class="divide-y divide-line">
        <tr v-if="rows.length === 0">
          <td
            :colspan="Math.max(1, columns.length)"
            class="px-4 py-6 text-center text-muted"
          >
            暂无记录
          </td>
        </tr>
        <tr v-for="(row, index) in rows" v-else :key="index">
          <td
            v-for="(column, columnIndex) in columns"
            :key="column.key"
            :title="row?.[columnIndex]?.title"
            class="px-4 py-2"
            :class="column.numeric ? 'text-right tabular-nums' : ''"
          >
            <span class="relative block min-h-[1lh]">
              <!-- Keep decorative marks out of automatic column sizing. -->
              <span
                v-if="row === undefined"
                class="absolute top-1/2 h-2 max-w-full -translate-y-1/2 rounded bg-[#a7b7c5]"
                :class="[
                  column.numeric ? 'right-0' : 'left-0',
                  index === 1 ? 'w-14' : 'w-20',
                ]"
              />
              <template v-else>{{ row[columnIndex]?.text }}</template>
            </span>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

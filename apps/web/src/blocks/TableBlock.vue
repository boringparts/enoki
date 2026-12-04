<script setup lang="ts">
import type { UnitFormat } from "@enoki/core";

import { formatTableCell, isTableColumnRightAligned } from "./unit-format.ts";

export type TableColumn = {
  readonly key: string;
  readonly label: string;
  readonly unit?: UnitFormat | undefined;
  readonly align?: "left" | "right" | undefined;
};

export type TableRow = Readonly<
  Record<string, string | number | boolean | null>
>;

defineProps<{
  title?: string | undefined;
  columns?: readonly TableColumn[] | undefined;
  rows?: readonly TableRow[] | undefined;
  underlay?: boolean | undefined;
}>();

const placeholderSlots = [1, 2, 3] as const;
</script>

<template>
  <div v-if="underlay" aria-hidden="true" class="overflow-x-auto">
    <table class="w-full border-collapse text-left text-sm">
      <thead class="border-y border-line bg-paper text-xs text-muted">
        <tr v-if="columns?.length">
          <th
            v-for="column in columns"
            :key="column.key"
            scope="col"
            class="px-4 py-2 font-medium"
            :class="isTableColumnRightAligned(column) ? 'text-right' : ''"
          >
            {{ column.label }}
          </th>
        </tr>
        <tr v-else>
          <th v-for="col in placeholderSlots" :key="col" class="px-4 py-2">
            <span class="inline-block h-3 w-16 rounded bg-line/70" />
          </th>
        </tr>
      </thead>
      <tbody class="divide-y divide-line">
        <tr v-for="slot in placeholderSlots" :key="slot">
          <template v-if="columns?.length">
            <td
              v-for="column in columns"
              :key="column.key"
              class="px-4 py-2.5"
              :class="isTableColumnRightAligned(column) ? 'text-right' : ''"
            >
              <span
                class="inline-block h-3.5 w-20 rounded bg-line/50"
                :class="slot === 2 ? 'w-14' : ''"
              />
            </td>
          </template>
          <template v-else>
            <td v-for="col in placeholderSlots" :key="col" class="px-4 py-2.5">
              <span class="inline-block h-3.5 w-20 rounded bg-line/50" />
            </td>
          </template>
        </tr>
      </tbody>
    </table>
  </div>
  <div v-else class="overflow-x-auto">
    <table :aria-label="title" class="w-full border-collapse text-left text-sm">
      <thead class="border-y border-line bg-paper text-xs text-muted">
        <tr>
          <th
            v-for="column in columns ?? []"
            :key="column.key"
            scope="col"
            class="px-4 py-2 font-medium"
            :class="isTableColumnRightAligned(column) ? 'text-right' : ''"
          >
            {{ column.label }}
          </th>
        </tr>
      </thead>
      <tbody class="divide-y divide-line">
        <tr v-if="(rows?.length ?? 0) === 0">
          <td
            :colspan="Math.max(1, columns?.length ?? 0)"
            class="px-4 py-6 text-center text-muted"
          >
            暂无记录
          </td>
        </tr>
        <tr v-for="(row, index) in rows ?? []" v-else :key="index">
          <td
            v-for="column in columns ?? []"
            :key="column.key"
            class="px-4 py-2 tabular-nums"
            :class="isTableColumnRightAligned(column) ? 'text-right' : ''"
          >
            {{ formatTableCell(row[column.key], column.unit) }}
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

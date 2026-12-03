<script setup lang="ts">
import { displayObservationTime } from "./observation-time.ts";

defineProps<{
  failed: boolean;
  loading: boolean;
  lastSuccessAt?: number | undefined;
}>();
defineEmits<{ retry: [] }>();
</script>

<template>
  <div
    v-if="failed && lastSuccessAt === undefined"
    class="flex items-center gap-4 py-8 text-sm text-muted"
    role="status"
  >
    <p>暂时无法加载，请重试。</p>
    <button
      type="button"
      class="font-medium text-action underline underline-offset-4"
      @click="$emit('retry')"
    >
      重试
    </button>
  </div>
  <div
    v-else-if="loading && lastSuccessAt === undefined"
    class="space-y-3 py-8 text-sm text-muted"
    role="status"
    aria-busy="true"
  >
    <p>正在加载…</p>
    <div aria-hidden="true" class="space-y-2">
      <div class="h-4 w-48 animate-pulse rounded bg-line/70" />
      <div class="h-20 w-full animate-pulse rounded-xl bg-line/50" />
    </div>
  </div>
  <template v-else>
    <div
      v-if="failed && lastSuccessAt !== undefined"
      class="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-line bg-panel px-3 py-2 text-xs text-muted"
      role="status"
    >
      <span
        >刷新失败，当前显示上次成功更新于
        <time
          :datetime="new Date(lastSuccessAt).toISOString()"
          class="tabular-nums"
          >{{ displayObservationTime(lastSuccessAt) }}</time
        ></span
      >
      <button
        type="button"
        class="font-medium text-action underline underline-offset-4"
        @click="$emit('retry')"
      >
        重试
      </button>
    </div>
    <slot />
  </template>
</template>

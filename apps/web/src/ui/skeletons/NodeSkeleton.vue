<script setup lang="ts">
defineProps<{
  /** Adapts check row and address density for narrower topology drawers. */
  compact?: boolean;
}>();
</script>

<template>
  <div class="min-w-0 space-y-5" aria-hidden="true">
    <div class="space-y-2.5 border-b border-line pb-5">
      <div class="h-8 w-44 animate-pulse rounded bg-line/70 sm:w-64" />
      <div class="h-4 w-28 animate-pulse rounded bg-line/50" />
      <div class="flex flex-wrap gap-2 pt-0.5">
        <div class="h-6 w-16 animate-pulse rounded-full bg-line/60" />
        <div class="h-6 w-20 animate-pulse rounded-full bg-line/60" />
      </div>
      <div class="flex flex-wrap gap-2 pt-1.5">
        <div
          v-for="chip in compact ? 2 : 3"
          :key="chip"
          class="h-7 w-36 animate-pulse rounded-md border border-line bg-panel"
        />
      </div>
    </div>

    <div class="flex gap-4 border-b border-line pb-2">
      <div class="h-5 w-14 animate-pulse rounded bg-line/60" />
      <div class="h-5 w-20 animate-pulse rounded bg-line/50" />
    </div>

    <div class="space-y-5">
      <div class="space-y-3">
        <div class="space-y-1.5">
          <div class="flex items-center justify-between gap-3">
            <div class="h-3.5 w-20 animate-pulse rounded bg-line/60" />
            <div class="h-3.5 w-24 animate-pulse rounded bg-line/50" />
          </div>
          <div class="h-1.5 w-full animate-pulse rounded-full bg-line/60" />
        </div>
        <div class="flex flex-wrap gap-2">
          <div
            v-for="pill in 3"
            :key="pill"
            class="h-7 w-24 animate-pulse rounded-md border border-line bg-panel"
          />
        </div>
      </div>

      <div
        class="divide-y divide-line rounded-xl border border-line bg-panel px-4 py-1 sm:px-5"
      >
        <div
          v-for="row in 2"
          :key="row"
          class="flex flex-wrap items-center justify-between gap-2 py-3"
        >
          <div class="flex items-center gap-3">
            <div class="h-6 w-14 animate-pulse rounded-full bg-line/60" />
            <div class="h-4 w-32 animate-pulse rounded bg-line/60" />
          </div>
          <div
            class="h-3 animate-pulse rounded bg-line/50"
            :class="compact ? 'w-full' : 'w-44'"
          />
        </div>
      </div>

      <div class="space-y-3 rounded-xl border border-line bg-panel p-4">
        <div class="h-5 w-32 animate-pulse rounded bg-line/60" />
        <div
          class="w-full animate-pulse rounded-lg bg-paper"
          :class="compact ? 'h-36' : 'h-48'"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
defineProps<{
  /** Shows the revision selector and diff toolbar placeholder for rule inspectors. */
  withToolbar?: boolean;
}>();
</script>

<template>
  <div aria-hidden="true">
    <div v-if="withToolbar" class="my-4 flex flex-wrap items-center gap-2">
      <div
        class="h-8 w-44 animate-pulse rounded-md border border-line bg-paper"
      />
      <div
        class="h-8 w-14 animate-pulse rounded-md border border-line bg-paper"
      />
      <div
        class="h-8 w-20 animate-pulse rounded-md border border-line bg-paper"
      />
    </div>
    <div class="mt-4 space-y-2.5 rounded-md border border-line bg-paper p-3">
      <div class="h-3.5 w-3/4 animate-pulse rounded bg-line/60" />
      <div class="h-3.5 w-11/12 animate-pulse rounded bg-line/50" />
      <div class="h-3.5 w-2/3 animate-pulse rounded bg-line/60" />
      <div class="h-3.5 w-5/6 animate-pulse rounded bg-line/50" />
      <div class="h-3.5 w-1/2 animate-pulse rounded bg-line/60" />
      <div class="h-3.5 w-4/5 animate-pulse rounded bg-line/50" />
      <div class="h-3.5 w-3/5 animate-pulse rounded bg-line/60" />
      <div class="h-3.5 w-2/5 animate-pulse rounded bg-line/50" />
    </div>
  </div>
</template>

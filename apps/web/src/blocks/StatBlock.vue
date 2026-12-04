<script setup lang="ts">
defineProps<{
  value?: string | number | boolean | undefined;
  subtitle?: string | undefined;
  underlay?: boolean | undefined;
}>();
</script>

<template>
  <div
    v-if="underlay"
    aria-hidden="true"
    class="flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded bg-paper px-2"
  >
    <span class="h-3.5 w-10 rounded bg-line/80" />
    <span class="h-3 w-8 rounded bg-line/55" />
  </div>
  <div v-else class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
    <strong class="font-semibold tabular-nums text-ink">{{ value }}</strong>
    <span v-if="subtitle" class="text-xs text-muted">{{ subtitle }}</span>
  </div>
</template>

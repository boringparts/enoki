<script setup lang="ts">
defineProps<{ tone: "insufficient" | "failed" }>();
</script>

<template>
  <div
    data-block-overlay
    class="pointer-events-none absolute inset-0 z-10 flex flex-wrap content-center items-center justify-center gap-x-2 gap-y-0.5 px-2 text-xs backdrop-blur-[2px]"
    :class="
      tone === 'failed'
        ? 'bg-rose-50/80 text-rose-800 ring-1 ring-rose-200/80 ring-inset'
        : 'bg-slate-200/65 font-medium text-muted'
    "
  >
    <slot />
  </div>
</template>

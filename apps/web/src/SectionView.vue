<script setup lang="ts">
defineProps<{ title: string }>();
</script>

<template>
  <header
    class="flex flex-wrap items-baseline justify-between gap-3 border-b border-line pb-5"
  >
    <h1 class="text-3xl font-semibold tracking-tight sm:text-4xl">
      {{ title }}
    </h1>
    <slot />
  </header>
</template>

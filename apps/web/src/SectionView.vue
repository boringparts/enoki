<script setup lang="ts">
defineProps<{ title: string }>();
</script>

<template>
  <h1
    class="border-b border-line pb-5 text-3xl font-semibold tracking-tight sm:text-4xl"
  >
    {{ title }}
  </h1>
</template>

<script setup lang="ts">
import WhiteboardScalarGrid from "../../blocks/WhiteboardScalarGrid.vue";
</script>

<template>
  <WhiteboardScalarGrid>
    <li
      v-for="card in 4"
      :key="card"
      class="space-y-3 rounded-xl border border-line bg-panel p-4"
    >
      <div class="h-4 w-24 animate-pulse rounded bg-line/60" />
      <div class="h-7 w-16 animate-pulse rounded bg-line/50" />
    </li>
  </WhiteboardScalarGrid>
</template>

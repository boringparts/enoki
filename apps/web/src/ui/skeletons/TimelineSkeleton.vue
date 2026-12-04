<template>
  <div class="divide-y divide-line" aria-hidden="true">
    <div v-for="item in 5" :key="item" class="space-y-2 py-4">
      <div class="h-3 w-36 animate-pulse rounded bg-line/50" />
      <div class="h-4 w-44 animate-pulse rounded bg-line/70" />
      <div class="h-4 w-3/5 animate-pulse rounded bg-line/50" />
    </div>
  </div>
</template>

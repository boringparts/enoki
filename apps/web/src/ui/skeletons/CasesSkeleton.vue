<template>
  <div class="min-w-0 space-y-6" aria-hidden="true">
    <div v-for="group in 2" :key="group" class="space-y-2">
      <div class="h-4 w-12 animate-pulse rounded bg-line/60" />
      <div
        class="divide-y divide-line rounded-xl border border-line bg-panel px-4"
      >
        <div
          v-for="item in group === 1 ? 3 : 2"
          :key="item"
          class="space-y-2.5 py-4"
        >
          <div class="flex flex-wrap items-baseline justify-between gap-4">
            <div class="h-6 w-48 animate-pulse rounded bg-line/70" />
            <div class="h-3.5 w-32 animate-pulse rounded bg-line/50" />
          </div>
          <div class="h-4 w-3/4 animate-pulse rounded bg-line/60" />
          <div class="flex gap-3">
            <div class="h-4 w-16 animate-pulse rounded bg-line/50" />
            <div class="h-4 w-20 animate-pulse rounded bg-line/50" />
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

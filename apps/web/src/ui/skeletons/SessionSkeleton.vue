<template>
  <div class="space-y-5" aria-hidden="true">
    <div class="flex flex-wrap gap-2">
      <div
        v-for="item in 4"
        :key="item"
        class="h-8 w-28 animate-pulse rounded-md border border-line bg-panel"
      />
    </div>
    <div
      class="divide-y divide-line rounded-xl border border-line bg-panel px-4 py-1 sm:px-5"
    >
      <div
        v-for="row in 3"
        :key="row"
        class="flex flex-wrap items-center justify-between gap-3 py-3"
      >
        <div class="flex items-center gap-3">
          <div class="h-6 w-14 animate-pulse rounded-full bg-line/60" />
          <div class="h-4 w-36 animate-pulse rounded bg-line/60" />
        </div>
        <div class="h-3 w-44 animate-pulse rounded bg-line/50" />
      </div>
    </div>
    <div class="rounded-xl border border-line bg-panel p-4 space-y-3">
      <div class="h-5 w-40 animate-pulse rounded bg-line/60" />
      <div class="h-44 w-full animate-pulse rounded-lg bg-paper" />
    </div>
  </div>
</template>

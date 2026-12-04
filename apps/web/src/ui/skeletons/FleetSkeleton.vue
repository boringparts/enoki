<template>
  <ul
    aria-hidden="true"
    class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
  >
    <li v-for="card in 8" :key="card">
      <div
        class="flex h-full min-h-35 flex-col justify-between rounded-xl border border-line bg-panel px-4 py-4"
      >
        <div class="space-y-2">
          <div class="flex items-center gap-2">
            <div class="size-2.5 shrink-0 animate-pulse rounded-full bg-line" />
            <div class="h-5 w-28 animate-pulse rounded bg-line/70" />
          </div>
          <div class="h-3.5 w-20 animate-pulse rounded bg-line/50" />
        </div>
        <div class="mt-4 space-y-2.5">
          <div class="space-y-1.5">
            <div class="flex justify-between gap-2">
              <div class="h-3 w-12 animate-pulse rounded bg-line/50" />
              <div class="h-3 w-16 animate-pulse rounded bg-line/50" />
            </div>
            <div class="h-1.5 w-full animate-pulse rounded-full bg-line/60" />
          </div>
          <div class="grid grid-cols-2 gap-2">
            <div
              class="h-12 animate-pulse rounded-md border border-line bg-paper"
            />
            <div
              class="h-12 animate-pulse rounded-md border border-line bg-paper"
            />
          </div>
        </div>
      </div>
    </li>
  </ul>
</template>

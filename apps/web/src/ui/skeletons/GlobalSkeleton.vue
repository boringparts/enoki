<template>
  <div class="space-y-5" aria-hidden="true">
    <div class="space-y-3">
      <div class="space-y-3">
        <div v-for="meter in 2" :key="meter" class="space-y-1.5">
          <div class="flex items-center justify-between gap-3">
            <div class="h-3.5 w-28 animate-pulse rounded bg-line/60" />
            <div class="h-3.5 w-24 animate-pulse rounded bg-line/50" />
          </div>
          <div class="h-1.5 w-full animate-pulse rounded-full bg-line/60" />
        </div>
      </div>
      <div class="flex flex-wrap gap-2">
        <div
          v-for="stat in 4"
          :key="stat"
          class="h-7 w-28 animate-pulse rounded-md border border-line bg-panel"
        />
      </div>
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
        <div class="h-3 w-48 animate-pulse rounded bg-line/50 sm:w-64" />
      </div>
    </div>

    <div class="space-y-3 rounded-xl border border-line bg-panel p-4">
      <div class="h-5 w-36 animate-pulse rounded bg-line/60" />
      <div class="h-52 w-full animate-pulse rounded-lg bg-paper" />
    </div>

    <div class="overflow-hidden rounded-xl border border-line bg-panel">
      <div class="px-4 py-3">
        <div class="h-5 w-32 animate-pulse rounded bg-line/60" />
      </div>
      <div
        class="grid grid-cols-3 gap-4 border-y border-line bg-paper px-4 py-2"
      >
        <div class="h-3.5 w-16 animate-pulse rounded bg-line/60" />
        <div class="h-3.5 w-20 animate-pulse rounded bg-line/60" />
        <div
          class="h-3.5 w-14 justify-self-end animate-pulse rounded bg-line/60"
        />
      </div>
      <div class="divide-y divide-line">
        <div
          v-for="row in 3"
          :key="row"
          class="grid grid-cols-3 gap-4 px-4 py-2.5"
        >
          <div class="h-4 w-24 animate-pulse rounded bg-line/50" />
          <div class="h-4 w-28 animate-pulse rounded bg-line/50" />
          <div
            class="h-4 w-16 justify-self-end animate-pulse rounded bg-line/50"
          />
        </div>
      </div>
    </div>
  </div>
</template>

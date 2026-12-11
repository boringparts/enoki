<script setup lang="ts">
import ScalarBlockGridSkeleton from "./ScalarBlockGridSkeleton.vue";
</script>

<template>
  <div class="space-y-5" aria-hidden="true">
    <div
      class="divide-y divide-line rounded-xl border border-line bg-panel px-4"
    >
      <div
        v-for="row in 2"
        :key="row"
        class="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2.5"
      >
        <div class="h-5 w-10 animate-pulse rounded-full bg-line/60" />
        <div class="h-3.5 w-16 animate-pulse rounded bg-line/50" />
        <div class="h-4 w-32 animate-pulse rounded bg-line/60" />
        <div class="ml-auto h-3 w-14 animate-pulse rounded bg-line/50" />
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

    <ScalarBlockGridSkeleton />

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
        <div class="h-3.5 w-16 max-w-full animate-pulse rounded bg-line/60" />
        <div class="h-3.5 w-20 max-w-full animate-pulse rounded bg-line/60" />
        <div
          class="h-3.5 w-14 max-w-full justify-self-end animate-pulse rounded bg-line/60"
        />
      </div>
      <div class="divide-y divide-line">
        <div
          v-for="row in 3"
          :key="row"
          class="grid grid-cols-3 gap-4 px-4 py-2.5"
        >
          <div class="h-4 w-24 max-w-full animate-pulse rounded bg-line/50" />
          <div class="h-4 w-28 max-w-full animate-pulse rounded bg-line/50" />
          <div
            class="h-4 w-16 max-w-full justify-self-end animate-pulse rounded bg-line/50"
          />
        </div>
      </div>
    </div>
  </div>
</template>

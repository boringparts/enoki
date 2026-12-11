<script setup lang="ts">
import { AlertCircle } from "@lucide/vue";

defineProps<{
  kind: "empty" | "error";
  title: string;
  message?: string | undefined;
  retry?: (() => void) | undefined;
}>();
</script>

<template>
  <div
    :role="kind === 'error' ? 'alert' : 'status'"
    class="flex w-full flex-1 items-center justify-center p-4 text-center"
  >
    <p v-if="kind === 'empty'" class="text-sm text-muted">
      {{ title }}
    </p>
    <div
      v-else
      class="pointer-events-auto w-full max-w-md rounded-xl border border-line bg-panel p-6 shadow-sm"
    >
      <div
        class="mx-auto mb-3 inline-grid size-10 place-items-center rounded-full border border-line bg-paper text-muted"
        aria-hidden="true"
      >
        <AlertCircle :size="18" />
      </div>
      <h2 class="text-base font-semibold text-ink">{{ title }}</h2>
      <p v-if="message" class="mt-1.5 text-sm wrap-anywhere text-muted">
        {{ message }}
      </p>
      <button
        v-if="retry"
        type="button"
        class="mt-4 inline-flex h-9 cursor-pointer items-center justify-center rounded-lg bg-action px-4 text-sm font-medium text-on-action outline-none hover:bg-ink focus-visible:ring-2 focus-visible:ring-action/50"
        @click="retry()"
      >
        重试
      </button>
    </div>
  </div>
</template>

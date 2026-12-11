<script setup lang="ts">
import { onMounted, ref, useTemplateRef } from "vue";

defineProps<{ pending: boolean; error: string }>();
const emit = defineEmits<{ submit: [token: string] }>();
const value = ref("");
const keyInput = useTemplateRef<HTMLInputElement>("keyInput");

onMounted(() => keyInput.value?.focus({ preventScroll: true }));

function submit(): void {
  const token = value.value.trim();
  if (!token) return;
  value.value = "";
  emit("submit", token);
}
</script>

<template>
  <Teleport to="body">
    <div
      aria-hidden="true"
      class="fixed inset-0 z-10 bg-scrim/20 backdrop-blur-sm"
    />
    <section
      role="dialog"
      aria-labelledby="enoki-unlock-title"
      class="fixed top-1/2 left-1/2 z-20 w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-line bg-panel p-7 shadow-2xl shadow-action/15 sm:p-9"
    >
      <h2
        id="enoki-unlock-title"
        class="mb-7 text-2xl font-semibold tracking-tight text-ink"
      >
        解锁 Enoki
      </h2>
      <form class="space-y-4" @submit.prevent="submit">
        <div>
          <label class="mb-2 block text-sm font-medium text-ink" for="enoki-key"
            >访问密钥</label
          >
          <input
            id="enoki-key"
            ref="keyInput"
            v-model="value"
            type="password"
            autocomplete="off"
            required
            :disabled="pending"
            class="h-11 w-full rounded-lg border border-line bg-paper px-3.5 font-mono text-sm text-ink outline-none focus:border-action focus:ring-3 focus:ring-action/15 disabled:opacity-60"
          />
          <p v-if="error" role="alert" class="mt-2 text-sm text-red-800">
            {{ error }}
          </p>
        </div>
        <button
          type="submit"
          :disabled="pending || value.trim().length === 0"
          class="h-11 w-full rounded-lg bg-action px-4 text-sm font-semibold text-on-action outline-none hover:bg-ink focus-visible:ring-3 focus-visible:ring-action/35 disabled:opacity-60"
        >
          {{ pending ? "验证中…" : "解锁" }}
        </button>
      </form>
    </section>
  </Teleport>
</template>
